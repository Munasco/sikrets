import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runAudit } from "./index.ts";
import { findKeys, mask } from "./patterns.ts";
import type { Report } from "./types.ts";

// Fake keys are assembled at runtime so this file never contains one that push protection or a
// scanner would flag.
const AWS = "AKIA" + "QX7RZ2M4WJ5LTN6B";
const GITHUB = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

let root: string;
let home: string;
let report: Report;

const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, env: { ...Bun.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "audit-repo-"));
  home = await mkdtemp(path.join(tmpdir(), "audit-home-"));
  git("init", "-q");
  // A key committed and later deleted: only history has it.
  await Bun.write(path.join(root, "old.ts"), `const key = "${AWS}";\n`);
  git("add", ".");
  git("commit", "-qm", "one");
  await Bun.write(path.join(root, "old.ts"), "const key = process.env.KEY;\n");
  await Bun.write(path.join(root, ".gitignore"), ".env.local\n");
  await Bun.write(path.join(root, ".env"), "DATABASE_URL=postgres://x\n");
  await Bun.write(path.join(root, ".env.local"), `GITHUB_TOKEN=${GITHUB}\n`);
  await Bun.write(path.join(root, ".env.example"), "DATABASE_URL=\n");
  await Bun.write(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { x: { env: { SERVICE_API_KEY: "q8Zr3TnW5yLp1VxK7cHs" } } } }));
  await Bun.write(path.join(root, "app.ts"), "export const s = process.env.NEXT_PUBLIC_STRIPE_SECRET;\n");
  await Bun.write(path.join(root, "Dockerfile"), "FROM node:22\nENV API_TOKEN=abc123\nCMD node app.js\n");
  await Bun.write(path.join(root, "infra/main.tf"), 'resource "aws_security_group_rule" "db" {\n  from_port = 5432\n  cidr_blocks = ["0.0.0.0/0"]\n}\n');
  await Bun.write(
    path.join(root, ".github/workflows/ci.yml"),
    "on: pull_request\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: some/action@v1\n      - run: |\n          echo \"${{ github.event.pull_request.title }}\"\n",
  );
  git("add", ".env", "old.ts", ".gitignore", ".mcp.json", "app.ts", "Dockerfile", "infra", ".github");
  git("commit", "-qm", "two");
  const prevHome = Bun.env.HOME;
  Bun.env.HOME = home; // keep the machine checks off the real home folder
  try {
    report = await runAudit(root, { agent: null });
  } finally {
    Bun.env.HOME = prevHome;
  }
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

const rules = () => report.findings.map((f) => f.rule);

test("finds a key that only lives in git history", () => {
  const f = report.findings.find((x) => x.rule.startsWith("secret/") && x.rule.includes("aws"));
  expect(f?.severity).toBe("critical");
  expect(f?.detail).toContain("git history");
});

test("never stores a key value in the report", () => {
  const json = JSON.stringify(report);
  expect(json).not.toContain(AWS);
  expect(json).not.toContain(GITHUB);
});

test("flags a committed .env, but not an ignored one or a template", () => {
  expect(report.findings.find((f) => f.rule === "env/tracked")?.file).toBe(".env");
  expect(report.findings.filter((f) => f.rule === "env/tracked" || f.rule === "env/unignored").map((f) => f.file)).not.toContain(".env.example");
  expect(report.findings.find((f) => f.rule === "env/plaintext")?.file).toBe(".env.local");
});

test("finds the rest of the planted issues", () => {
  for (const rule of ["agent-config/literal-key", "env/public-secret", "docker/root", "docker/baked-secret", "iac/open-port", "github-actions/script-injection", "github-actions/unpinned", "github-actions/permissions"]) {
    expect(rules()).toContain(rule);
  }
});

test("the committed .env has a working autofix", async () => {
  const f = report.findings.find((x) => x.rule === "env/tracked")!;
  await f.autofix!.run();
  expect(git("ls-files", ".env").stdout.toString()).toBe("");
  expect(await Bun.file(path.join(root, ".gitignore")).text()).toContain("/.env");
});

test("placeholders and stand-ins aren't keys", () => {
  expect(findKeys("AKIAIOSFODNN7EXAMPLE sk-sikrets-" + "a".repeat(32))).toHaveLength(0);
  expect(mask(GITHUB)).toBe("ghp_…q7R8");
});
