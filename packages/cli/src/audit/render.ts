import { SEVERITIES, type Finding, type Report, type Severity } from "./types.ts";

const color = process.stdout.isTTY && !Bun.env.NO_COLOR;
const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = paint("1");
const dim = paint("2");
const SEVERITY_PAINT: Record<Severity, (s: string) => string> = { critical: paint("1;31"), high: paint("31"), medium: paint("33"), low: paint("2") };

const where = (f: Finding) => (f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "");
const counts = (list: Finding[]) =>
  SEVERITIES.map((s) => [s, list.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n)
    .map(([s, n]) => SEVERITY_PAINT[s](`${n} ${s}`))
    .join(" · ");

function item(f: Finding) {
  const tag = SEVERITY_PAINT[f.severity](f.severity.toUpperCase().padEnd(8));
  const lines = [`  ${tag}  ${f.title}`];
  const meta = [where(f), f.evidence, f.source !== "sikrets" ? f.source : ""].filter(Boolean).join("  ");
  if (meta) lines.push(`            ${dim(meta)}`);
  if (f.detail) lines.push(`            ${f.detail}`);
  lines.push(`            ${dim("Fix:")} ${f.fix.summary}${f.fix.command && !f.fix.auto ? `\n            ${dim(f.fix.command)}` : ""}`);
  return lines.join("\n");
}

/**
 * Two lists, like an accessibility audit: what checks proved, and what a person should confirm.
 * Then the one command that fixes what can be fixed.
 */
export function render(report: Report, savedTo: string) {
  const found = report.findings.filter((f) => f.certainty === "found");
  const review = report.findings.filter((f) => f.certainty === "review");
  const auto = report.findings.filter((f) => f.fix.auto);
  const out: string[] = [bold(`sikrets audit · ${report.project}`) + dim(report.agent ? `  ·  reviewed by ${report.agent}` : "")];

  out.push("", `${bold("Found")}  ${found.length ? counts(found) : "nothing"}`);
  out.push(...found.map(item));
  out.push("", `${bold("Check by hand")}  ${review.length ? counts(review) : "nothing"}`);
  out.push(...review.map(item));

  if (report.skipped.length) {
    out.push("", bold("Not checked"));
    out.push(...report.skipped.map((s) => `  ${s.check}: ${dim(s.reason)}`));
  }

  out.push("", bold("Fix"));
  if (auto.length) out.push(`  ${auto.length} of ${report.findings.length} can be fixed automatically; your agent can take the rest.`);
  else if (report.findings.length) out.push("  None can be fixed automatically; your agent can take them.");
  out.push(report.findings.length ? `  $ sikrets audit --fix` : "  Nothing to fix.");
  out.push("", dim(`Report saved to ${savedTo}`));
  return out.join("\n");
}
