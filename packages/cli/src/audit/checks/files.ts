import path from "node:path";
import { lineOf, sh, shortHash, type AuditContext } from "../context.ts";
import { findKeys, SECRETISH_NAME } from "../patterns.ts";
import type { AutoFix, Finding } from "../types.ts";

const ENV_FILE = /(^|\/)\.env(\.[^/]+)?$/;
const ENV_TEMPLATE = /\.(example|sample|template|dist|defaults)$/;

/** Appends patterns to the root .gitignore, once each. */
export async function ignore(root: string, patterns: string[]) {
  const file = path.join(root, ".gitignore");
  const f = Bun.file(file);
  const text = (await f.exists()) ? await f.text() : "";
  const have = new Set(text.split("\n").map((l) => l.trim()));
  const missing = patterns.filter((p) => !have.has(p));
  if (!missing.length) return;
  const header = have.has("# Added by sikrets audit") ? "" : "\n# Added by sikrets audit\n";
  await Bun.write(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${header}${missing.join("\n")}\n`);
}

const untrack = (ctx: AuditContext, file: string): AutoFix => ({
  key: `untrack:${file}`,
  label: `Stop tracking ${file} and add it to .gitignore`,
  run: async () => {
    const r = await sh(["git", "rm", "--cached", "--quiet", "--", file], { cwd: ctx.root });
    if (r.code !== 0) throw new Error(r.stderr.trim());
    await ignore(ctx.root, [`/${file}`]);
  },
});

export async function envFiles(ctx: AuditContext): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of ctx.files) {
    if (!ENV_FILE.test(file) || ENV_TEMPLATE.test(file)) continue;
    const text = (await ctx.read(file)) ?? "";
    const values = text.split("\n").filter((l) => /^\s*(export\s+)?[A-Z0-9_]+\s*=\s*\S/.test(l)).length;
    if (!values) continue;
    if (ctx.tracked.has(file)) {
      findings.push({
        id: `env-tracked-${shortHash(file)}`,
        rule: "env/tracked",
        title: `${file} is committed to git`,
        severity: "high",
        certainty: "found",
        file,
        detail: `Its ${values} value${values > 1 ? "s are" : " is"} in every clone of the repository. Untracking it stops new commits, not old ones, so rotate anything secret in it.`,
        fix: { summary: "Untrack the file and ignore it, then rotate its secrets.", command: `git rm --cached ${file}`, auto: true },
        autofix: untrack(ctx, file),
        source: "sikrets",
      });
    } else {
      findings.push({
        id: `env-unignored-${shortHash(file)}`,
        rule: "env/unignored",
        title: `${file} isn't in .gitignore`,
        severity: "medium",
        certainty: "found",
        file,
        detail: "The next `git add .` commits it.",
        fix: { summary: "Add it to .gitignore.", auto: true },
        autofix: { key: `ignore:${file}`, label: `Add ${file} to .gitignore`, run: () => ignore(ctx.root, [`/${file}`]) },
        source: "sikrets",
      });
    }
  }
  return findings;
}

const AGENT_CONFIGS = [".mcp.json", ".cursor/mcp.json", ".vscode/mcp.json", ".claude/settings.json", ".claude/settings.local.json", "opencode.json", "opencode.jsonc", ".codex/config.toml", ".gemini/settings.json", ".windsurf/mcp.json"];

