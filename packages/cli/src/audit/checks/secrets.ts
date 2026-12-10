import { AUDIT } from "../../constants.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { lineOf, sh, TIMED_OUT, type AuditContext } from "../context.ts";
import { findKeys, KEY_HINT, keyHash, mask } from "../patterns.ts";
import type { Finding, Severity } from "../types.ts";

interface Sighting {
  name: string;
  rule: string;
  masked: string;
  file: string;
  line: number;
  /** Set when the key is only in an old commit, not in the files on disk. */
  commit?: string;
  certain: boolean;
  source: string;
}

const ENV_FILE = /(^|\/)\.env(\.[^/]+)?$/;
const ENV_TEMPLATE = /\.(example|sample|template|dist|defaults)$/;

/**
 * Keys in the code a commit could pick up, and keys anywhere in git history. Both are found the
 * same way; a key that left the working tree but stays in history is still leaked.
 */
export async function secrets(ctx: AuditContext): Promise<Finding[]> {
  const seen = new Map<string, Sighting[]>();
  const add = (hash: string, s: Sighting) => seen.set(hash, [...(seen.get(hash) ?? []), s]);

  await Promise.all(
    ctx.files.map(async (file) => {
      if (ENV_FILE.test(file) && !ctx.tracked.has(file)) return; // ignored-by-name .env files are covered by env checks
      const text = await ctx.read(file);
      if (!text) return;
      const keys = findKeys(text).map((m) => ({ m, line: lineOf(text, m.index) }));
      for (const { m, line } of keys) {
        const crowded = keys.filter((k) => k.line === line).length >= CROWDED;
        add(keyHash(m.value), { name: m.pattern.name, rule: m.pattern.id, masked: mask(m.value), file, line, certain: !crowded && !looksFake(file, m.value), source: "sikrets" });
      }
    }),
  );

  if (ctx.git) {
    for (const [hash, s] of await history(ctx)) add(hash, s);
  }

  const findings: Finding[] = [];
  const doubtful = new Map<string, Sighting[]>();
  for (const [hash, sightings] of seen) {
    const current = sightings.find((s) => !s.commit);
    const first = current ?? sightings[0]!;
    if (!sightings.some((s) => s.certain)) {
      doubtful.set(first.file, [...(doubtful.get(first.file) ?? []), first]);
      continue;
    }
    const tracked = current ? ctx.tracked.has(current.file) : true;
    const severity: Severity = tracked ? "critical" : "high";
    const where = current
      ? `${current.file}:${current.line}${sightings.some((s) => s.commit) ? " and in git history" : ""}`
      : `git history, commit ${first.commit!.slice(0, 7)} (${first.file}:${first.line})`;
    findings.push({
      id: `secret-${hash.slice(0, 8)}`,
      rule: `secret/${first.rule}`,
      title: current && !tracked ? `${first.name} in a file git would commit` : `${first.name} committed to git`,
      severity,
      certainty: "found",
      file: first.file,
      line: first.line,
      detail: tracked
        ? `Anyone who can read this repository, now or in any clone or fork, can use it. Deleting the line doesn't remove it from history. Seen at ${where}.`
        : `It isn't committed yet, but nothing stops the next commit picking it up. Seen at ${where}.`,
      evidence: first.masked,
      fix: {
        summary: tracked
          ? "Revoke the key at the provider and issue a new one, then keep it in Sikrets instead of the code (sikrets add <provider>/api-key)."
          : "Move the key into Sikrets (sikrets add <provider>/api-key) and read it at runtime with sikrets run.",
        auto: false,
      },
      source: first.source,
    });
  }
  // Test fixtures, scanner allowlists and fake-looking keys: one item for a person to glance at.
  if (doubtful.size) {
    const files = [...doubtful.keys()];
    const count = [...doubtful.values()].reduce((n, l) => n + l.length, 0);
    findings.push({
      id: `secret-doubtful-${keyHash(files.sort().join()).slice(0, 8)}`,
      rule: "secret/likely-fake",
      title: `${count} key-shaped string${count > 1 ? "s" : ""} in tests and examples (${files.length} file${files.length > 1 ? "s" : ""})`,
      severity: "low",
      certainty: "review",
      detail: "They look like fixtures or examples. Confirm none of them is a real key.",
      evidence: files.slice(0, 5).join(", ") + (files.length > 5 ? `, +${files.length - 5} more` : ""),
      fix: { summary: "If one is real, revoke it at the provider. Otherwise nothing to do.", auto: false },
      source: "sikrets",
    });
  }
  return findings;
}

