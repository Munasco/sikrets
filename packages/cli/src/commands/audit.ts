import path from "node:path";
import { handToAgent, pickAgent, syncLinear } from "../audit/agent.ts";
import { loadReport, runAudit, saveReport } from "../audit/index.ts";
import { render } from "../audit/render.ts";
import type { AutoFix, Finding } from "../audit/types.ts";
import { confirm, log } from "../ui.ts";

/** Settings in accounts and on this machine: an agent editing the repo can't fix them. */
const OUTSIDE_CODE = new Set(["machine", "account", "github", "checklist"]);

/** Exit code for `--ci` when a high or critical issue is found. */
const CI_FAIL = 3;

export async function run(args: string[], opts: Record<string, unknown>) {
  const root = path.resolve(args[0] ?? process.cwd());
  const agent = opts.quick ? null : pickAgent(opts.agent as string | undefined);
  if (opts.fix) return fix(root, agent, opts);

  const noAgentReason = opts.quick ? "--quick skips the agent review" : opts.agent === "none" ? "--agent none" : undefined;
  const report = await runAudit(root, { agent, noAgentReason, progress: (m) => log(opts, m) });
  const savedTo = await saveReport(report);

  let linear;
  if (opts.linear) {
    const via = agent ?? pickAgent("claude");
    log(opts, `Filing ${report.findings.length} issue(s) in Linear through ${via}…`);
    linear = await syncLinear(via!, report, { server: opts["linear-server"] as string | undefined }).catch((error) => ({ created: [], updated: [], error: error instanceof Error ? error.message : String(error) }));
  }

  if (opts.json) console.log(JSON.stringify({ ...report, linear }, (k, v) => (k === "autofix" ? undefined : v)));
  else {
    console.log(render(report, savedTo));
    if (linear) {
      console.log(linear.error ? `\nLinear: ${linear.error}` : `\nLinear: ${linear.created.length} created, ${linear.updated.length} updated in the Security project`);
    }
  }
  if (opts.ci && report.findings.some((f) => f.certainty === "found" && (f.severity === "critical" || f.severity === "high"))) process.exitCode = CI_FAIL;
}

/**
 * Re-runs the checks (fast, no agent) so fixes act on the code as it is now, applies every safe
 * fix after one confirmation, then opens the agent on what's left.
 */
async function fix(root: string, agent: ReturnType<typeof pickAgent>, opts: Record<string, unknown>) {
  log(opts, "Re-checking before fixing…");
  const fresh = await runAudit(root, { agent: null });
  // Agent findings come from the last full audit; checks can't reproduce them.
  const previous = (await loadReport(root))?.findings.filter((f) => f.rule === "agent/review") ?? [];
  const findings = [...fresh.findings, ...previous.filter((p) => !fresh.findings.some((f) => f.id === p.id))];

  const fixes = new Map<string, AutoFix>();
  for (const f of findings) if (f.autofix) fixes.set(f.autofix.key, f.autofix);
  const manual = findings.filter((f) => !f.autofix && OUTSIDE_CODE.has(f.rule.split("/")[0]!) && f.certainty === "found");
  const rest = findings.filter((f) => !f.autofix && !OUTSIDE_CODE.has(f.rule.split("/")[0]!));

  if (fixes.size) {
    console.error(`Safe fixes (${fixes.size}):\n${[...fixes.values()].map((x) => `  • ${x.label}`).join("\n")}`);
    if (opts["dry-run"]) return console.error("\nDry run: nothing changed.");
    if (opts.yes || (process.stdin.isTTY && (await confirm("\nApply them?")))) {
      for (const x of fixes.values()) {
        try {
          await x.run();
          console.error(`  ✓ ${x.label}`);
        } catch (error) {
          console.error(`  ✗ ${x.label}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  } else console.error("No safe fixes to apply.");

  if (manual.length) {
    console.error(`\nOnly you can fix these (accounts and this machine):\n${manual.map((f) => `  • ${f.title}\n    ${f.fix.summary}${f.fix.command ? ` ${f.fix.command}` : ""}`).join("\n")}`);
  }
  if (!rest.length) return;
  if (opts["dry-run"]) return console.error(`\nThen ${agent ?? "your agent"} would get ${rest.length} issue(s) to fix.`);
  if (!agent || !process.stdin.isTTY) {
    return console.error(`\n${rest.length} issue(s) need code changes:\n${rest.map((f: Finding) => `  • ${f.title}${f.file ? ` (${f.file})` : ""}`).join("\n")}${agent || opts.quick || opts.agent === "none" ? "" : "\nInstall claude, codex or opencode to have an agent fix them."}`);
  }
  if (opts.yes || (await confirm(`\nOpen ${agent} to fix the other ${rest.length}?`))) await handToAgent(agent, root, rest);
}
