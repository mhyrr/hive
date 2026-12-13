import { describe, test, expect, spyOn } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { memoryCommand, parseSearchArgs } from "../commands/memory";
import { tasteCommand } from "../commands/taste";
import { UsageError } from "../lib/errors";
import { appendProjectMemory, entryHash, supersedeEntryByHash } from "../lib/memory";
import { ensureHiveScaffold } from "../lib/paths";

async function captureLog(fn: () => Promise<void>): Promise<string> {
  const spy = spyOn(console, "log").mockImplementation(() => {});
  try {
    await fn();
    return spy.mock.calls.map((c) => c.join(" ")).join("\n");
  } finally {
    spy.mockRestore();
  }
}

describe("parseSearchArgs", () => {
  test("a bare query has no cap override and keeps logs out", () => {
    expect(parseSearchArgs(["verifier", "model"])).toEqual({ query: "verifier model", includeLogs: false });
  });

  // The bug this guards: before TK-150 the flags fell through into the query,
  // so `--top-k 20` searched for the literal tokens "--top-k" and "20".
  test("--top-k and --logs are flags, not query words, wherever they sit", () => {
    expect(parseSearchArgs(["--top-k", "25", "when", "did", "--logs", "we", "change"])).toEqual({
      query: "when did we change",
      topK: 25,
      includeLogs: true,
    });
  });

  test("--top-k rejects a missing, zero, or fractional value", () => {
    expect(() => parseSearchArgs(["q", "--top-k"])).toThrow(UsageError);
    expect(() => parseSearchArgs(["q", "--top-k", "0"])).toThrow(UsageError);
    expect(() => parseSearchArgs(["q", "--top-k", "2.5"])).toThrow(UsageError);
  });

  test("flags with no query words is still an empty query", () => {
    expect(() => parseSearchArgs(["--logs"])).toThrow(/No search query/);
  });
});

describe("help text", () => {
  test("hive memory --help shows the search flags", async () => {
    const out = await captureLog(() => memoryCommand(["--help"]));
    expect(out).toContain("hive memory search <query> [--top-k N] [--logs]");
    expect(out).toContain("--include-superseded");
  });

  test("hive taste --help lists every operator subcommand", async () => {
    const out = await captureLog(() => tasteCommand(["--help"]));
    for (const sub of ["status", "review", "reject", "admit", "relink", "consolidate", "extract"]) {
      expect(out).toContain(`hive taste ${sub}`);
    }
  });
});

describe("memory search and superseded entries", () => {
  test("hides superseded entries unless --include-superseded is given (TK-160)", async () => {
    const home = await mkdtemp(join(tmpdir(), "hive-memory-cmd-"));
    const saved = process.env.HIVE_HOME;
    process.env.HIVE_HOME = home;
    try {
      const paths = await ensureHiveScaffold(home);
      await appendProjectMemory(paths, "alpha", "fact", "Use Guardian for JWT", ["auth"]);
      await supersedeEntryByHash(
        paths, "alpha", "fact", entryHash("Use Guardian for JWT"), "Use Joken for JWT", ["auth"],
      );
      const search = (...flags: string[]) =>
        captureLog(() => memoryCommand(["search", "JWT", "--project", "alpha", ...flags]));

      const plain = await search();
      expect(plain).toContain("Use Joken for JWT");
      expect(plain).not.toContain("Use Guardian for JWT");
      expect(await search("--no-superseded")).not.toContain("Use Guardian for JWT");
      expect(await search("--include-superseded")).toContain("Use Guardian for JWT");
    } finally {
      if (saved === undefined) delete process.env.HIVE_HOME;
      else process.env.HIVE_HOME = saved;
    }
  });
});

describe("README", () => {
  test("every `hive memory <sub>` it lists is a real subcommand (TK-161)", async () => {
    const root = join(import.meta.dir, "..", "..");
    const readme = await readFile(join(root, "README.md"), "utf-8");
    const source = await readFile(join(root, "src", "commands", "memory.ts"), "utf-8");

    // Named subcommands are compared against `subcommand`; the four entry
    // types are the fall-through list.
    const real = new Set([
      ...[...source.matchAll(/subcommand === "([a-z-]+)"/g)].map((m) => m[1]!),
      "fact", "convention", "decision", "question",
    ]);
    const listed = [...readme.matchAll(/hive memory ([a-z][a-z-]*)/g)].map((m) => m[1]!);

    expect(listed.length).toBeGreaterThan(0);
    expect(listed.filter((sub) => !real.has(sub))).toEqual([]);
  });
});