/** Three or more keys on one line is a list of examples or rules, not a config. */
const CROWDED = 3;
const TEST_PATH = /(^|\/)(tests?|__tests__|__mocks__|fixtures?|spec|eval|evals|examples?|testdata|mocks?)\/|\.(test|spec)\.[a-z]+$|(^|\/)(gitleaks|patterns?|rules?)\.[a-z]+$/i;
const FAKE_VALUE = /test|fake|dummy|sample|mock|ABCDEFGH|abcdefgh|12345678|XXXX/i;
const looksFake = (file: string, value: string) => TEST_PATH.test(file) || FAKE_VALUE.test(value);

// Lockfiles and minified bundles hold no hand-written keys but can be most of a repo's history.
const HISTORY_EXCLUDES = [":(exclude,glob)**/*.lock", ":(exclude,glob)**/*.lockb", ":(exclude,glob)**/package-lock.json", ":(exclude,glob)**/pnpm-lock.yaml", ":(exclude,glob)**/*.min.js", ":(exclude,glob)**/*.map"];
const GITLEAKS_TIMEOUT_MS = 2 * 60_000;
const HISTORY_TIMEOUT_MS = 5 * 60_000;

/**
 * Paths that were ever over the size limit in any commit (generated catalogs, data dumps). They can
 * make history a gigabyte of diffs and hold no hand-written keys.
 */
async function largeHistoryPaths(ctx: AuditContext): Promise<string[]> {
  const objects = await sh(["git", "rev-list", "--all", "--objects"], { cwd: ctx.root });
  if (objects.code !== 0) return [];
  const sizes = await sh(["git", "cat-file", "--batch-check=%(objecttype) %(objectsize) %(rest)"], { cwd: ctx.root, stdin: objects.stdout });
  const paths = new Set<string>();
  for (const row of sizes.stdout.split("\n")) {
    const [type, size, ...rest] = row.split(" ");
    const file = rest.join(" ");
    if (type === "blob" && Number(size) > AUDIT.maxFileBytes && file && !/\s/.test(file)) paths.add(file);
  }
  return [...paths];
}

async function history(ctx: AuditContext): Promise<[string, Sighting][]> {
  const large = await largeHistoryPaths(ctx);
  if (large.length) ctx.skip(`git history of ${large.length} large file${large.length > 1 ? "s" : ""}`, `over ${AUDIT.maxFileBytes / 1_000_000} MB in some commit: ${large.slice(0, 3).join(", ")}${large.length > 3 ? ", …" : ""}`);
  const excludes = [...HISTORY_EXCLUDES, ...large.map((p) => `:(exclude,literal)${p}`)];
  if (Bun.which("gitleaks")) {
    const rows = await gitleaksHistory(ctx, excludes);
    if (rows) return rows;
  } else {
    ctx.skip("git history (full rules)", "gitleaks isn't installed, so history was checked for Sikrets' built-in key formats only (brew install gitleaks)");
  }
  return builtinHistory(ctx, excludes);
}

