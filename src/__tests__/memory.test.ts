import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  validateMemoryEntry,
  validateMemoryStructure,
  appendToSection,
  appendProjectMemory,
  readProjectMemorySnapshot,
  parseTags,
  formatTags,
  appendToLog,
  readLog,
  searchMemory,
  readMeta,
  SEARCH_TOP_K,
  formatSearchResults,
  rebuildIndex,
  supersedeEntry,
  knowledgePath,
  indexPath,
  metaPath,
  entryHash,
  parseRecurrence,
  INDEX_SIZE_BUDGET_BYTES,
  renderCanonDigest,
  canonEntriesCreatedBetween,
  type MetaSidecar,
} from "../lib/memory";
import { ensureHiveScaffold, type HivePaths } from "../lib/paths";
import { createTicket, updateTicket } from "../lib/ticket";

// ---------------------------------------------------------------------------
// validateMemoryEntry
// ---------------------------------------------------------------------------

describe("validateMemoryEntry", () => {
  test("rejects empty string", () => {
    expect(() => validateMemoryEntry("")).toThrow("cannot be empty");
    expect(() => validateMemoryEntry("   ")).toThrow("cannot be empty");
  });

  test("rejects section header injection", () => {
    expect(() => validateMemoryEntry("## Durable Facts")).toThrow("markdown headers");
    expect(() => validateMemoryEntry("some text ## more")).toThrow("markdown headers");
  });

  test("rejects over-length entries", () => {
    const long = "a".repeat(1001);
    expect(() => validateMemoryEntry(long)).toThrow("exceeds 1000 characters");
  });

  test("strips leading bullet", () => {
    expect(validateMemoryEntry("- some fact")).toBe("some fact");
    expect(validateMemoryEntry("-  padded")).toBe("padded");
  });

  test("collapses newlines", () => {
    expect(validateMemoryEntry("line one\nline two\n\nline three")).toBe("line one line two line three");
  });

  test("passes normal text through", () => {
    expect(validateMemoryEntry("a valid memory entry")).toBe("a valid memory entry");
  });

  test("trims whitespace", () => {
    expect(validateMemoryEntry("  padded  ")).toBe("padded");
  });
});

// ---------------------------------------------------------------------------
// validateMemoryStructure
// ---------------------------------------------------------------------------

const validFile = `# Project Memory: test

## Durable Facts
- fact one

## Conventions
- conv one

## Decisions
- [2026-01-01] decision one

## Open Questions
- question one
`;

describe("validateMemoryStructure", () => {
  test("valid file passes", () => {
    expect(validateMemoryStructure(validFile)).toEqual({ valid: true });
  });

  test("missing title fails", () => {
    const bad = validFile.replace("# Project Memory:", "# Wrong Title:");
    expect(validateMemoryStructure(bad).valid).toBe(false);
    expect(validateMemoryStructure(bad).error).toContain("must start with");
  });

  test("missing section fails", () => {
    const bad = validFile.replace("## Conventions\n", "");
    expect(validateMemoryStructure(bad).valid).toBe(false);
    expect(validateMemoryStructure(bad).error).toContain("Missing section");
  });

  test("duplicate section fails", () => {
    const bad = validFile + "\n## Durable Facts\n- duplicate\n";
    expect(validateMemoryStructure(bad).valid).toBe(false);
    expect(validateMemoryStructure(bad).error).toContain("Duplicate section");
  });

  test("wrong order fails", () => {
    const bad = `# Project Memory: test

## Conventions
- conv

## Durable Facts
- fact

## Decisions
- dec

## Open Questions
- q
`;
    expect(validateMemoryStructure(bad).valid).toBe(false);
    expect(validateMemoryStructure(bad).error).toContain("out of expected order");
  });
});

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

