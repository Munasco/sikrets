import path from "node:path";
import { AUDIT } from "../../constants.ts";
import { readSmallText, sh, shortHash, type AuditContext } from "../context.ts";
import type { Finding } from "../types.ts";

const gh = (ctx: AuditContext, args: string[]) => sh(["gh", ...args], { cwd: ctx.root, timeoutMs: 20_000 });

async function githubRepo(ctx: AuditContext) {
  const url = (await sh(["git", "remote", "get-url", "origin"], { cwd: ctx.root })).stdout.trim();
  const m = url.match(/github\.com[:/]([^/]+)\/(.+?)(\.git)?$/);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** The GitHub side: your 2FA, and the repository's secret scanning, Dependabot and branch protection. */
export async function github(ctx: AuditContext): Promise<Finding[]> {
  if (!ctx.git) return [];
  const repo = await githubRepo(ctx);
  if (!repo) return [];
  if (!Bun.which("gh")) {
    ctx.skip("GitHub settings", "the gh CLI isn't installed");
    return [];
  }
  const [user, info, alerts] = await Promise.all([gh(ctx, ["api", "user"]), gh(ctx, ["api", `repos/${repo}`]), gh(ctx, ["api", `repos/${repo}/vulnerability-alerts`])]);
  if (info.code !== 0) {
    ctx.skip("GitHub settings", /auth|login/i.test(info.stderr) ? "gh isn't signed in (gh auth login)" : `couldn't read ${repo}`);
    return [];
  }
  const findings: Finding[] = [];
  const base = { certainty: "found" as const, source: "gh" };

  const me = user.code === 0 ? (JSON.parse(user.stdout) as { login: string; two_factor_authentication?: boolean }) : undefined;
  if (me?.two_factor_authentication === false) {
    findings.push({
      ...base,
      id: `github-2fa-${shortHash(me.login)}`,
      rule: "account/github-2fa",
      title: `Two-factor authentication is off for GitHub (${me.login})`,
      severity: "critical",
      detail: "Your password alone opens every repository, secret and deploy key you can reach.",
      fix: { summary: "Turn on two-factor authentication with a passkey or authenticator app, and save the recovery codes off this laptop.", command: AUDIT.links.githubSecurity, auto: false },
    });
  }

  const repoInfo = JSON.parse(info.stdout) as { default_branch: string; private: boolean; permissions?: { admin?: boolean }; security_and_analysis?: Record<string, { status: string } | undefined> };
  const sa = repoInfo.security_and_analysis;
  const off = (["secret_scanning", "secret_scanning_push_protection"] as const).filter((k) => sa?.[k]?.status === "disabled");
  if (off.length) {
    const command = `gh api -X PATCH repos/${repo} ${off.map((k) => `-f security_and_analysis[${k}][status]=enabled`).join(" ")}`;
    findings.push({
      ...base,
      id: `github-secret-scanning-${shortHash(repo)}`,
      rule: "github/secret-scanning",
      title: `GitHub secret scanning${off.includes("secret_scanning_push_protection") ? " and push protection are" : " is"} off for ${repo}`,
      severity: "medium",
      detail: "Push protection blocks a commit that contains a known key format before it reaches GitHub.",
      fix: { summary: "Turn them on.", command, auto: true },
      autofix: {
        key: `gh-secret-scanning:${repo}`,
        label: `Turn on secret scanning for ${repo}`,
        run: async () => {
          const r = await sh(command.split(" "), { cwd: ctx.root });
          if (r.code !== 0) throw new Error(r.stderr.trim());
        },
      },
    });
  }

  if (alerts.code !== 0 && repoInfo.permissions?.admin) {
    findings.push({
      ...base,
      id: `github-dependabot-${shortHash(repo)}`,
      rule: "github/dependabot",
      title: `Dependabot alerts are off for ${repo}`,
      severity: "low",
      detail: "You won't hear about a new vulnerability in a dependency until something runs an audit.",
      fix: { summary: "Turn them on.", command: `gh api -X PUT repos/${repo}/vulnerability-alerts`, auto: true },
      autofix: {
        key: `gh-dependabot:${repo}`,
        label: `Turn on Dependabot alerts for ${repo}`,
        run: async () => {
          const r = await gh(ctx, ["api", "-X", "PUT", `repos/${repo}/vulnerability-alerts`]);
          if (r.code !== 0) throw new Error(r.stderr.trim());
        },
      },
    });
  }

  const branch = repoInfo.default_branch;
  const [protection, rules] = await Promise.all([gh(ctx, ["api", `repos/${repo}/branches/${branch}/protection`]), gh(ctx, ["api", `repos/${repo}/rules/branches/${branch}`])]);
  const hasRules = rules.code === 0 && (JSON.parse(rules.stdout) as unknown[]).length > 0;
  if (protection.code !== 0 && /not protected/i.test(protection.stdout + protection.stderr) && !hasRules) {
    findings.push({
      ...base,
      id: `github-branch-${shortHash(repo, branch)}`,
      rule: "github/branch-protection",
      title: `Anyone with push access can push straight to ${branch}`,
      severity: "medium",
      detail: "One stolen token or one agent with write access can change production code with no review and rewrite history.",
      fix: { summary: `Add a ruleset for ${branch}: require a pull request, block force pushes and deletion.`, command: `https://github.com/${repo}/settings/rules/new`, auto: false },
    });
  }
  return findings;
}

/** Long-lived credentials sitting on this machine, outside any project. */
export async function machine(ctx: AuditContext): Promise<Finding[]> {
  const home = Bun.env.HOME;
  if (!home) return [];
  const findings: Finding[] = [];
  const aws = await readSmallText(path.join(home, ".aws", "credentials"));
  if (aws) {
    const profiles: string[] = [];
    let current = "";
    const temp = new Set<string>();
    const longLived = new Set<string>();
    for (const l of aws.split("\n")) {
      const section = l.match(/^\s*\[([^\]]+)\]/);
      if (section) current = section[1]!;
      if (/^\s*aws_access_key_id\s*=\s*AKIA/.test(l)) longLived.add(current);
      if (/^\s*aws_session_token\s*=/.test(l)) temp.add(current);
    }
    for (const p of longLived) if (!temp.has(p)) profiles.push(p);
    if (profiles.length) {
      findings.push({
        id: `machine-aws-keys-${shortHash(...profiles)}`,
        rule: "machine/aws-long-lived-keys",
        title: `Permanent AWS access keys in ~/.aws/credentials (${profiles.join(", ")})`,
        severity: "high",
        certainty: "found",
        file: "~/.aws/credentials",
        detail: "They never expire, and every agent, script and npm package you run can read the file.",
        fix: { summary: "Sign in with IAM Identity Center (aws configure sso) for short-lived keys, then delete these keys in IAM.", command: AUDIT.links.awsSso, auto: false },
        source: "sikrets",
      });
    }
  }
  const npmrc = await readSmallText(path.join(home, ".npmrc"));
  if (npmrc && /_authToken\s*=\s*(?!\$\{)\S{20,}/.test(npmrc)) {
    findings.push({
      id: "machine-npm-token",
      rule: "machine/npm-token",
      title: "npm publish token in ~/.npmrc",
      severity: "medium",
      certainty: "found",
      file: "~/.npmrc",
      detail: "A malicious install script can read it and publish a poisoned version of your packages; that's how worms like Shai-Hulud spread.",
      fix: { summary: "Publish from CI with trusted publishing (OIDC) and remove the token, or use a granular token that expires.", auto: false },
      source: "sikrets",
    });
  }
  return findings;
}

/**
 * Things no API shows us, chosen by what the project uses. Like an accessibility audit's manual
 * checks: listed once, for a person to confirm.
 */
export async function checklist(ctx: AuditContext): Promise<Finding[]> {
  const pkgs = (await Promise.all(ctx.files.filter((f) => f.endsWith("package.json")).map((f) => ctx.read(f)))).join("\n");
  const has = (re: RegExp) => re.test(pkgs) || ctx.files.some((f) => re.test(f));
  const items: { key: string; when: boolean; severity: Finding["severity"]; title: string; detail: string; fix: string }[] = [
    {
      key: "recovery-codes",
      when: true,
      severity: "medium",
      title: "Recovery codes for GitHub, email, your domain registrar and cloud accounts are stored somewhere that survives losing this laptop",
      detail: "Without them, a lost or dead machine can lock you out of everything at once.",
      fix: "Save each account's backup codes in a password manager with cloud or phone backup.",
    },
    {
      key: "aws-root",
      when: has(/@aws-sdk|aws-cdk|\.tf$|cloudformation|"aws"/),
      severity: "high",
      title: "The AWS root user has MFA and no access keys",
      detail: "Root can't be limited by any policy; its password is the last line of defence for the whole account.",
      fix: "In the AWS console as root: add a passkey or hardware MFA under Security credentials and delete any root access keys.",
    },
    {
      key: "vercel",
      when: has(/(^|\/)vercel\.(json|ts)$|"vercel"|"next"/),
      severity: "medium",
      title: "Vercel team requires 2FA and preview URLs stay behind Deployment Protection",
      detail: "Preview deployments run with your environment variables; one switched to public exposes them to anyone with the link.",
      fix: "Vercel → Team Settings → Security: require 2FA. Project → Settings → Deployment Protection: Vercel Authentication on previews.",
    },
    {
      key: "supabase-rls",
      when: has(/@supabase\//),
      severity: "high",
      title: "Row Level Security is on for every Supabase table the browser can reach",
      detail: "The anon key ships to every visitor; without RLS it reads and writes every row.",
      fix: "Supabase → Database → Advisors lists tables without RLS; enable it and add policies per table.",
    },
    {
      key: "stripe-webhooks",
      when: has(/"stripe"/),
      severity: "high",
      title: "Stripe webhook handlers verify the signature before trusting the event",
      detail: "Without stripe.webhooks.constructEvent anyone can post a fake checkout.session.completed and get the product free.",
      fix: "Verify every webhook with the endpoint's signing secret and the raw request body.",
    },
    {
      key: "prompt-injection",
      when: has(/"(ai|openai|@anthropic-ai\/sdk|@ai-sdk\/[a-z-]+|langchain|@langchain\/core)"/),
      severity: "medium",
      title: "Untrusted text (web pages, emails, uploads, issues) can't make your AI features call tools that act with your keys",
      detail: "Prompt injection turns any document the model reads into instructions.",
      fix: "Keep tools that write, send or spend behind a human approval, and give the model scoped, short-lived credentials.",
    },
  ];
  return items
    .filter((i) => i.when)
    .map((i) => ({
      id: `check-${i.key}`,
      rule: `checklist/${i.key}`,
      title: i.title,
      severity: i.severity,
      certainty: "review" as const,
      detail: i.detail,
      fix: { summary: i.fix, auto: false },
      source: "sikrets",
    }));
}
