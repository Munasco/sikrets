import path from "node:path";
import { AUDIT } from "../constants.ts";
import { configDir } from "../store.ts";
import { readJson, writePrivate } from "../core/fs.ts";
import { agentReview, type AgentName } from "./agent.ts";
import { checklist, github, machine } from "./checks/accounts.ts";
import { dependencies } from "./checks/deps.ts";
import { agentConfigs, dockerfiles, envFiles, infrastructure, publicSecrets } from "./checks/files.ts";
import { plaintextEnv, secrets } from "./checks/secrets.ts";
import { workflows } from "./checks/workflows.ts";
import { createContext, shortHash, type AuditContext } from "./context.ts";
import { bySeverity, type Finding, type Report } from "./types.ts";

const CHECKS: [string, (ctx: AuditContext) => Promise<Finding[]>][] = [
  ["keys in code and history", secrets],
  ["plaintext .env files", plaintextEnv],
  [".env files", envFiles],
  ["agent configs", agentConfigs],
  ["public env variables", publicSecrets],
  ["GitHub Actions", workflows],
  ["Dockerfiles", dockerfiles],
  ["infrastructure", infrastructure],
  ["dependencies", dependencies],
  ["GitHub settings", github],
  ["this machine", machine],
  ["checklist", checklist],
];

export interface AuditOptions {
  agent: AgentName | null;
  /** Why there's no agent, shown under "Not checked". */
  noAgentReason?: string;
  /** Called as each stage starts, for progress on stderr. */
  progress?: (message: string) => void;
}

export async function runAudit(root: string, opts: AuditOptions): Promise<Report> {
  const ctx = await createContext(root);
  opts.progress?.(`Checking ${ctx.files.length} files${ctx.git ? " and git history" : ""}…`);
  const results = await Promise.all(
    CHECKS.map(([name, check]) =>
      check(ctx).catch((error) => {
        ctx.skip(name, error instanceof Error ? error.message : String(error));
        return [] as Finding[];
      }),
    ),
  );
  const findings = results.flat();

  if (opts.agent) {
    opts.progress?.(`Asking ${opts.agent} to review the code (read-only, a few minutes)…`);
    const reviewed = await agentReview(opts.agent, root, findings).catch((error) => {
      ctx.skip(`${opts.agent} review`, error instanceof Error ? error.message : String(error));
      return [];
    });
    findings.push(...reviewed);
  } else {
    ctx.skip("code review", opts.noAgentReason ?? "no coding agent found (install claude, codex or opencode)");
  }

  const unique = [...new Map(findings.map((f) => [f.id, f])).values()].sort(bySeverity);
  return { version: 1, root, project: path.basename(root), createdAt: new Date().toISOString(), agent: opts.agent, findings: unique, skipped: ctx.skipped };
}

export const reportFile = (root: string) => path.join(configDir(), AUDIT.dir, `${path.basename(root)}-${shortHash(root)}.json`);

/** Owner-only, outside the repo, and without autofix functions or any secret value. */
export async function saveReport(report: Report) {
  const file = reportFile(report.root);
  await writePrivate(file, JSON.stringify(report, (k, v) => (k === "autofix" ? undefined : v), 2) + "\n");
  return file;
}

export const loadReport = (root: string) => readJson<Report | undefined>(reportFile(root), undefined);