describe("parseTags", () => {
  test("parses inline tags", () => {
    expect(parseTags("some fact [auth, security]")).toEqual({
      text: "some fact",
      tags: ["auth", "security"],
    });
  });

  test("handles no tags", () => {
    expect(parseTags("plain text")).toEqual({ text: "plain text", tags: [] });
  });

  test("normalizes to lowercase", () => {
    expect(parseTags("thing [Auth, API]")).toEqual({
      text: "thing",
      tags: ["auth", "api"],
    });
  });

  test("rejects a bracket containing an over-length tag — kept as prose", () => {
    const blob = "a".repeat(41);
    const input = `some fact [${blob}]`;
    expect(parseTags(input)).toEqual({ text: input, tags: [] });
  });

  test("rejects a bracket containing sentence punctuation — kept as prose", () => {
    const input = "some fact [this looks like prose. it has sentences]";
    expect(parseTags(input)).toEqual({ text: input, tags: [] });
    const mixed = "other fact [auth, but why? unclear]";
    expect(parseTags(mixed)).toEqual({ text: mixed, tags: [] });
  });

  test("accepts hyphenated tags up to 40 chars", () => {
    expect(parseTags("thing [claude-code-integration, design-question]")).toEqual({
      text: "thing",
      tags: ["claude-code-integration", "design-question"],
    });
  });
});

describe("formatTags", () => {
  test("formats tag array", () => {
    expect(formatTags(["auth", "api"])).toBe(" [auth, api]");
  });

  test("empty array returns empty string", () => {
    expect(formatTags([])).toBe("");
  });
});

// ---------------------------------------------------------------------------
// appendToSection
// ---------------------------------------------------------------------------

describe("appendToSection", () => {
  test("appends to existing section", () => {
    const result = appendToSection(validFile, "## Durable Facts", "- new fact");
    expect(result).toContain("- fact one");
    expect(result).toContain("- new fact");
  });

  test("replaces (none yet) placeholder", () => {
    const empty = `# Project Memory: test

## Durable Facts
(none yet)

## Conventions
(none yet)

## Decisions
(none yet)

## Open Questions
(none yet)
`;
    const result = appendToSection(empty, "## Durable Facts", "- first fact");
    expect(result).toContain("- first fact");
    expect(result).not.toContain("(none yet)\n\n## Conventions");
  });

  test("creates section if missing", () => {
    const noSection = `# Project Memory: test

## Durable Facts
- fact
`;
    const result = appendToSection(noSection, "## New Section", "- entry");
    expect(result).toContain("## New Section");
    expect(result).toContain("- entry");
  });
});

// ---------------------------------------------------------------------------
// Full roundtrip with temp directory
// ---------------------------------------------------------------------------

