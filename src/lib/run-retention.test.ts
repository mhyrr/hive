import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { parsePruneArgs } from "../commands/memory";
import { runDatesWithUsage } from "./nightly-cost";
import { addDays, decideTasteGate, emptyManifest, projectCatchUpDays, writeManifest } from "./nightly-resume";
import { getHivePaths, type HivePaths } from "./paths";
import { formatPruneReport, pruneRuns, pruneTotals } from "./run-retention";
import type { TasteConsolidateResult } from "./taste-consolidate";

const TODAY = "2026-12-14";
const EDGE = addDays(TODAY, -14); // oldest date inside the window
const OLD = addDays(TODAY, -15); // newest date outside it
const OLDER = "2026-04-27";

const PRUNED = [
  "candidates.B.hive.json",
  "candidates.C.json",
  "candidates.TB.hive.json",
  "candidates.consumed.hive.md",
  "candidates.hive.json",
  "condition.json",
  "taste-flags.hive.json",
];
const KEPT = [
  "briefing.md",
  "decisions.json",
  "gaps.md",
  "rejections.log",
  "resume.json",
  "taste-decisions.json",
  "usage.json",
  "verifier-output.json",
];
const ALL = [...PRUNED, ...KEPT].sort();

const DECISIONS_FIXTURE = {
  written: 1,
  decisions: [{ dedupe_key: "kept-key" }],
  handoffsToFacts: [
    { rule_statement: "a rule", evidence: [{ quote: "quoted text", confidence: 0.9 }] },
    { rule_statement: "another", evidence: [] },
  ],
};

let home: string;
let paths: HivePaths;

async function seed(date: string): Promise<void> {
  const dir = join(paths.memoryRunsDir, date);
  await mkdir(dir, { recursive: true });
  for (const name of ALL) await writeFile(join(dir, name), "{}");
  await writeFile(join(dir, "taste-decisions.json"), JSON.stringify(DECISIONS_FIXTURE, null, 2));
  await writeManifest(paths, {
    ...emptyManifest(date),
    F: `${date}T02:00:00Z`,
    taste: {
      hive: { at: `${date}T02:00:00Z`, tc: { handoffsToFacts: ["quoted text"] } as unknown as TasteConsolidateResult },
      comb: { at: `${date}T02:00:00Z`, tc: null },
    },
    tasteComplete: `${date}T02:10:00Z`,
  });
}

const list = async (date: string): Promise<string[]> => (await readdir(join(paths.memoryRunsDir, date))).sort();
const resume = async (date: string) =>
  JSON.parse(await readFile(join(paths.memoryRunsDir, date, "resume.json"), "utf-8"));
const decisions = async (date: string) =>
  JSON.parse(await readFile(join(paths.memoryRunsDir, date, "taste-decisions.json"), "utf-8"));