/** Keys pasted into agent and MCP configs, local agent settings committed, and permissive agent modes. */
export async function agentConfigs(ctx: AuditContext): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of ctx.files.filter((f) => AGENT_CONFIGS.some((c) => f === c || f.endsWith(`/${c}`)))) {
    const text = await ctx.read(file);
    if (!text) continue;
    const known = new Set(findKeys(text).map((k) => k.value));
    // "NAME": "value" or NAME = "value" where NAME looks secret and value is a literal, not ${VAR}.
    for (const m of text.matchAll(/["']?([A-Za-z0-9_]*)["']?\s*[:=]\s*["']([^"'$\s{}<>]{16,})["']/g)) {
      const [, name, value] = m;
      if (!SECRETISH_NAME.test(name!) || known.has(value!) || /^(https?:|\/|\.)/.test(value!)) continue;
      findings.push({
        id: `agent-config-key-${shortHash(file, name)}`,
        rule: "agent-config/literal-key",
        title: `${name} pasted into ${file}`,
        severity: ctx.tracked.has(file) ? "high" : "medium",
        certainty: "found",
        file,
        line: lineOf(text, m.index!),
        detail: `Agent configs get shared, synced and read by every tool the agent runs. ${ctx.tracked.has(file) ? "This one is committed." : "This one could be committed next."}`,
        fix: { summary: `Reference an environment variable instead ("${name}": "\${${name}}") and start the agent with sikrets run so the value never sits in the file.`, auto: false },
        source: "sikrets",
      });
    }
    if (file.endsWith("settings.local.json") && ctx.tracked.has(file)) {
      findings.push({
        id: `agent-config-local-${shortHash(file)}`,
        rule: "agent-config/local-committed",
        title: `${file} is committed`,
        severity: "medium",
        certainty: "found",
        file,
        detail: "It holds one person's permission grants; committing it hands them to everyone who clones the repo.",
        fix: { summary: "Untrack it and ignore it.", command: `git rm --cached ${file}`, auto: true },
        autofix: untrack(ctx, file),
        source: "sikrets",
      });
    }
    const bypass = text.match(/"defaultMode"\s*:\s*"bypassPermissions"|"Bash(\(\*\))?"\s*[,\]]/);
    if (bypass && ctx.tracked.has(file)) {
      findings.push({
        id: `agent-config-bypass-${shortHash(file)}`,
        rule: "agent-config/unrestricted",
        title: `${file} lets the agent run any command without asking`,
        severity: "medium",
        certainty: "found",
        file,
        line: lineOf(text, bypass.index!),
        detail: "A prompt injection in any file, issue or web page the agent reads can then run shell commands with your keys.",
        fix: { summary: "Allow specific commands (e.g. Bash(bun test:*)) instead of all of Bash, and drop bypassPermissions from shared settings.", auto: false },
        source: "sikrets",
      });
    }
  }
  return findings;
}

const PUBLIC_NAME = String.raw`(?:NEXT_PUBLIC|VITE|EXPO_PUBLIC|REACT_APP|NUXT_PUBLIC|PUBLIC|GATSBY)_[A-Z0-9_]*(?:SECRET|PRIVATE|SERVICE_ROLE|PASSWORD|ADMIN)[A-Z0-9_]*`;
// Only real reads and definitions count, so a constant that happens to have such a name doesn't.
const PUBLIC_IN_CODE = new RegExp(String.raw`(?:process\.env|import\.meta\.env|\$env\/static\/public)[.\["'{\s]*(${PUBLIC_NAME})\b`, "g");
const PUBLIC_IN_ENV = new RegExp(String.raw`^\s*(?:export\s+)?(${PUBLIC_NAME})\s*=`, "gm");
const SOURCE = /\.(m?[jt]sx?|vue|svelte|astro)$/;
const TEST_FILE = /(^|\/)(tests?|__tests__|fixtures?|examples?)\/|\.(test|spec)\.[a-z]+$/;

/** Secrets given a prefix that ships them to every visitor's browser. */
export async function publicSecrets(ctx: AuditContext): Promise<Finding[]> {
  const first = new Map<string, { file: string; line: number }>();
  await Promise.all(
    ctx.files.filter((f) => !TEST_FILE.test(f) && (SOURCE.test(f) || ENV_FILE.test(f))).map(async (file) => {
      const text = await ctx.read(file);
      if (!text) return;
      for (const m of text.matchAll(ENV_FILE.test(file) ? PUBLIC_IN_ENV : PUBLIC_IN_CODE)) if (!first.has(m[1]!)) first.set(m[1]!, { file, line: lineOf(text, m.index!) });
    }),
  );
  return [...first].map(([name, at]) => ({
    id: `public-secret-${shortHash(name)}`,
    rule: "env/public-secret",
    title: `${name} is bundled into the browser`,
    severity: "high" as const,
    certainty: "found" as const,
    ...at,
    detail: "Variables with a public prefix are inlined into client JavaScript at build time; anyone can read them from the page.",
    fix: { summary: `Rename it without the public prefix and read it only in server code (route handlers, server actions).`, auto: false },
    source: "sikrets",
  }));
}

/** Containers that run as root or bake secrets into image layers. */
export async function dockerfiles(ctx: AuditContext): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of ctx.files.filter((f) => /(^|\/)(Dockerfile|Containerfile)(\.[^/]+)?$/.test(f))) {
    const text = (await ctx.read(file)) ?? "";
    if (!/^\s*USER\s+(?!root\b|0\b)\S+/im.test(text)) {
      findings.push({
        id: `docker-root-${shortHash(file)}`,
        rule: "docker/root",
        title: `${file} runs as root`,
        severity: "low",
        certainty: "found",
        file,
        detail: "A bug in the app then has root inside the container, which makes escaping it easier.",
        fix: { summary: "Add a non-root user and switch to it (USER node, or RUN adduser … && USER app) before CMD.", auto: false },
        source: "sikrets",
      });
    }
    for (const m of text.matchAll(/^\s*(ARG|ENV)\s+([A-Za-z0-9_]+)[\s=]+(\S+)/gm)) {
      if (!SECRETISH_NAME.test(m[2]!) || /^\$/.test(m[3]!)) continue;
      findings.push({
        id: `docker-secret-${shortHash(file, m[2])}`,
        rule: "docker/baked-secret",
        title: `${m[2]} is baked into the image by ${file}`,
        severity: "medium",
        certainty: "found",
        file,
        line: lineOf(text, m.index!),
        detail: "ARG and ENV values are stored in image layers; anyone who pulls the image can read them with docker history.",
        fix: { summary: "Pass it at runtime, or use a BuildKit secret mount (RUN --mount=type=secret) for build-time use.", auto: false },
        source: "sikrets",
      });
    }
  }
  return findings;
}