describe("appendProjectMemory + readProjectMemorySnapshot", () => {
  let tempDir: string;
  let paths: HivePaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hive-test-"));
    paths = await ensureHiveScaffold(tempDir);
  });

  test("write and read back a fact", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "TypeScript is used");
    const snapshot = await readProjectMemorySnapshot(paths, "test-project");
    expect(snapshot.facts.some((f) => f.text === "TypeScript is used")).toBe(true);
  });

  test("write with tags and read back", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "Uses Bun runtime", ["runtime", "infrastructure"]);
    const snapshot = await readProjectMemorySnapshot(paths, "test-project");
    const entry = snapshot.facts.find((f) => f.text === "Uses Bun runtime");
    expect(entry).toBeTruthy();
    expect(entry!.tags).toEqual(["runtime", "infrastructure"]);
  });

  test("write and read back a decision", async () => {
    await appendProjectMemory(paths, "test-project", "decision", "Use Bun for builds");
    const snapshot = await readProjectMemorySnapshot(paths, "test-project");
    expect(snapshot.decisions.length).toBe(1);
    expect(snapshot.decisions[0]!.text).toBe("Use Bun for builds");
    expect(snapshot.decisions[0]!.ts).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("multiple writes to same section accumulate", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "fact one");
    await appendProjectMemory(paths, "test-project", "fact", "fact two");
    await appendProjectMemory(paths, "test-project", "fact", "fact three");
    const snapshot = await readProjectMemorySnapshot(paths, "test-project");
    expect(snapshot.facts.map((f) => f.text)).toEqual(["fact one", "fact two", "fact three"]);
  });

  test("concurrent writes both land", async () => {
    const p1 = appendProjectMemory(paths, "test-project", "fact", "concurrent one");
    const p2 = appendProjectMemory(paths, "test-project", "fact", "concurrent two");
    await Promise.all([p1, p2]);
    const snapshot = await readProjectMemorySnapshot(paths, "test-project");
    const texts = snapshot.facts.map((f) => f.text);
    expect(texts).toContain("concurrent one");
    expect(texts).toContain("concurrent two");
  });

  test("validation rejects bad input in full path", async () => {
    expect(appendProjectMemory(paths, "test-project", "fact", "")).rejects.toThrow("cannot be empty");
    expect(appendProjectMemory(paths, "test-project", "fact", "## header")).rejects.toThrow("markdown headers");
  });

  test("knowledge file lives in project directory", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "a fact");
    const kPath = knowledgePath(paths, "test-project");
    expect(kPath).toContain("test-project/knowledge.md");
    const file = Bun.file(kPath);
    expect(await file.exists()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Supersession
// ---------------------------------------------------------------------------

describe("supersedeEntry", () => {
  let tempDir: string;
  let paths: HivePaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hive-test-"));
    paths = await ensureHiveScaffold(tempDir);
  });

  test("supersede marks old entry and adds new one", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "Uses express-session", ["auth"]);
    await supersedeEntry(paths, "test-project", "fact", "Uses express-session", "Uses stateless JWT", ["auth"]);
    const snapshot = await readProjectMemorySnapshot(paths, "test-project");
    expect(snapshot.facts.length).toBe(2);
    expect(snapshot.facts[0]!.superseded).toBe(true);
    expect(snapshot.facts[1]!.text).toBe("Uses stateless JWT");
    expect(snapshot.facts[1]!.superseded).toBeFalsy();
  });

  test("supersede throws if old entry not found", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "some fact");
    expect(
      supersedeEntry(paths, "test-project", "fact", "nonexistent entry", "new entry")
    ).rejects.toThrow("Could not find active entry");
  });
});

// ---------------------------------------------------------------------------
// Legacy recurrence marker (TK-147, writer retired)
// ---------------------------------------------------------------------------

describe("parseRecurrence", () => {
  test("an unmarked entry has been seen once", () => {
    const r = parseRecurrence("Is the heartbeat still earning its keep?");
    expect(r.count).toBe(1);
    expect(r.lastSeen).toBeNull();
    expect(r.text).toBe("Is the heartbeat still earning its keep?");
  });

  test("splits a legacy marker off the prose", () => {
    const r = parseRecurrence("Still open? _(seen 4×, last 2026-08-17)_");
    expect(r).toEqual({ text: "Still open?", count: 4, lastSeen: "2026-08-17" });
  });

  test("prose that merely looks like a marker is left alone", () => {
    const text = "We render _(seen N×, last DATE)_ on recurring gaps";
    expect(parseRecurrence(text).text).toBe(text);
  });
});

// ---------------------------------------------------------------------------
// Session Log
// ---------------------------------------------------------------------------

