import path from "node:path";
import { sh, shortHash, type AuditContext } from "../context.ts";
import type { AutoFix, Finding, Severity } from "../types.ts";

interface Advisory {
  pkg: string;
  severity: Severity;
  title: string;
  url?: string;
}

const LEVEL: Record<string, Severity | undefined> = { critical: "critical", high: "high" };

const MANAGERS = [
  { lock: /(^|\/)bun\.lockb?$/, name: "bun", audit: ["bun", "audit", "--json"], fix: ["bun", "audit", "fix"] },
  { lock: /(^|\/)pnpm-lock\.yaml$/, name: "pnpm", audit: ["pnpm", "audit", "--json"], fix: ["pnpm", "audit", "--fix"] },
  { lock: /(^|\/)package-lock\.json$/, name: "npm", audit: ["npm", "audit", "--json"], fix: ["npm", "audit", "fix"] },
] as const;

/** Known-vulnerable dependencies, critical and high only, from each lockfile's own package manager. */
export async function dependencies(ctx: AuditContext): Promise<Finding[]> {
  const lockfiles = ctx.files.flatMap((f) => {
    const m = MANAGERS.find((x) => x.lock.test(f));
    return m ? [{ m, dir: path.dirname(f), file: f }] : [];
  });
  if (!lockfiles.length) return [];
  if (ctx.files.some((f) => /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|Cargo\.lock|go\.sum|Gemfile\.lock)$/.test(f))) {
    ctx.skip("dependencies (non-JavaScript)", "only npm, pnpm and bun lockfiles are audited so far");
  }

  const results = await Promise.all(
    lockfiles.slice(0, 10).map(async ({ m, dir, file }) => {
      const cwd = path.join(ctx.root, dir);
      if (!Bun.which(m.audit[0])) {
        ctx.skip(`dependencies (${dir})`, `${m.name} isn't installed`);
        return [];
      }
      const r = await sh([...m.audit], { cwd });
      const advisories = parse(m.name, r.stdout);
      if (!advisories) {
        ctx.skip(`dependencies (${dir})`, `${m.name} audit failed: ${r.stderr.trim().split("\n").at(-1) || "no output"}`);
        return [];
      }
      const autofix: AutoFix = {
        key: `deps:${dir}`,
        label: `${m.fix.join(" ")}${dir === "." ? "" : ` in ${dir}`}`,
        run: async () => {
          const out = await sh([...m.fix], { cwd, timeoutMs: 5 * 60_000 });
          if (out.code !== 0) throw new Error(out.stderr.trim().split("\n").at(-1));
        },
      };
      // One finding per package: five advisories against one package are one thing to upgrade.
      const byPkg = new Map<string, Advisory[]>();
      for (const a of advisories) byPkg.set(a.pkg, [...(byPkg.get(a.pkg) ?? []), a]);
      return [...byPkg].map(([pkg, list]): Finding => {
        const worst = list.some((a) => a.severity === "critical") ? "critical" : "high";
        return {
          id: `dep-${shortHash(dir, pkg)}`,
          rule: "dependencies/vulnerable",
          title: `${pkg} has ${list.length} known ${worst} vulnerabilit${list.length > 1 ? "ies" : "y"}${dir === "." ? "" : ` (${dir})`}`,
          severity: worst,
          certainty: "found",
          file,
          detail: list.length > 1 ? `${list[0]!.title}, and ${list.length - 1} more.` : list[0]!.title,
          evidence: list[0]!.url,
          fix: { summary: "Upgrade to a patched version.", command: autofix.label, auto: true },
          autofix,
          source: m.name,
        };
      });
    }),
  );
  return results.flat();
}

function parse(manager: string, stdout: string): Advisory[] | undefined {
  let json: any;
  try {
    json = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const out: Advisory[] = [];
  if (manager === "bun") {
    for (const [pkg, list] of Object.entries(json as Record<string, any[]>)) {
      for (const a of list ?? []) if (LEVEL[a.severity]) out.push({ pkg, severity: LEVEL[a.severity]!, title: a.title, url: a.url });
    }
  } else if (manager === "pnpm" || json.advisories) {
    for (const a of Object.values(json.advisories ?? {}) as any[]) if (LEVEL[a.severity]) out.push({ pkg: a.module_name, severity: LEVEL[a.severity]!, title: a.title, url: a.url });
  } else {
    for (const [pkg, v] of Object.entries(json.vulnerabilities ?? {}) as [string, any][]) {
      if (!LEVEL[v.severity]) continue;
      const via = (v.via ?? []).find((x: unknown) => typeof x === "object") as { title?: string; url?: string } | undefined;
      out.push({ pkg, severity: LEVEL[v.severity]!, title: via?.title ?? `vulnerable through ${(v.via ?? []).join(", ")}`, url: via?.url });
    }
  }
  return out;
}
