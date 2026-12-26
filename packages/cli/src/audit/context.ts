import { createHash } from "node:crypto";
import path from "node:path";
import { AUDIT } from "../constants.ts";

/** Exit code `sh` reports when the program was killed for running too long. */
export const TIMED_OUT = 124;

export interface Shell {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program without a shell. A missing binary or a timeout comes back as a non-zero code. */
export async function sh(cmd: string[], opts: { cwd: string; timeoutMs?: number; env?: Record<string, string>; stdin?: string }): Promise<Shell> {
  try {
    const p = Bun.spawn(cmd, {
      cwd: opts.cwd,
      stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: opts.timeoutMs ?? AUDIT.toolTimeoutMs,
      env: { ...Bun.env, ...opts.env },
    });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const code = await p.exited;
    return p.signalCode ? { code: TIMED_OUT, stdout, stderr: `timed out (${p.signalCode})` } : { code, stdout, stderr };
  } catch (error) {
    return { code: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

export const shortHash = (...parts: unknown[]) => createHash("sha256").update(parts.map(String).join("\0")).digest("hex").slice(0, 8);

export interface AuditContext {
  root: string;
  git: boolean;
  /** Tracked files, relative to root. */
  tracked: Set<string>;
  /** Tracked files plus untracked files git doesn't ignore: what a commit could pick up. */
  files: string[];
  /** Ignored, untracked paths (folders collapsed), e.g. `.env.local`, `node_modules/`. */
  ignored: string[];
  read: (file: string) => Promise<string | undefined>;
  skip: (check: string, reason: string) => void;
  skipped: { check: string; reason: string }[];
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "target", ".turbo", "vendor", ".venv"]);

const split = (out: string) => out.split("\0").filter(Boolean);

export async function createContext(root: string): Promise<AuditContext> {
  const skipped: AuditContext["skipped"] = [];
  const isGit = (await sh(["git", "rev-parse", "--is-inside-work-tree"], { cwd: root })).stdout.trim() === "true";
  let tracked: string[] = [];
  let files: string[] = [];
  let ignored: string[] = [];
  if (isGit) {
    [tracked, files, ignored] = await Promise.all([
      sh(["git", "ls-files", "-z"], { cwd: root }).then((r) => split(r.stdout)),
      sh(["git", "ls-files", "-co", "--exclude-standard", "-z"], { cwd: root }).then((r) => split(r.stdout)),
      sh(["git", "ls-files", "-oi", "--exclude-standard", "--directory", "-z"], { cwd: root }).then((r) => split(r.stdout)),
    ]);
  } else {
    for await (const f of new Bun.Glob("**/*").scan({ cwd: root, dot: true, onlyFiles: true })) {
      if (!f.split("/").some((part) => SKIP_DIRS.has(part))) files.push(f);
    }
    skipped.push({ check: "git history", reason: "not a git repository" });
  }

  const cache = new Map<string, Promise<string | undefined>>();
  const read = (file: string) => {
    if (!cache.has(file)) cache.set(file, readSmallText(path.join(root, file)));
    return cache.get(file)!;
  };
  return {
    root,
    git: isGit,
    tracked: new Set(tracked),
    files: files.filter((f) => !f.split("/").some((part) => SKIP_DIRS.has(part))),
    ignored,
    read,
    skip: (check, reason) => skipped.push({ check, reason }),
    skipped,
  };
}

/** Text of a file, or undefined when it's missing, too big or binary. */
export async function readSmallText(file: string): Promise<string | undefined> {
  const f = Bun.file(file);
  if (!(await f.exists()) || f.size > AUDIT.maxFileBytes) return undefined;
  const bytes = new Uint8Array(await f.arrayBuffer());
  if (bytes.subarray(0, 8000).includes(0)) return undefined;
  return new TextDecoder().decode(bytes);
}

export const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;