const prune = (extra: { days?: number; dryRun?: boolean; date?: string } = {}) =>
  pruneRuns(paths, { date: TODAY, today: TODAY, ...extra });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "hive-retention-"));
  paths = getHivePaths(home);
  for (const date of [OLDER, OLD, EDGE, TODAY]) await seed(date);
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("pruneRuns", () => {
  test("old folders lose exactly the transcript files", async () => {
    const report = await prune();
    expect(report.errors).toEqual([]);
    expect(report.folders.map((f) => f.date)).toEqual([OLDER, OLD]);
    for (const date of [OLDER, OLD]) expect(await list(date)).toEqual([...KEPT].sort());
    expect(pruneTotals(report).files).toBe(PRUNED.length * 2);
  });

  test("tonight and folders inside the window are untouched", async () => {
    const before = [await resume(EDGE), await resume(TODAY)];
    await prune();
    expect(await list(EDGE)).toEqual(ALL);
    expect(await list(TODAY)).toEqual(ALL);
    expect([await resume(EDGE), await resume(TODAY)]).toEqual(before);
  });

  test("resume.json keeps everything but taste[*].tc", async () => {
    const before = await resume(OLD);
    await prune();
    const after = await resume(OLD);
    expect(after.date).toBe(OLD);
    expect(after.tasteComplete).toBe(before.tasteComplete);
    expect(after.F).toBe(before.F);
    expect(after.taste.hive).toEqual({ at: before.taste.hive.at, tc: null });
    expect(after.taste.comb).toEqual(before.taste.comb);
    expect(JSON.stringify(after)).not.toContain("quoted text");
  });

  test("taste-decisions.json loses the handoff quotes and keeps its counts", async () => {
    const report = await prune();
    expect(await decisions(OLD)).toEqual({
      ...DECISIONS_FIXTURE,
      handoffsToFacts: [
        { rule_statement: "a rule", evidence: [] },
        { rule_statement: "another", evidence: [] },
      ],
    });
    expect(pruneTotals(report).decisionsFiles).toBe(2);
    expect(await decisions(EDGE)).toEqual(DECISIONS_FIXTURE);
    expect(await decisions(TODAY)).toEqual(DECISIONS_FIXTURE);
  });

  test("the taste gate answers the same before and after", async () => {
    // Only pruned folders hold a finished taste run, so the gate must read them.
    await rm(join(paths.memoryRunsDir, EDGE), { recursive: true });
    await rm(join(paths.memoryRunsDir, TODAY), { recursive: true });
    const answer = () => {
      const gate = decideTasteGate(paths, TODAY, 30);
      return [gate, projectCatchUpDays(paths, TODAY, "hive", gate)];
    };
    const before = answer();
    expect(before[0]).toMatchObject({ lastRun: OLD });
    await prune();
    expect(answer()).toEqual(before);
  });

  test("cost history still lists pruned dates", async () => {
    const before = runDatesWithUsage(paths, TODAY, 30);
    await prune();
    expect(runDatesWithUsage(paths, TODAY, 30)).toEqual(before);
    expect(before).toContain(OLDER);
  });

  test("a dry run changes nothing and reports the same totals as a live run", async () => {
    const before = await resume(OLD);
    const dry = await prune({ dryRun: true });
    expect(await list(OLD)).toEqual(ALL);
    expect(await resume(OLD)).toEqual(before);
    expect(await decisions(OLD)).toEqual(DECISIONS_FIXTURE);
    expect(formatPruneReport(dry)).toContain("Dry run: nothing was changed.");
    expect(pruneTotals(await prune())).toEqual(pruneTotals(dry));
  });

  test("a second run finds nothing", async () => {
    await prune();
    expect((await prune()).folders).toEqual([]);
  });

  test("an older run date protects everything near it and after it", async () => {
    await prune({ date: OLD });
    for (const date of [OLD, EDGE, TODAY]) expect(await list(date)).toEqual(ALL);
    expect(await list(OLDER)).toEqual([...KEPT].sort());
  });

  test("a future run date does not narrow the window", async () => {
    await prune({ date: addDays(TODAY, 60) });
    expect(await list(EDGE)).toEqual(ALL);
    expect(await list(TODAY)).toEqual(ALL);
  });

  test("refuses a window under 14 days", async () => {
    for (const days of [0, 7, 13, 14.5, Number.NaN]) {
      await expect(prune({ days })).rejects.toThrow("at least 14");
    }
    expect(await list(OLDER)).toEqual(ALL);
  });

  test("leaves alone what is not a dated folder under runs/, symlinks included", async () => {
    const outside = join(home, "outside");
    const files = [join(outside, "condition.json"), join(paths.memoryRunsDir, "notes", "condition.json")];
    for (const file of files) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "{}");
    }
    await symlink(outside, join(paths.memoryRunsDir, "2026-01-01"));
    await symlink(files[0]!, join(paths.memoryRunsDir, OLDER, "candidates.link.json"));
    await prune();
    for (const file of files) expect(existsSync(file)).toBe(true);
    expect(await list(OLDER)).toEqual([...KEPT].sort());
  });

  test("reports an unreadable resume.json without quoting it, and carries on", async () => {
    await writeFile(join(paths.memoryRunsDir, OLDER, "resume.json"), "client secret, not json");
    const report = await prune();
    expect(report.errors).toEqual([`${OLDER}/resume.json: not valid JSON; left as is`]);
    expect(await list(OLD)).toEqual([...KEPT].sort());
  });
});

describe("parsePruneArgs", () => {
  test("defaults to 14 days and a live run", () => {
    expect(parsePruneArgs([])).toEqual({ days: 14, dryRun: false });
    expect(parsePruneArgs(["--days", "30", "--dry-run"])).toEqual({ days: 30, dryRun: true });
  });

  test("refuses short windows and anything it does not know", () => {
    for (const bad of [["--days", "7"], ["--days", "13"], ["--days"], ["--dryrun"], ["--days=30"]]) {
      expect(() => parsePruneArgs(bad)).toThrow();
    }
  });
});
