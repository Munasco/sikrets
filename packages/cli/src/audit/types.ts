export type Severity = "critical" | "high" | "medium" | "low";

/**
 * "found": a check proved it (a key matched a known format, a file is tracked, an API said so).
 * "review": likely, but a person has to confirm it (agent findings, account settings we can't see).
 */
export type Certainty = "found" | "review";

export interface AutoFix {
  /** Fixes that share a key run once (e.g. one `bun audit fix` for many packages). */
  key: string;
  label: string;
  run: () => Promise<void>;
}

export interface Finding {
  /** Stable across runs, so Linear issues and `--fix` can refer to it. */
  id: string;
  rule: string;
  title: string;
  severity: Severity;
  certainty: Certainty;
  file?: string;
  line?: number;
  /** Why it matters, in a sentence. */
  detail: string;
  /** Never a secret value: masked, or a commit or setting name. */
  evidence?: string;
  fix: { summary: string; command?: string; auto: boolean };
  source: string;
  /** Runtime only; dropped when the report is saved. */
  autofix?: AutoFix;
}

export interface Report {
  version: 1;
  root: string;
  project: string;
  createdAt: string;
  agent: string | null;
  findings: Finding[];
  /** Checks that couldn't run, and why. Shown so a clean report never hides a skipped check. */
  skipped: { check: string; reason: string }[];
}

export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];
export const bySeverity = (a: Finding, b: Finding) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity);