describe("session log", () => {
  let tempDir: string;
  let paths: HivePaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hive-test-"));
    paths = await ensureHiveScaffold(tempDir);
  });

  test("appendToLog creates daily log file", async () => {
    const filePath = await appendToLog(paths, "test-project", [
      { type: "fact", content: "discovered something" },
      { type: "decision", content: "chose approach A" },
    ]);
    expect(filePath).toContain("/log/");
    expect(filePath).toMatch(/\d{4}-\d{2}-\d{2}\.md$/);
    const content = await Bun.file(filePath).text();
    expect(content).toContain("fact | discovered something");
    expect(content).toContain("decision | chose approach A");
  });

  test("readLog returns parsed entries", async () => {
    await appendToLog(paths, "test-project", [
      { type: "fact", content: "test entry" },
    ]);
    const entries = await readLog(paths, "test-project", 7);
    expect(entries.length).toBe(1);
    expect(entries[0]!.type).toBe("fact");
    expect(entries[0]!.text).toBe("test entry");
  });

  test("multiple appends to same day accumulate", async () => {
    await appendToLog(paths, "test-project", [{ type: "fact", content: "first" }]);
    await appendToLog(paths, "test-project", [{ type: "fact", content: "second" }]);
    const entries = await readLog(paths, "test-project", 7);
    expect(entries.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

describe("searchMemory", () => {
  let tempDir: string;
  let paths: HivePaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hive-test-"));
    paths = await ensureHiveScaffold(tempDir);
  });

  test("finds entries in knowledge by text", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "Auth uses JWT tokens", ["auth"]);
    await appendProjectMemory(paths, "test-project", "fact", "Database is Postgres", ["database"]);
    const { results } = await searchMemory(paths, "test-project", "auth");
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.entry.includes("JWT"))).toBe(true);
  });

  test("finds entries by tag", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "some auth fact", ["auth"]);
    await appendProjectMemory(paths, "test-project", "fact", "some db fact", ["database"]);
    const { results } = await searchMemory(paths, "test-project", "fact", { tag: "auth" });
    expect(results.every((r) => r.tags.includes("auth") || r.source !== "knowledge")).toBe(true);
  });

  test("finds entries in log", async () => {
    await appendToLog(paths, "test-project", [{ type: "fact", content: "discovered JWT issue" }]);
    // Logs are opt-in now — excluded by default, returned when asked.
    const off = await searchMemory(paths, "test-project", "JWT");
    expect(off.results.some((r) => r.source === "log")).toBe(false);
    const { results } = await searchMemory(paths, "test-project", "JWT", { includeLogs: true });
    expect(results.some((r) => r.source === "log")).toBe(true);
  });

  test("excludes superseded entries by default", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "Uses express-session", ["auth"]);
    await supersedeEntry(paths, "test-project", "fact", "Uses express-session", "Uses JWT", ["auth"]);
    const { results } = await searchMemory(paths, "test-project", "auth");
    const knowledgeResults = results.filter((r) => r.source === "knowledge");
    // Should only find the active entry
    expect(knowledgeResults.some((r) => r.entry.includes("JWT"))).toBe(true);
    expect(knowledgeResults.some((r) => r.entry.includes("express-session"))).toBe(false);
  });

  test("caps results at topK and reports what it dropped", async () => {
    // 20 entries that all match "auth" — the shape that produced 162-result
    // responses before the cap existed.
    for (let i = 0; i < 20; i++) {
      await appendProjectMemory(paths, "test-project", "fact", `Auth detail number ${i} about tokens`, ["auth"]);
    }
    const { results, total } = await searchMemory(paths, "test-project", "auth tokens");
    expect(results.length).toBe(SEARCH_TOP_K);
    expect(total).toBeGreaterThan(SEARCH_TOP_K);

    const output = formatSearchResults(results, "auth tokens", total);
    expect(output).toContain(`Showing top ${SEARCH_TOP_K} of ${total}`);
  });

  test("topK is overridable", async () => {
    for (let i = 0; i < 20; i++) {
      await appendProjectMemory(paths, "test-project", "fact", `Auth detail number ${i} about tokens`, ["auth"]);
    }
    const { results } = await searchMemory(paths, "test-project", "auth tokens", { topK: 3 });
    expect(results.length).toBe(3);
  });

  test("the relevance floor drops weak matches below a dominant hit", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "Postgres connection pooling uses PgBouncer in transaction mode", ["db"]);
    for (let i = 0; i < 5; i++) {
      await appendProjectMemory(paths, "test-project", "fact", `Unrelated note ${i} mentioning mode once`, ["misc"]);
    }
    // A sharp query: one entry carries every term, the others share one weak term.
    const { results } = await searchMemory(paths, "test-project", "PgBouncer transaction pooling");
    expect(results.length).toBeLessThan(6);
    expect(results[0]!.entry).toContain("PgBouncer");
  });

  test("retrieval strengthening bumps only what was returned", async () => {
    for (let i = 0; i < 20; i++) {
      await appendProjectMemory(paths, "test-project", "fact", `Auth detail number ${i} about tokens`, ["auth"]);
    }
    await searchMemory(paths, "test-project", "auth tokens");
    const meta = await readMeta(paths, "test-project");
    const bumped = Object.values(meta.entries).filter((m) => m.recallCount > 0);
    // Previously every entry scoring above zero was strengthened, which flattens
    // decay: if everything is recalled, nothing ever ranks lower.
    expect(bumped.length).toBe(SEARCH_TOP_K);
  });

  test("an often-returned entry does not outrank a better match (TK-177)", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "Invoices export nightly, and refunds are listed too", ["billing"]);
    await appendProjectMemory(paths, "test-project", "fact", "Refunds need a manager to approve the refunds request", ["billing"]);
    const meta = await readMeta(paths, "test-project");
    const popular = entryHash("Invoices export nightly, and refunds are listed too");
    meta.entries[popular] = { ...meta.entries[popular]!, recallCount: 117, halfLife: 90 };
    await Bun.write(join(paths.memoryProjectsDir, "test-project", "_meta.json"), JSON.stringify(meta));

    const { results } = await searchMemory(paths, "test-project", "approve refunds", { noBump: true });
    expect(results[0]!.entry).toContain("manager");
    const again = await searchMemory(paths, "test-project", "refunds", { noBump: true });
    expect(again.results[0]!.entry).toContain("manager");
  });

  test("filler words in a question do not decide the ranking (TK-177)", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "What does each of these do and how does it work: see the wiki", ["misc"]);
    await appendProjectMemory(paths, "test-project", "fact", "Pricing: Light 29, Pro 59", ["billing"]);
    for (let i = 0; i < 10; i++) {
      await appendProjectMemory(paths, "test-project", "fact", `Pricing note number ${i}`, ["billing"]);
    }
    const { results } = await searchMemory(paths, "test-project", "what does each of the Pro pricing plans do", { noBump: true });
    expect(results[0]!.entry).toContain("Pro 59");
    expect(results.some((r) => r.entry.includes("wiki"))).toBe(false);
  });

  test("a query of only filler words still searches", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "The who and the why of the project", ["misc"]);
    const { results } = await searchMemory(paths, "test-project", "who and why", { noBump: true });
    expect(results.length).toBe(1);
  });

  test("a dedupe probe does not strengthen anything", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "Auth uses JWT tokens", ["auth"]);
    await searchMemory(paths, "test-project", "auth tokens", { noBump: true });
    const meta = await readMeta(paths, "test-project");
    expect(Object.values(meta.entries).every((m) => m.recallCount === 0)).toBe(true);
  });

  test("formatSearchResults produces readable output", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "Uses Bun runtime", ["runtime"]);
    const { results } = await searchMemory(paths, "test-project", "Bun");
    const output = formatSearchResults(results, "Bun");
    expect(output).toContain("Knowledge (compiled)");
    expect(output).toContain("Bun runtime");
  });
});

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