/** gitleaks' ~200 rules over every commit, or undefined if it fails or runs too long. */
async function gitleaksHistory(ctx: AuditContext, excludes: string[]): Promise<[string, Sighting][] | undefined> {
  // Unredacted output only so the same key can be recognised across commits; it goes to a private
  // temp folder, is hashed and masked in memory, and the folder is deleted before returning.
  const dir = await mkdtemp(path.join(tmpdir(), "sikrets-audit-"));
  const out = path.join(dir, "report.json");
  try {
    const r = await sh(["gitleaks", "git", "--no-banner", "--log-level", "error", "--exit-code", "0", "--log-opts", ["--all", "--", ".", ...excludes].join(" "), "--report-format", "json", "--report-path", out, "."], { cwd: ctx.root, timeoutMs: GITLEAKS_TIMEOUT_MS });
    if (r.code !== 0) {
      ctx.skip("git history (full rules)", r.code === TIMED_OUT ? `gitleaks took over ${GITLEAKS_TIMEOUT_MS / 60_000} minutes, so history was checked for Sikrets' built-in key formats only` : `gitleaks failed (${r.stderr.trim().split("\n").at(-1)}); used Sikrets' built-in key formats`);
      return undefined;
    }
    const rows = (await Bun.file(out).json()) as { RuleID: string; Description: string; File: string; StartLine: number; Commit: string; Secret: string }[];
    return rows.map((r) => [
      keyHash(r.Secret),
      {
        name: r.Description || r.RuleID,
        rule: r.RuleID,
        masked: mask(r.Secret),
        file: r.File,
        line: r.StartLine,
        commit: r.Commit,
        // gitleaks' generic rule is entropy-based; worth a look, not proof.
        certain: r.RuleID !== "generic-api-key" && !looksFake(r.File, r.Secret),
        source: "gitleaks",
      },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Streams `git log -p` (it can be gigabytes) and checks added lines for the built-in key formats. */
async function builtinHistory(ctx: AuditContext, excludes: string[]): Promise<[string, Sighting][]> {
  const p = Bun.spawn(["git", "log", "--all", "-p", "-U0", "--no-color", "--no-ext-diff", "--format=commit %H", "--", ".", ...excludes], { cwd: ctx.root, stdout: "pipe", stderr: "ignore", timeout: HISTORY_TIMEOUT_MS });
  const out: [string, Sighting][] = [];
  let commit = "";
  let file = "";
  let line = 0;
  const onLine = (row: string) => {
    if (row.startsWith("commit ")) commit = row.slice(7);
    else if (row.startsWith("+++ ")) file = row.slice(row.indexOf("/") + 1);
    else if (row.startsWith("@@")) line = Number(row.match(/\+(\d+)/)?.[1] ?? 0);
    else if (row.startsWith("+")) {
      if (KEY_HINT.test(row)) {
        const keys = findKeys(row);
        for (const m of keys) out.push([keyHash(m.value), { name: m.pattern.name, rule: m.pattern.id, masked: mask(m.value), file, line, commit, certain: keys.length < CROWDED && !looksFake(file, m.value), source: "sikrets" }]);
      }
      line++;
    }
  };
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of p.stdout) {
    const text = rest + decoder.decode(chunk, { stream: true });
    const rows = text.split("\n");
    rest = rows.pop()!;
    for (const row of rows) onLine(row);
  }
  if (rest) onLine(rest);
  if ((await p.exited) !== 0) ctx.skip("git history", p.signalCode ? `git log took over ${HISTORY_TIMEOUT_MS / 60_000} minutes; history was only partly checked` : "git log failed");
  return out;
}

/** Real keys sitting in plaintext .env files on this machine: ignored by git, but one copy away. */
export async function plaintextEnv(ctx: AuditContext): Promise<Finding[]> {
  const envFiles = [...ctx.ignored, ...ctx.files.filter((f) => !ctx.tracked.has(f))].filter((f) => ENV_FILE.test(f) && !ENV_TEMPLATE.test(f));
  const findings: Finding[] = [];
  for (const file of new Set(envFiles)) {
    const text = await ctx.read(file);
    const keys = text ? findKeys(text) : [];
    if (!keys.length) continue;
    findings.push({
      id: `plaintext-env-${keyHash(file).slice(0, 8)}`,
      rule: "env/plaintext",
      title: `${keys.length} live key${keys.length > 1 ? "s" : ""} in plaintext ${file}`,
      severity: "low",
      certainty: "found",
      file,
      detail: `Any process on this machine, including every agent and npm install script, can read ${keys.map((k) => k.pattern.name).join(", ")}.`,
      fix: { summary: "Keep the real values in Sikrets and let `sikrets env pull` write stand-ins here; `sikrets run -- <cmd>` injects the real ones.", auto: false },
      source: "sikrets",
    });
  }
  return findings;
}
