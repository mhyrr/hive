// Retention for nightly run folders (TK-172). runs/{DATE}/ keeps verbatim
// transcript excerpts, which can carry client data. Once a folder is older than
// the window, the files that quote transcripts are deleted and the TC results
// inside resume.json are nulled. Everything else, and the folder, stays.
//
// Only direct children of memoryRunsDir are touched. Symlinked run folders are
// skipped, and a symlinked file is unlinked without following it.

import { existsSync } from "node:fs";
import { lstat, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { daysBetween } from "./nightly-resume";
import type { HivePaths } from "./paths";

/** Also the floor: the window may be widened, never narrowed. It is twice the
 * 7-day taste catch-up, which reads earlier condition.json files. */
export const RETENTION_DAYS = 14;

/** condition.json, candidates.* (including candidates.consumed.*.md) and
 * taste-flags.*: the files whose schemas quote transcripts. */
const PRUNED_FILE = /^(condition\.json|candidates\..+|taste-flags\..+)$/;
const RUN_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RESUME = "resume.json";

export interface PrunedFolder {
  date: string;
  /** Files deleted (or, on a dry run, due for deletion). */
  files: Array<{ name: string; bytes: number }>;
  /** Bytes removed from resume.json by nulling taste[*].tc; null when it had none. */
  resumeBytes: number | null;
}

export interface PruneReport {
  dryRun: boolean;
  days: number;
  /** The date the window is measured back from. */
  asOf: string;
  /** Folders with something to remove, oldest first. */
  folders: PrunedFolder[];
  errors: string[];
}

export interface PruneOptions {
  /** The run date the window is measured from, YYYY-MM-DD. */
  date: string;
  /** Today. A run date later than this is clamped, so a future `--date`
   * cannot pull recent folders out of the window. */
  today: string;
  days?: number;
  dryRun?: boolean;
}

export async function pruneRuns(paths: HivePaths, options: PruneOptions): Promise<PruneReport> {
  const days = options.days ?? RETENTION_DAYS;
  if (!Number.isInteger(days) || days < RETENTION_DAYS) {
    throw new Error(`Retention window must be a whole number of days, at least ${RETENTION_DAYS} (got ${days})`);
  }
  for (const d of [options.date, options.today]) {
    if (!RUN_DATE.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) {
      throw new Error(`Invalid date: ${d}`);
    }
  }
  const asOf = options.date < options.today ? options.date : options.today;
  const dryRun = options.dryRun ?? false;
  const report: PruneReport = { dryRun, days, asOf, folders: [], errors: [] };
  if (!existsSync(paths.memoryRunsDir)) return report;

  const dates = (await readdir(paths.memoryRunsDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && RUN_DATE.test(e.name) && daysBetween(e.name, asOf) > days)
    .map((e) => e.name)
    .sort();

  for (const date of dates) {
    const dir = join(paths.memoryRunsDir, date);
    const folder: PrunedFolder = { date, files: [], resumeBytes: null };
    // One bad file must not leave every later folder unpruned.
    const attempt = async (name: string, work: () => Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (err) {
        report.errors.push(`${date}/${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    await attempt("", async () => {
      const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isDirectory()) continue;
        const file = join(dir, entry.name);
        if (PRUNED_FILE.test(entry.name)) {
          await attempt(entry.name, async () => {
            const { size } = await lstat(file);
            if (!dryRun) await unlink(file);
            folder.files.push({ name: entry.name, bytes: size });
          });
        } else if (entry.name === RESUME && entry.isFile()) {
          await attempt(entry.name, async () => {
            folder.resumeBytes = await scrubResume(file, dryRun);
          });
        }
      }
    });
    if (folder.files.length > 0 || folder.resumeBytes !== null) report.folders.push(folder);
  }
  return report;
}

/** Null every taste[*].tc, which holds whole taste candidates, quotes included.
 * The rest of the manifest stays: the cadence gate reads it. Returns the bytes
 * removed, or null when there was nothing to null. */
async function scrubResume(file: string, dryRun: boolean): Promise<number | null> {
  const raw = await readFile(file, "utf-8");
  let manifest: { taste?: Record<string, { tc?: unknown } | null> };
  try {
    manifest = JSON.parse(raw);
  } catch {
    // A JSON parse error quotes the input, so it is not passed on.
    throw new Error("not valid JSON; left as is");
  }
  const held = Object.values(manifest?.taste ?? {}).filter((t) => t != null && t.tc != null);
  if (held.length === 0) return null;
  for (const t of held) t!.tc = null;
  const next = JSON.stringify(manifest, null, 2);
  if (!dryRun) {
    // Rename into place: a half-written manifest would read as "no taste run".
    await writeFile(`${file}.tmp`, next);
    await rename(`${file}.tmp`, file);
  }
  return Buffer.byteLength(raw) - Buffer.byteLength(next);
}

/** `candidates.B.hive.json` → `candidates.B.*.json`, so counts carry no project names. */
function fileType(name: string): string {
  if (name === "condition.json" || name === "candidates.C.json") return name;
  const family = name.match(/^(candidates\.(?:B|TB|consumed)|candidates|taste-flags)\./)?.[1];
  const ext = name.slice(name.lastIndexOf("."));
  return `${family}.*${ext}`;
}

export interface PruneTotals {
  folders: number;
  files: number;
  bytes: number;
  byType: Record<string, { files: number; bytes: number }>;
  resumeFiles: number;
  resumeBytes: number;
}

export function pruneTotals(report: PruneReport): PruneTotals {
  const totals: PruneTotals = {
    folders: report.folders.length,
    files: 0,
    bytes: 0,
    byType: {},
    resumeFiles: 0,
    resumeBytes: 0,
  };
  for (const folder of report.folders) {
    for (const { name, bytes } of folder.files) {
      const row = (totals.byType[fileType(name)] ??= { files: 0, bytes: 0 });
      row.files++;
      row.bytes += bytes;
      totals.files++;
      totals.bytes += bytes;
    }
    if (folder.resumeBytes !== null) {
      totals.resumeFiles++;
      totals.resumeBytes += folder.resumeBytes;
    }
  }
  return totals;
}

/** File names and counts only; never file contents. */
export function formatPruneReport(report: PruneReport): string {
  const t = pruneTotals(report);
  const verb = report.dryRun ? "Would delete" : "Deleted";
  const lines: string[] = [];
  for (const folder of report.folders) {
    const names = folder.files.map((f) => f.name);
    if (folder.resumeBytes !== null) names.push(`${RESUME} (null taste[*].tc)`);
    lines.push(`${folder.date}: ${names.join(", ")}`);
  }
  if (lines.length > 0) lines.push("");
  lines.push(`Window: folders dated more than ${report.days} days before ${report.asOf}`);
  lines.push(`Folders affected: ${t.folders}`);
  for (const [type, row] of Object.entries(t.byType).sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`  ${type}: ${row.files} file(s), ${row.bytes} bytes`);
  }
  lines.push(`${verb}: ${t.files} file(s), ${t.bytes} bytes`);
  lines.push(
    `resume.json ${report.dryRun ? "to rewrite" : "rewritten"}: ${t.resumeFiles} file(s), ${t.resumeBytes} bytes removed`,
  );
  if (report.errors.length > 0) {
    lines.push(`Errors (${report.errors.length}):`);
    for (const e of report.errors) lines.push(`  ! ${e}`);
  }
  if (report.dryRun) lines.push("Dry run: nothing was changed.");
  return lines.join("\n");
}
