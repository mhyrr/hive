import { UsageError } from "../lib/errors";
import { ensureHiveScaffold } from "../lib/paths";
import { resolveProjectFromCwd } from "../lib/project";
import {
  appendProjectMemory,
  appendToLog,
  readProjectMemorySnapshot,
  readProjectMemorySection,
  searchMemory,
  formatSearchResults,
  rebuildIndex,
  restoreArchivedEntry,
  archiveSupersededLines,
  type MemorySection,
} from "../lib/memory";
import { loadShadowNights, summarizeShadowNights } from "../lib/verify-shadow";
import { promoteReflections } from "../lib/reflections";
import { buildConditionReport, writeConditionReport } from "../lib/condition";
import {
  runProjectExtractor,
  runReflectionExtractor,
} from "../lib/extract";
import { runVerifier } from "../lib/verify";
import { formatInputTokens, formatRunCostLine, formatUsd, loadUsageSummary } from "../lib/pricing";
import { applyDecisions } from "../lib/apply";
import { runNightly, type PassReport } from "../lib/orchestrator";
import { formatNightlySummary } from "../lib/nightly-summary";
import { nightlyCostReport, runDatesWithUsage } from "../lib/nightly-cost";
import { formatPruneReport, pruneRuns, RETENTION_DAYS } from "../lib/run-retention";
import { toDateLabel } from "../lib/time";

function parseFlagsAndArgs(args: string[]): { flags: Record<string, string>; positional: string[] } {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--project" || arg === "-p") {
      flags.project = args[++i] ?? "";
    } else if (arg === "--tag" || arg === "-t") {
      flags.tag = args[++i] ?? "";
    } else if (arg === "--section" || arg === "-s") {
      flags.section = args[++i] ?? "";
    } else if (arg === "--no-superseded") {
      flags.noSuperseded = "true";
    } else if (arg === "--include-superseded") {
      flags.includeSuperseded = "true";
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

const PRUNE_USAGE = "hive memory prune-runs [--days N] [--dry-run]";

/** Strict, because this command deletes: a mistyped `--dry-run` must not fall
 * through to a live prune. */
export function parsePruneArgs(rest: string[]): { days: number; dryRun: boolean } {
  let days = RETENTION_DAYS;
  let dryRun = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--days") {
      days = Number(rest[++i]);
      if (!Number.isInteger(days) || days < RETENTION_DAYS) {
        throw new UsageError(`--days needs a whole number, ${RETENTION_DAYS} or more\n\n${PRUNE_USAGE}`);
      }
    } else {
      throw new UsageError(`Unknown argument: ${arg}\n\n${PRUNE_USAGE}`);
    }
  }
  return { days, dryRun };
}

const SEARCH_USAGE =
  "hive memory search <query> [--top-k N] [--logs] [--include-superseded] [--tag t] [--section s]";

/**
 * The search-only flags. Parsed here, not in parseFlagsAndArgs, because
 * `condition` reads its own `--top-k` from the positional list.
 */
export function parseSearchArgs(rest: string[]): { query: string; topK?: number; includeLogs: boolean } {
  const words: string[] = [];
  let topK: number | undefined;
  let includeLogs = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--top-k") {
      const n = Number(rest[++i]);
      if (!Number.isInteger(n) || n < 1) {
        throw new UsageError(`--top-k needs a positive whole number\n\n${SEARCH_USAGE}`);
      }
      topK = n;
    } else if (arg === "--logs") {
      includeLogs = true;
    } else {
      words.push(arg);
    }
  }
  const query = words.join(" ").trim();
  if (!query) throw new UsageError(`No search query provided.\n\n${SEARCH_USAGE}`);
  return { query, ...(topK !== undefined ? { topK } : {}), includeLogs };
}

