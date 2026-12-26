import { shortHash, type AuditContext } from "../context.ts";
import type { Finding } from "../types.ts";

// Attacker-controlled fields: anyone who opens a PR or issue chooses their text.
const UNTRUSTED = /\$\{\{\s*(github\.event\.(issue\.(title|body)|pull_request\.(title|body|head\.ref|head\.label)|comment\.body|review\.body|review_comment\.body|discussion\.(title|body)|head_commit\.(message|author\.(name|email))|commits\[?.*?\]?\.message|pages\[?.*?\]?\.page_name)|github\.head_ref)\s*\}\}/;
const FIRST_PARTY = /^(actions|github)\//;

/** GitHub Actions: script injection, pull_request_target misuse, unpinned actions, token permissions. */
export async function workflows(ctx: AuditContext): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of ctx.files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f))) {
    const text = (await ctx.read(file)) ?? "";
    const lines = text.split("\n");

    // Lines inside a run: or script: block, tracked by indentation.
    let blockIndent = -1;
    const unpinned: string[] = [];
    lines.forEach((l, i) => {
      const indent = l.search(/\S/);
      if (blockIndent >= 0 && indent >= 0 && indent <= blockIndent) blockIndent = -1;
      const opens = l.match(/^(\s*)(?:-\s+)?(run|script):\s*(.*)$/);
      const inBlock = blockIndent >= 0 || Boolean(opens);
      if (opens) blockIndent = opens[1]!.length;
      const hit = l.match(UNTRUSTED);
      if (hit && inBlock) {
        findings.push({
          id: `gha-injection-${shortHash(file, i)}`,
          rule: "github-actions/script-injection",
          title: `${hit[1]} is pasted into a shell command (${file})`,
          severity: "high",
          certainty: "found",
          file,
          line: i + 1,
          detail: "Anyone who opens a PR or issue picks that text, so they can run commands in your workflow with its token and secrets.",
          fix: { summary: `Pass it through an environment variable (env: TITLE: \${{ ${hit[1]} }}) and use "$TITLE" in the script.`, auto: false },
          source: "sikrets",
        });
      }
      const uses = l.match(/^\s*(?:-\s+)?uses:\s*["']?([^@\s"'#]+)@([^\s"'#]+)/);
      if (uses && !uses[1]!.startsWith("./") && !uses[1]!.startsWith("docker://") && !FIRST_PARTY.test(uses[1]!) && !/^[0-9a-f]{40}$/.test(uses[2]!)) {
        unpinned.push(`${uses[1]}@${uses[2]}`);
      }
    });

    if (/\bpull_request_target\b/.test(text) && /github\.event\.pull_request\.head\.(sha|ref)|github\.head_ref/.test(text)) {
      findings.push({
        id: `gha-prt-${shortHash(file)}`,
        rule: "github-actions/pull-request-target",
        title: `${file} runs pull request code with repository secrets`,
        severity: "high",
        certainty: "found",
        file,
        detail: "pull_request_target has write access and secrets; checking out the PR's head runs a stranger's code with them.",
        fix: { summary: "Use pull_request for anything that builds or tests PR code; keep pull_request_target for labelling and comments only.", auto: false },
        source: "sikrets",
      });
    }
    if (unpinned.length) {
      findings.push({
        id: `gha-unpinned-${shortHash(file)}`,
        rule: "github-actions/unpinned",
        title: `${unpinned.length} third-party action${unpinned.length > 1 ? "s" : ""} not pinned to a commit (${file})`,
        severity: "medium",
        certainty: "found",
        file,
        detail: "A tag can be moved to new code at any time; that is how the 2025 tj-actions/changed-files compromise exposed CI secrets.",
        evidence: unpinned.join(", "),
        fix: { summary: "Pin each to its full commit SHA, with the tag as a comment (uses: owner/action@<sha> # v4).", auto: false },
        source: "sikrets",
      });
    }
    if (!/^permissions:/m.test(text)) {
      findings.push({
        id: `gha-permissions-${shortHash(file)}`,
        rule: "github-actions/permissions",
        title: `${file} doesn't limit its token`,
        severity: "low",
        certainty: "found",
        file,
        detail: "Without a permissions block the GITHUB_TOKEN gets the repository default, which is write access on older repos and orgs.",
        fix: { summary: "Add `permissions: contents: read` at the top, and grant more per job only where needed.", auto: false },
        source: "sikrets",
      });
    }
  }
  return findings;
}