describe("rebuildIndex", () => {
  let tempDir: string;
  let paths: HivePaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hive-test-"));
    paths = await ensureHiveScaffold(tempDir);
  });

  test("generates index with summary", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "Uses TypeScript", ["language"]);
    await appendProjectMemory(paths, "test-project", "decision", "Chose Bun over Node", ["runtime"]);
    const output = await rebuildIndex(paths, "test-project");
    expect(output).toContain("# Index: test-project");
    expect(output).toContain("1 facts");
    expect(output).toContain("1 decisions");
    expect(output).toContain("language");
    expect(output).toContain("runtime");
  });

  test("index file is written to disk", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "a fact");
    await rebuildIndex(paths, "test-project");
    const iPath = indexPath(paths, "test-project");
    const content = await Bun.file(iPath).text();
    expect(content).toContain("# Index: test-project");
  });

  test("showing an entry does not strengthen it: rebuilds leave metadata and output alone", async () => {
    for (const section of ["fact", "convention", "decision", "question"] as const) {
      await appendProjectMemory(paths, "test-project", section, `shown ${section}`);
    }
    const before = await Bun.file(metaPath(paths, "test-project")).text();
    const first = await rebuildIndex(paths, "test-project");
    const second = await rebuildIndex(paths, "test-project");
    expect(second).toBe(first);
    expect(await Bun.file(metaPath(paths, "test-project")).text()).toBe(before);
  });

  test("a new fact gets onto a page full of old, much-shown facts", async () => {
    for (let i = 1; i <= 15; i++) {
      await appendProjectMemory(paths, "test-project", "fact", `old fact ${i}`);
    }
    const file = Bun.file(metaPath(paths, "test-project"));
    const meta: MetaSidecar = await file.json();
    const createdAt = new Date(Date.now() - 130 * 86_400_000).toISOString().slice(0, 10);
    for (const hash of Object.keys(meta.entries)) {
      meta.entries[hash] = { createdAt, lastRecalled: createdAt, recallCount: 60, halfLife: 90 };
    }
    await Bun.write(metaPath(paths, "test-project"), JSON.stringify(meta));
    await appendProjectMemory(paths, "test-project", "fact", "learned today");
    expect(await rebuildIndex(paths, "test-project")).toContain("learned today");
  });

  test("leaves out a question that calls a closed ticket open, and keeps the rest", async () => {
    const make = (title: string) => createTicket(paths, "test-project", { title });
    const closed = await make("done");
    const open = await make("not done");
    await updateTicket(paths, "test-project", closed.id, { status: "closed" });
    const add = (q: string) => appendProjectMemory(paths, "test-project", "question", q);
    await add(`${closed.id} open: stale claim`);
    await add(`${closed.id} filed: stale filing`);
    await add(`${open.id} (open, P1): live claim`);
    await add(`Left over from ${closed.id}: a real question`);
    await add("TK-999 open: no such ticket");

    const output = await rebuildIndex(paths, "test-project");
    expect(output).not.toContain("stale claim");
    expect(output).not.toContain("stale filing");
    expect(output).toContain("live claim");
    expect(output).toContain("a real question");
    expect(output).toContain("no such ticket");
    // Hidden from the page, still in memory.
    expect(await Bun.file(knowledgePath(paths, "test-project")).text()).toContain("stale claim");
  });

  test("has no Recent Activity section, even with a session log", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "a fact");
    await appendToLog(paths, "test-project", [{ type: "fact", content: "logged thing" }]);
    const output = await rebuildIndex(paths, "test-project");
    expect(output).not.toContain("Recent Activity");
    expect(output).not.toContain("logged thing");
  });

  test("omits the Tags section", async () => {
    await appendProjectMemory(paths, "test-project", "fact", "tagged fact one", ["auth", "api"]);
    await appendProjectMemory(paths, "test-project", "fact", "tagged fact two", ["auth"]);
    const output = await rebuildIndex(paths, "test-project");
    expect(output).not.toContain("## Tags");
  });

  test("excludes gap-tagged questions from Open Questions", async () => {
    await appendProjectMemory(paths, "test-project", "question", "a real open question", ["design"]);
    await appendProjectMemory(paths, "test-project", "question", "pipeline gap self-report", ["gap"]);
    const output = await rebuildIndex(paths, "test-project");
    expect(output).toContain("a real open question");
    expect(output).not.toContain("pipeline gap self-report");

  });

  test("truncates long entries with a search_memory pointer", async () => {
    const longFact = ("alpha bravo charlie delta ".repeat(30)).trim(); // ~780 chars
    const longDecision = ("echo foxtrot golf hotel ".repeat(30)).trim();
    await appendProjectMemory(paths, "test-project", "fact", longFact, ["long"]);
    await appendProjectMemory(paths, "test-project", "decision", longDecision, ["long"]);
    const output = await rebuildIndex(paths, "test-project");
    expect(output).not.toContain(longFact);
    expect(output).not.toContain(longDecision);
    expect(output).toContain("truncated — search_memory for the rest");
    // Every rendered line stays within the entry cap plus marker/tags slack
    for (const line of output.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(520);
    }
  });

  test("caps Key Facts at 15 with an overflow pointer", async () => {
    for (let i = 1; i <= 17; i++) {
      const label = String(i).padStart(2, "0");
      await appendProjectMemory(paths, "test-project", "fact", `numbered fact ${label}`);
    }
    const output = await rebuildIndex(paths, "test-project");
    expect(output).toContain("numbered fact 15");
    expect(output).not.toContain("numbered fact 16");
    expect(output).not.toContain("numbered fact 17");
    expect(output).toContain("2 more — use search_memory");
  });

  test("caps Conventions at 10", async () => {
    for (let i = 1; i <= 12; i++) {
      const label = String(i).padStart(2, "0");
      await appendProjectMemory(paths, "test-project", "convention", `numbered convention ${label}`);
    }
    const output = await rebuildIndex(paths, "test-project");
    expect(output).toContain("numbered convention 10");
    expect(output).not.toContain("numbered convention 11");
  });

  test("caps Open Questions at 10", async () => {
    for (let i = 1; i <= 12; i++) {
      const label = String(i).padStart(2, "0");
      await appendProjectMemory(paths, "test-project", "question", `numbered question ${label}`);
    }
    const output = await rebuildIndex(paths, "test-project");
    expect(output).toContain("numbered question 10");
    expect(output).not.toContain("numbered question 11");
  });

  test("caps Recent Decisions at 5 most recent with an overflow pointer", async () => {
    for (let i = 1; i <= 8; i++) {
      const label = String(i).padStart(2, "0");
      await appendProjectMemory(paths, "test-project", "decision", `numbered decision ${label}`);
    }
    const output = await rebuildIndex(paths, "test-project");
    expect(output).toContain("numbered decision 08");
    expect(output).toContain("numbered decision 04");
    expect(output).not.toContain("numbered decision 03");
    expect(output).toContain("3 more — use search_memory");
  });

  test("worst-case corpus stays within the whole-index size budget", async () => {
    // Max-length entries in every section — the shape of real verbose canon.
    const longText = (label: string) => `${label} ${"word ".repeat(185)}`.trim(); // ~930 chars
    for (let i = 1; i <= 20; i++) {
      await appendProjectMemory(paths, "test-project", "fact", longText(`fact-${i}`), ["a-tag", "another-tag"]);
    }
    for (let i = 1; i <= 12; i++) {
      await appendProjectMemory(paths, "test-project", "convention", longText(`conv-${i}`), ["a-tag"]);
    }
    for (let i = 1; i <= 12; i++) {
      await appendProjectMemory(paths, "test-project", "question", longText(`ques-${i}`), ["a-tag"]);
    }
    for (let i = 1; i <= 8; i++) {
      await appendProjectMemory(paths, "test-project", "decision", longText(`deci-${i}`), ["a-tag"]);
    }
    await appendToLog(
      paths,
      "test-project",
      Array.from({ length: 12 }, (_, i) => ({ type: "fact" as const, content: longText(`log-${i}`) })),
    );
    const output = await rebuildIndex(paths, "test-project");
    expect(Buffer.byteLength(output, "utf-8")).toBeLessThanOrEqual(INDEX_SIZE_BUDGET_BYTES);
  });
});

