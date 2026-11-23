// The nightly's closing summary: which passes succeeded, whether canon moved,
// and why the run stopped (TK-163). Before this, any error printed "FAILED"
// and nothing else, so a night that applied canon read the same as a night
// that did nothing.

import type { NightlyResult, PassReport } from "./orchestrator";

const SINGLE = ["A", "C", "V", "F", "P", "dashboard"] as const;
const PER_PROJECT = ["B", "TA", "TB", "TC", "W"] as const;

function tally(reports: PassReport[]): { ok: number; failed: string[]; ran: number } {
  const ran = reports.filter((r) => r.status !== "skipped");
  return {
    ok: ran.filter((r) => r.status === "complete").length,
    failed: ran.filter((r) => r.status === "failed").map((r) => r.pass),
    ran: ran.length,
  };
}

export function formatNightlySummary(result: NightlyResult): string[] {
  const succeeded: string[] = [];
  const failed: string[] = [];

  for (const name of SINGLE) {
    const r = result.passes[name];
    if (r.status === "complete") succeeded.push(name);
    else if (r.status === "failed") failed.push(name);
  }
  for (const name of PER_PROJECT) {
    const t = tally(result.passes[name]);
    if (t.ok > 0) succeeded.push(t.ok === t.ran ? `${name} (${t.ok})` : `${name} (${t.ok} of ${t.ran})`);
    failed.push(...t.failed);
  }

  const lines = [
    `Succeeded: ${succeeded.length > 0 ? succeeded.join(", ") : "none"}`,
    `Failed: ${failed.length > 0 ? failed.join(", ") : "none"}`,
  ];

  const f = result.passes.F;
  if (result.dryRun) lines.push("Canon: not applied (dry-run)");
  else if (f.status === "complete") lines.push(`Canon: applied (${f.detail ?? "F complete"})`);
  else if (f.status === "skipped" && f.detail?.startsWith("resumed")) lines.push(`Canon: ${f.detail}`);
  else lines.push(`Canon: not applied (${f.status === "failed" ? "F failed" : f.detail ?? "F skipped"})`);

  if (result.stopped) {
    const h = result.stopped.headline;
    lines.push(`${h.charAt(0).toUpperCase()}${h.slice(1)} — ${result.stopped.detail}`);
  }
  return lines;
}