export async function memoryCommand(args: string[]): Promise<void> {
  const usage = `Usage:
  hive memory                              View all project memory
  hive memory view [facts|conventions|decisions|questions]
  hive memory fact <text> [--tag <tag>]    Add a durable fact
  hive memory convention <text>            Add a convention
  hive memory decision <text>              Add a decision
  hive memory question <text>              Add an open question
  hive memory search <query> [--top-k N] [--logs] [--include-superseded] [--tag t] [--section s]
                                           Search compiled knowledge. Returns the top 10
                                           matches by default; --top-k N raises the cap.
                                           --logs also searches the last 14 days of
                                           session logs (off by default).
                                           --include-superseded also returns replaced
                                           entries (off by default).
  hive memory index                        Rebuild the project memory index
  hive memory reflect                      Batch-write learnings from stdin (JSON)
  hive memory promote                      Promote unprocessed reflections to memory
  hive memory condition [--hours N] [--top-k N] [--dry-run]
                                           Pass A: build the nightly signal report
  hive memory extract-project <name> [--date YYYY-MM-DD]
                                           Pass B: Sonnet extracts candidates per project
  hive memory extract-reflections [--date YYYY-MM-DD]
                                           Pass C: Sonnet extracts cross-project reflections
  hive memory verify [--date YYYY-MM-DD]   Pass V: Opus verifies + writes briefing
  hive memory apply [--date YYYY-MM-DD] [--dry-run]
                                           Pass F: applies decisions to canon
  hive memory nightly [--date YYYY-MM-DD] [--dry-run] [--no-taste] [--taste-now] [--force]
                                           Run the full V1 pipeline (A → B → C → V → F)
                                           plus the taste track (TA → TB → TC), which
                                           runs every HIVE_TASTE_EVERY_NIGHTS nights (2);
                                           --no-taste skips it, --taste-now runs it tonight.
                                           A retry of the same date resumes finished
                                           passes; --force re-runs them all
  hive memory cost [--date YYYY-MM-DD] [--days N]
                                           Per-pass input, cache and cost from usage.json
                                           for the last N runs through --date (default 2)
  hive memory shadow-report [--date YYYY-MM-DD] [--days N]
                                           Total the shadow verifier's disagreements over the
                                           last N shadow nights through --date (default 7)
  hive memory prune-runs [--days N] [--dry-run]
                                           Delete transcript copies from run folders older
                                           than N days (default and minimum 14). The live
                                           nightly does this after a run with no errors
  hive memory restore <hash>               Move an archived entry back into knowledge.md
  hive memory archive-superseded [--dry-run]
                                           Move struck-through superseded lines to archive.md
  hive memory --project <name> ...         Specify project`;

  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    console.log(usage);
    return;
  }

  const paths = await ensureHiveScaffold();
  const { flags, positional } = parseFlagsAndArgs(args);

  const subcommand = positional[0];

  // Cross-project subcommands — don't require a project context.
  if (subcommand === "nightly") {
    let requestedDate: string | undefined;
    let dryRun = false;
    let taste = true;
    let tasteNow = false;
    let force = false;
    const rest = positional.slice(1);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--date") requestedDate = rest[++i];
      else if (rest[i] === "--dry-run") dryRun = true;
      else if (rest[i] === "--no-taste") taste = false;
      else if (rest[i] === "--taste-now") tasteNow = true;
      else if (rest[i] === "--force") force = true;
    }
    const displayDate = requestedDate ?? new Date().toISOString().slice(0, 10);

    console.error(
      `=== HIVE memory nightly · ${displayDate}${dryRun ? " · DRY RUN" : ""}${taste ? "" : " · NO TASTE"} ===`,
    );

    const fmt = (p: PassReport): string => {
      const dur = p.durationMs !== undefined ? ` (${(p.durationMs / 1000).toFixed(1)}s)` : "";
      const detail = p.detail ? ` — ${p.detail}` : p.error ? ` — ${p.error}` : "";
      return `[${p.status.toUpperCase().padEnd(8)}] ${p.pass}${dur}${detail}`;
    };

    const result = await runNightly({
      paths,
      ...(requestedDate ? { date: requestedDate } : {}),
      dryRun,
      taste,
      tasteNow,
      force,
      onProgress: (event) => {
        if (event.type === "pass-start") {
          const detail = event.detail ? ` — ${event.detail}` : "";
          console.error(`[STARTING] ${event.pass}${detail}`);
        } else {
          console.error(fmt(event.report));
        }
      },
    });

    // Cost summary
    const usage = await loadUsageSummary(paths, result.date);
    if (usage.records.length > 0) {
      console.log(formatRunCostLine(usage.totals));
    }

    if (result.briefingPath) {
      console.log(`Briefing → ${result.briefingPath}`);
    } else if (dryRun) {
      console.log(`Briefing draft → ${result.artifactsDir}/briefing.md (dry-run, not landed)`);
    }

    // Trivial days have nothing to tally; the stub briefing says so.
    if (!result.trivial) console.log(`\n${formatNightlySummary(result).join("\n")}`);

    if (result.errors.length > 0) {
      console.log(`\nErrors (${result.errors.length}):`);
      for (const e of result.errors) console.log(`  ! ${e}`);
      process.exitCode = 1;
    } else {
      console.log(
        `\nDone. ${(result.totalDurationMs / 1000).toFixed(1)}s total.${dryRun ? " (artifacts in runs/, V0 still owns canon)" : ""}`,
      );
    }
    return;
  }

  if (subcommand === "cost") {
    let through = new Date().toISOString().slice(0, 10);
    let days = 2;
    const rest = positional.slice(1);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--date") through = rest[++i] ?? through;
      else if (rest[i] === "--days") days = Math.max(1, Number(rest[++i]) || 2);
    }
    const dates = runDatesWithUsage(paths, through, days);
    console.log(dates.length > 0 ? await nightlyCostReport(paths, dates) : `No usage.json on or before ${through}.`);
    return;
  }

  if (subcommand === "shadow-report") {
    let through = new Date().toISOString().slice(0, 10);
    let days = 7;
    const rest = positional.slice(1);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--date") through = rest[++i] ?? through;
      else if (rest[i] === "--days") days = Math.max(1, Number(rest[++i]) || 7);
    }
    console.log(summarizeShadowNights(await loadShadowNights(paths, through, days)));
    return;
  }

  if (subcommand === "prune-runs") {
    const today = toDateLabel();
    const report = await pruneRuns(paths, { date: today, today, ...parsePruneArgs(args.slice(1)) });
    console.log(formatPruneReport(report));
    if (report.errors.length > 0) process.exitCode = 1;
    return;
  }

  if (subcommand === "condition") {
    const rest = positional.slice(1);
    let hours = 24;
    let topK: number | undefined;
    let dryRun = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--hours") hours = Number(rest[++i]) || 24;
      else if (a === "--top-k") topK = Number(rest[++i]) || undefined;
      else if (a === "--dry-run") dryRun = true;
    }

    const report = await buildConditionReport(paths, {
      hoursWindow: hours,
      ...(topK ? { topK } : {}),
    });

    if (dryRun) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    if (report.trivial) {
      console.log(`Today was light: ${report.trivialReason}.`);
    }

    const out = await writeConditionReport(paths, report);
    console.log(`Condition report → ${out}`);
    console.log(
      `  ${report.totals.projectCount} projects · ${report.totals.sessionCount} sessions · ` +
        `${report.totals.exchangeCount} exchanges · ${report.totals.commitCount} commits · ` +
        `${report.totals.ticketsMoved} tickets moved`,
    );
    return;
  }

  if (subcommand === "extract-project") {
    const target = positional[1];
    if (!target) {
      throw new UsageError(
        "Project name required.\n\nhive memory extract-project <name> [--date YYYY-MM-DD]",
      );
    }
    let date = new Date().toISOString().slice(0, 10);
    const rest = positional.slice(2);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--date") date = rest[++i] ?? date;
    }

    console.error(`Pass B (Sonnet) — extracting candidates for ${target} (${date})…`);
    const { outputPath, result } = await runProjectExtractor({
      paths,
      projectId: target,
      date,
    });
    const u = result.usage;
    console.log(`Wrote ${result.candidates.length} candidate(s) to ${outputPath}`);
    if (result.rejected > 0) {
      console.log(`  Rejected ${result.rejected} malformed item(s) from model output.`);
    }
    console.log(
      `  Model: ${u.provider}/${u.model} · ` +
        `tokens in/out: ${u.inputTokens ?? "?"}/${u.outputTokens ?? "?"} · ` +
        `${u.durationMs ? `${u.durationMs}ms` : "duration ?"}`,
    );
    return;
  }

  if (subcommand === "extract-reflections") {
    let date = new Date().toISOString().slice(0, 10);
    const rest = positional.slice(1);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--date") date = rest[++i] ?? date;
    }

    console.error(`Pass C (Sonnet) — extracting cross-project reflections (${date})…`);
    const { outputPath, result } = await runReflectionExtractor({ paths, date });
    const u = result.usage;
    console.log(`Wrote ${result.candidates.length} reflection candidate(s) to ${outputPath}`);
    if (result.rejected > 0) {
      console.log(`  Rejected ${result.rejected} malformed item(s) from model output.`);
    }
    console.log(
      `  Model: ${u.provider}/${u.model} · ` +
        `tokens in/out: ${u.inputTokens ?? "?"}/${u.outputTokens ?? "?"} · ` +
        `${u.durationMs ? `${u.durationMs}ms` : "duration ?"}`,
    );
    return;
  }

  if (subcommand === "apply") {
    let date = new Date().toISOString().slice(0, 10);
    let dryRun = false;
    const rest = positional.slice(1);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--date") date = rest[++i] ?? date;
      else if (rest[i] === "--dry-run") dryRun = true;
    }

    console.error(
      `Pass F (Apply) — ${dryRun ? "dry-run" : "applying"} decisions for ${date}…`,
    );
    const result = await applyDecisions({ paths, date, dryRun });
    const forcedNote =
      result.totals.directivesForceAdmitted > 0
        ? ` · ${result.totals.directivesForceAdmitted} directive(s) kept over verifier reject`
        : "";
    console.log(
      `Totals: ${result.totals.accepted} accept · ${result.totals.superseded} supersede · ` +
        `${result.totals.merged} merge · ${result.totals.rejected} reject · ` +
        `${result.totals.gapsBriefed} gap(s) briefed · ` +
        `${result.totals.reflectionsLanded} reflection(s)${forcedNote}`,
    );
    for (const o of result.perProject) {
      const drainNote = o.drainedCandidates > 0 ? ` · drained ${o.drainedCandidates}` : "";
      const inboxNote = o.inboxTruncated ? " · inbox cleared" : "";
      const indexNote = o.rebuiltIndex ? " · index rebuilt" : "";
      console.log(
        `  ${o.projectId}: +${o.accepted} ~${o.superseded} ⊕${o.merged} ✗${o.rejected}${drainNote}${inboxNote}${indexNote}`,
      );
      for (const e of o.errors) console.log(`    ! ${e}`);
    }
    if (result.briefingPath) {
      console.log(`Briefing landed → ${result.briefingPath}`);
    } else if (!dryRun) {
      console.log(`(no briefing.md found — Pass V didn't run for ${date}?)`);
    }
    if (result.reflectionFile) {
      console.log(`Reflections → ${result.reflectionFile}`);
    }
    if (result.errors.length > 0) {
      console.log(`Errors: ${result.errors.length}`);
      for (const e of result.errors) console.log(`  ! ${e}`);
    }
    return;
  }

  if (subcommand === "verify") {
    let date = new Date().toISOString().slice(0, 10);
    const rest = positional.slice(1);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--date") date = rest[++i] ?? date;
    }

    console.error(`Pass V (Opus) — verifying + drafting briefing (${date})…`);
    const result = await runVerifier({ paths, date });
    const shards = result.shardedProjects;
    const u = result.usage;
    const accepts = result.output.decisions.filter((d) => d.action === "accept").length;
    const supersedes = result.output.decisions.filter((d) => d.action === "supersede").length;
    const merges = result.output.decisions.filter((d) => d.action === "merge").length;
    const rejects = result.output.decisions.filter((d) => d.action === "reject").length;

    console.log(`Wrote artifacts:`);
    console.log(`  decisions → ${result.artifacts.decisionsPath}`);
    console.log(`  gaps      → ${result.artifacts.gapsPath}`);
    console.log(`  briefing  → ${result.artifacts.briefingPath}`);
    console.log(
      `Decisions: ${accepts} accept · ${supersedes} supersede · ${merges} merge · ${rejects} reject`,
    );
    console.log(
      `  Calls: ${shards.length + 1} · ` +
        (shards.length > 0 ? `${shards.join(", ")} + brief` : "brief only"),
    );
    console.log(
      `  Model: ${u.provider}/${u.model} · ` +
        `tokens: ${formatInputTokens(u)} / ${u.outputTokens.toLocaleString()} out · ` +
        `${u.durationMs ? `${u.durationMs}ms` : "duration ?"} · cost ${formatUsd(result.cost.totalUsd)}`,
    );

    const totals = await loadUsageSummary(paths, date);
    console.log(
      `Run total: ${formatInputTokens(totals.totals)} / ${totals.totals.outputTokens.toLocaleString()} out tokens · ` +
        `${formatUsd(totals.totals.totalUsd)} (${totals.records.length} pass${totals.records.length === 1 ? "" : "es"})`,
    );
    return;
  }

  const projectId = flags.project ?? resolveProjectFromCwd();

  if (!projectId) {
    throw new UsageError("No project found. Register one with: hive project add <name> <path>");
  }

  if (subcommand === "promote") {
    const result = await promoteReflections(paths, projectId);
    console.log(`Reflection promotion for ${projectId}:`);
    console.log(`  ${result.promoted} promoted to knowledge`);
    console.log(`  ${result.skipped} skipped (duplicate)`);
    console.log(`  ${result.proposed} proposed to inbox`);
    if (result.details.length > 0) {
      console.log("");
      for (const d of result.details) console.log(`  ${d}`);
    }
    return;
  }

  // Search
  if (subcommand === "search") {
    const { query, topK, includeLogs } = parseSearchArgs(positional.slice(1));
    const { results, total } = await searchMemory(paths, projectId, query, {
      tag: flags.tag,
      section: flags.section as MemorySection | undefined,
      // Same default as MCP search_memory (TK-160).
      includeSuperseded: flags.includeSuperseded === "true",
      topK,
      includeLogs,
      includeArchive: true,
    });
    console.log(formatSearchResults(results, query, total));
    return;
  }

  if (subcommand === "restore") {
    const hash = positional[1];
    if (!hash) throw new UsageError(`restore needs the entry hash (search shows it)\n\n${usage}`);
    const entry = await restoreArchivedEntry(paths, projectId, hash);
    await rebuildIndex(paths, projectId);
    console.log(`Restored ${hash} to ${projectId} ${entry.section}s: ${entry.text}`);
    return;
  }

  if (subcommand === "archive-superseded") {
    const dryRun = positional.includes("--dry-run");
    const { moved } = await archiveSupersededLines(paths, projectId, { dryRun });
    console.log(`${dryRun ? "Would move" : "Moved"} ${moved} superseded line(s) from ${projectId} knowledge.md to archive.md.`);
    return;
  }

  // Rebuild index
  if (subcommand === "index") {
    const output = await rebuildIndex(paths, projectId);
    console.log(`Index rebuilt for ${projectId}:\n`);
    console.log(output);
    return;
  }

  if (!subcommand || subcommand === "view") {
    const section = (positional[1] ?? "all") as "all" | "facts" | "conventions" | "decisions" | "questions";
    const snapshot = await readProjectMemorySnapshot(paths, projectId);
    console.log(`Project: ${projectId}\n`);
    console.log(readProjectMemorySection(snapshot, section, flags.noSuperseded !== "true"));
    return;
  }

  if (subcommand === "reflect") {
    const stdin = await Bun.stdin.text();
    let learnings: Array<{ type: string; content: string; tags?: string[] }>;
    try {
      learnings = JSON.parse(stdin.trim());
    } catch {
      // intentional: JSON.parse failure → rethrow as UsageError with guidance
      throw new UsageError("Invalid JSON on stdin. Expected: [{\"type\":\"fact\",\"content\":\"...\"},...]");
    }
    if (!Array.isArray(learnings) || learnings.length === 0) {
      throw new UsageError("Expected a non-empty JSON array of learnings.");
    }

    const validTypes = ["fact", "convention", "decision", "question"];

    // Write to log first
    const logEntries = learnings
      .filter((item) => validTypes.includes(item.type))
      .map((item) => ({ type: item.type as MemorySection, content: item.content }));
    if (logEntries.length > 0) {
      await appendToLog(paths, projectId, logEntries);
    }

    // Write to knowledge
    let recorded = 0;
    for (const item of learnings) {
      if (!validTypes.includes(item.type)) {
        console.error(`Skipping invalid type: ${item.type}`);
        continue;
      }
      try {
        await appendProjectMemory(paths, projectId, item.type as MemorySection, item.content, item.tags ?? []);
        recorded++;
      } catch (err) {
        console.error(`Skipping ${item.type}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Rebuild index
    await rebuildIndex(paths, projectId);

    console.log(`Recorded ${recorded} learning(s) in ${projectId} memory (knowledge + log). Index rebuilt.`);
    return;
  }

  const validSections: MemorySection[] = ["fact", "convention", "decision", "question"];
  if (!validSections.includes(subcommand as MemorySection)) {
    throw new UsageError(`Unknown subcommand: ${subcommand}\n\n${usage}`);
  }

  const text = positional.slice(1).join(" ").trim();
  if (!text) {
    throw new UsageError(`No text provided.\n\n${usage}`);
  }

  const tags = flags.tag ? flags.tag.split(",").map((t) => t.trim().toLowerCase()) : [];

  try {
    await appendProjectMemory(paths, projectId, subcommand as MemorySection, text, tags);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  console.log(`Added ${subcommand} to ${projectId} memory.`);
}