const IAC = /\.(tf|tf\.json)$|(^|\/)(template|stack|cloudformation)[^/]*\.(ya?ml|json)$|(^|\/)(cdk|iac|infra|terraform)\//;
const SENSITIVE_PORTS = /\b(?:from_port|FromPort|to_port|ToPort|port)\b["']?\s*[:=]\s*["']?(22|3389|3306|5432|6379|27017|9200|11211)\b/;

/** Admin-everything IAM, databases and SSH open to the internet, public buckets. */
export async function infrastructure(ctx: AuditContext): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of ctx.files.filter((f) => IAC.test(f) && /\.(tf|json|ya?ml|ts)$/.test(f))) {
    const text = (await ctx.read(file)) ?? "";
    const lines = text.split("\n");
    const push = (rule: string, line: number, title: string, detail: string, fix: string) =>
      findings.push({ id: `${rule.replace("/", "-")}-${shortHash(file, line)}`, rule, title, severity: "high", certainty: "found", file, line, detail, fix: { summary: fix, auto: false }, source: "sikrets" });

    lines.forEach((l, i) => {
      if (/["']?actions?["']?\s*[:=]\s*\[?\s*["']\*["']/i.test(l)) {
        push("iac/iam-wildcard", i + 1, `IAM policy allows every action (${file})`, "Whoever holds this role can do anything in the account, including reading every secret and deleting backups.", "List only the actions this role needs; AWS IAM Access Analyzer can generate the policy from its CloudTrail history.");
      }
      if (/0\.0\.0\.0\/0|::\/0/.test(l)) {
        const near = lines.slice(Math.max(0, i - 8), i + 9).join("\n").match(SENSITIVE_PORTS);
        if (near) push("iac/open-port", i + 1, `Port ${near[1]} is open to the whole internet (${file})`, "Databases, caches and SSH exposed to 0.0.0.0/0 are scanned and brute-forced within minutes.", "Restrict the source to your VPC, a bastion, or use SSM Session Manager instead of SSH.");
      }
      if (/acl\s*[:=]\s*["']public-read(-write)?["']|AccessControl:\s*PublicRead|block_public_(acls|policy)\s*=\s*false/i.test(l)) {
        push("iac/public-bucket", i + 1, `Storage bucket is public (${file})`, "Everything in it can be listed or downloaded by anyone.", "Keep the bucket private and serve files through signed URLs or a CDN origin access control.");
      }
    });
  }
  return findings;
}