describe("renderCanonDigest", () => {
  let paths: HivePaths;

  beforeEach(async () => {
    paths = await ensureHiveScaffold(await mkdtemp(join(tmpdir(), "hive-digest-")));
  });

  test("one line per active entry, grouped by section, gap questions excluded", async () => {
    await appendProjectMemory(paths, "p", "fact", "Uses Bun for the runtime", ["runtime"]);
    await appendProjectMemory(paths, "p", "convention", "Stage files by name", ["git"]);
    await appendProjectMemory(paths, "p", "decision", "Chose Postgres over SQLite", ["db"]);
    await appendProjectMemory(paths, "p", "question", "Is the heartbeat still useful?", ["ops"]);
    await appendProjectMemory(paths, "p", "question", "Sonnet missed the retro convention", ["gap"]);
    await appendProjectMemory(paths, "p", "fact", "Old JWT library", ["auth"]);
    await supersedeEntry(paths, "p", "fact", "Old JWT library", "New JWT library");

    const digest = await renderCanonDigest(paths, "p");
    expect(digest).toContain("### Facts (2)");
    expect(digest).toContain("- [fact] Uses Bun for the runtime");
    expect(digest).toContain("- [fact] New JWT library");
    expect(digest).not.toContain("Old JWT library");
    expect(digest).toContain("- [convention] Stage files by name");
    expect(digest).toContain("- [decision] Chose Postgres over SQLite");
    expect(digest).toContain("### Open questions (1)");
    expect(digest).toContain("Is the heartbeat still useful?");
    expect(digest).not.toContain("Sonnet missed");
  });

  test("long entries are clipped and the budget drops the weakest first", async () => {
    const long = "x".repeat(600);
    await appendProjectMemory(paths, "p", "fact", long);
    for (let i = 0; i < 20; i++) {
      await appendProjectMemory(paths, "p", "fact", `filler fact number ${i} about nothing much`);
    }
    const digest = await renderCanonDigest(paths, "p", { maxEntryChars: 50, budgetTokens: 120 });
    expect(digest).not.toContain(long);
    expect(digest).toContain("…");
    expect(digest).toMatch(/_\(\d+ weaker entries omitted to fit the budget\)_/);
    // Every kept line honours the clip.
    for (const line of digest.split("\n").filter((l) => l.startsWith("- ["))) {
      expect(line.length).toBeLessThanOrEqual("- [convention] ".length + 51);
    }
  });

  test("empty canon renders empty", async () => {
    expect(await renderCanonDigest(paths, "p")).toBe("");
  });
});

describe("canonEntriesCreatedBetween", () => {
  let paths: HivePaths;

  beforeEach(async () => {
    paths = await ensureHiveScaffold(await mkdtemp(join(tmpdir(), "hive-created-")));
  });

  afterEach(() => {
    delete process.env.HIVE_FIXED_NOW;
  });

  test("returns entries whose meta createdAt falls in the window, gaps excluded", async () => {
    process.env.HIVE_FIXED_NOW = "2026-08-01T12:00:00.000Z";
    await appendProjectMemory(paths, "p", "fact", "Old fact from August first");
    process.env.HIVE_FIXED_NOW = "2026-08-12T09:00:00.000Z";
    await appendProjectMemory(paths, "p", "fact", "Fresh fact from the twelfth", ["new"]);
    await appendProjectMemory(paths, "p", "decision", "Fresh decision from the twelfth");
    await appendProjectMemory(paths, "p", "question", "Sonnet missed something", ["gap"]);

    const added = await canonEntriesCreatedBetween(paths, "p", "2026-08-11", "2026-08-12");
    expect(added.map((e) => e.text).sort()).toEqual([
      "Fresh decision from the twelfth",
      "Fresh fact from the twelfth",
    ]);
    expect(added.every((e) => e.createdAt === "2026-08-12")).toBe(true);
    expect(added.find((e) => e.text === "Fresh decision from the twelfth")?.section).toBe("decision");
  });

  test("a project with no canon yields nothing", async () => {
    expect(await canonEntriesCreatedBetween(paths, "p", "2026-01-01", "2026-12-31")).toEqual([]);
  });
});
