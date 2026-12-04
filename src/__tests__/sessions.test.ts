import { describe, test, expect } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  extractAllRecentExchanges,
  extractExchanges,
  rankExchanges,
  noveltyScore,
  hasAlwaysIncludeMarker,
  estimateTokens,
  shouldSkipUserText,
  type ExtractedExchange,
} from "../lib/sessions";
import { ensureHiveScaffold } from "../lib/paths";

function exchange(
  role: ExtractedExchange["role"],
  text: string,
  timestamp = "2026-05-05T14:00:00.000Z",
): ExtractedExchange {
  return { role, text, timestamp, source: "claude", sessionId: "test-session" };
}

// ---------------------------------------------------------------------------
// estimateTokens
// ---------------------------------------------------------------------------

describe("estimateTokens", () => {
  test("4 chars per token, rounded up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("a".repeat(400))).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// hasAlwaysIncludeMarker
// ---------------------------------------------------------------------------

describe("hasAlwaysIncludeMarker", () => {
  test("matches save this / save that", () => {
    expect(hasAlwaysIncludeMarker("save this for later")).toBe(true);
    expect(hasAlwaysIncludeMarker("Save that observation.")).toBe(true);
  });

  test("matches remember markers", () => {
    expect(hasAlwaysIncludeMarker("remember this")).toBe(true);
    expect(hasAlwaysIncludeMarker("Please remember that we use Bun")).toBe(true);
    expect(hasAlwaysIncludeMarker("let's remember the auth pattern")).toBe(true);
  });

  test("matches write down / take note / don't forget", () => {
    expect(hasAlwaysIncludeMarker("write this down")).toBe(true);
    expect(hasAlwaysIncludeMarker("take note of the constraint")).toBe(true);
    expect(hasAlwaysIncludeMarker("don't forget the migration")).toBe(true);
    expect(hasAlwaysIncludeMarker("don’t forget the migration")).toBe(false); // smart quote — keep simple for now
  });

  test("matches put/save/write to memory", () => {
    expect(hasAlwaysIncludeMarker("write this to memory")).toBe(true);
    expect(hasAlwaysIncludeMarker("save in memory")).toBe(true);
  });

  test("does not match casual prose", () => {
    expect(hasAlwaysIncludeMarker("the function returns a value")).toBe(false);
    expect(hasAlwaysIncludeMarker("we'll fix this later")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// noveltyScore
// ---------------------------------------------------------------------------

describe("noveltyScore", () => {
  test("empty corpus returns 1.0 (maximally novel)", () => {
    expect(noveltyScore("anything", [])).toBe(1.0);
  });

  test("exchange echoing canon scores lower than novel exchange", () => {
    const knowledge = [
      "Use Joken for JWT, not Guardian — API-only app",
      "PostgreSQL is the only database",
      "Bun runtime replaces Node for builds",
    ];
    const echoed = noveltyScore("we should use Joken for JWT auth", knowledge);
    const novel = noveltyScore("the rendering pipeline uses webgl shaders", knowledge);
    expect(echoed).toBeLessThan(novel);
  });

  test("scores stay in (0, 1]", () => {
    const knowledge = ["a fact about something"];
    const score = noveltyScore("a fact about something", knowledge);
    expect(score).toBeGreaterThan(0);
    expect(score).toBeLessThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// rankExchanges
// ---------------------------------------------------------------------------

describe("rankExchanges", () => {
  const knowledge = [
    "Use Joken for JWT auth, not Guardian",
    "PostgreSQL is the only database we use",
  ];

  test("novel exchange ranks above echoed exchange of similar length", () => {
    const echoed = exchange(
      "assistant",
      "Joken handles JWT auth here, not Guardian, since this is API-only.",
    );
    const novel = exchange(
      "assistant",
      "We're considering moving the analytics pipeline off the kafka cluster entirely.",
    );
    const [first, second] = rankExchanges([echoed, novel], knowledge);
    expect(first?.exchange).toBe(novel);
    expect(second?.exchange).toBe(echoed);
  });

  test("longer beats shorter when novelty is roughly equal", () => {
    const short = exchange("user", "What about kafka?");
    const long = exchange(
      "user",
      "What about the kafka cluster — is it still streaming events into the analytics pipeline, or did we move that off entirely after the cost incident last month?",
    );
    const [first] = rankExchanges([short, long], knowledge);
    expect(first?.exchange).toBe(long);
  });

  test("always-include marker forces top placement regardless of length", () => {
    const tiny = exchange("user", "save this: tip jar.");
    const huge = exchange("assistant", "Massive treatise about an unrelated thing. ".repeat(50));
    const [first] = rankExchanges([tiny, huge], knowledge);
    expect(first?.exchange).toBe(tiny);
    expect(first?.alwaysInclude).toBe(true);
  });

  test("attaches diagnostic fields", () => {
    const ex = exchange("user", "hello world");
    const [r] = rankExchanges([ex], knowledge);
    expect(r?.tokenCount).toBe(estimateTokens(ex.text));
    expect(r?.novelty).toBeGreaterThan(0);
    expect(r?.score).toBeGreaterThanOrEqual(0);
    expect(r?.alwaysInclude).toBe(false);
  });

  test("filters empty / whitespace-only exchanges", () => {
    const empty = exchange("user", "   ");
    const real = exchange("user", "actual content");
    const ranked = rankExchanges([empty, real], knowledge);
    expect(ranked.length).toBe(1);
    expect(ranked[0]?.exchange).toBe(real);
  });

  test("empty corpus — pure tokenCount ranking", () => {
    const a = exchange("user", "short");
    const b = exchange("user", "this is a longer message");
    const [first] = rankExchanges([a, b], []);
    expect(first?.exchange).toBe(b);
  });
});

// ---------------------------------------------------------------------------
// Codex transcript extraction
// ---------------------------------------------------------------------------

describe("Codex session extraction", () => {
  test("extracts Codex response_item user/assistant messages and skips AGENTS.md", async () => {
    const home = await mkdtemp(join(tmpdir(), "hive-sessions-codex-"));
    const file = join(home, "codex.jsonl");

    await writeFile(
      file,
      [
        JSON.stringify({
          timestamp: "2026-05-05T14:00:00.000Z",
          type: "session_meta",
          payload: { cwd: "/tmp/project" },
        }),
        JSON.stringify({
          timestamp: "2026-05-05T14:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "# AGENTS.md instructions for /tmp/project\n\n<INSTRUCTIONS>hidden</INSTRUCTIONS>",
              },
            ],
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-05T14:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "remember this: Codex sessions feed nightly memory",
              },
            ],
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-05T14:00:03.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Codex transcript extraction is wired." }],
          },
        }),
      ].join("\n") + "\n",
    );

    const exchanges = extractExchanges(file, { source: "codex", sessionId: "codex" });
    expect(exchanges).toEqual([
      {
        role: "user",
        text: "remember this: Codex sessions feed nightly memory",
        timestamp: "2026-05-05T14:00:02.000Z",
        source: "codex",
        sessionId: "codex",
      },
      {
        role: "assistant",
        text: "Codex transcript extraction is wired.",
        timestamp: "2026-05-05T14:00:03.000Z",
        source: "codex",
        sessionId: "codex",
      },
    ]);

    await rm(home, { recursive: true, force: true });
  });

  test("filters exchanges by record timestamp with inclusive start and exclusive end", async () => {
    const home = await mkdtemp(join(tmpdir(), "hive-sessions-window-"));
    const file = join(home, "claude.jsonl");
    const message = (timestamp: string, text: string) => JSON.stringify({
      timestamp,
      type: "user",
      message: { role: "user", content: text },
    });

    await writeFile(
      file,
      [
        message("2026-05-04T23:59:59.999Z", "before"),
        message("2026-05-05T00:00:00.000Z", "at start"),
        message("2026-05-05T23:59:59.999Z", "before end"),
        message("2026-05-06T00:00:00.000Z", "at end"),
      ].join("\n") + "\n",
    );

    const exchanges = extractExchanges(file, {
      source: "claude",
      sessionId: "window-test",
      window: {
        start: new Date("2026-05-05T00:00:00.000Z"),
        end: new Date("2026-05-06T00:00:00.000Z"),
      },
    });

    expect(exchanges.map((item) => item.text)).toEqual(["at start", "before end"]);
    await rm(home, { recursive: true, force: true });
  });

  test("groups recent Codex sessions by registered HIVE project from cwd", async () => {
    const originalHome = process.env.HOME;
    const originalHiveHome = process.env.HIVE_HOME;
    const home = await mkdtemp(join(tmpdir(), "hive-sessions-home-"));
    const hiveHome = join(home, ".hive");
    const repoPath = join(home, "work", "hive");
    const subdir = join(repoPath, "src");

    process.env.HOME = home;
    process.env.HIVE_HOME = hiveHome;

    try {
      await ensureHiveScaffold(hiveHome);
      await mkdir(join(hiveHome, "projects", "hive"), { recursive: true });
      await mkdir(subdir, { recursive: true });
      await writeFile(
        join(hiveHome, "projects", "hive", "config.md"),
        `---\nname: hive\npath: ${repoPath}\n---\n`,
      );

      const sessionDir = join(home, ".codex", "sessions", "2026", "05", "05");
      await mkdir(sessionDir, { recursive: true });
      const sessionPath = join(sessionDir, "rollout-2026-05-05T10-00-00-test.jsonl");
      await writeFile(
        sessionPath,
        [
          JSON.stringify({
            timestamp: "2026-05-05T14:00:00.000Z",
            type: "session_meta",
            payload: { cwd: subdir },
          }),
          JSON.stringify({
            timestamp: "2026-05-04T14:00:00.000Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Old exchange must not replay." }],
            },
          }),
          JSON.stringify({
            timestamp: "2026-05-05T14:00:01.000Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: "take note: Codex cwd maps by project containment",
                },
              ],
            },
          }),
          JSON.stringify({
            timestamp: "2026-05-05T14:00:02.000Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "assistant",
              content: [
                { type: "output_text", text: "Mapped to the hive project." },
              ],
            },
          }),
        ].join("\n") + "\n",
      );

      const projects = await extractAllRecentExchanges(
        24,
        new Date("2026-05-05T15:00:00.000Z"),
      );
      expect(projects).toHaveLength(1);
      expect(projects[0]?.projectName).toBe("hive");
      expect(projects[0]?.sessionCount).toBe(1);
      expect(projects[0]?.exchanges.map((e) => e.text)).toEqual([
        "take note: Codex cwd maps by project containment",
        "Mapped to the hive project.",
      ]);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalHiveHome === undefined) delete process.env.HIVE_HOME;
      else process.env.HIVE_HOME = originalHiveHome;
      await rm(home, { recursive: true, force: true });
    }
  });

  test("dedupes messages shared by resumed-session files and counts only sessions that add exchanges (TK-171)", async () => {
    const originalHome = process.env.HOME;
    const originalHiveHome = process.env.HIVE_HOME;
    const home = await mkdtemp(join(tmpdir(), "hive-sessions-resume-"));
    const hiveHome = join(home, ".hive");
    const repoPath = join(home, "work", "hive");

    process.env.HOME = home;
    process.env.HIVE_HOME = hiveHome;

    try {
      await ensureHiveScaffold(hiveHome);
      await mkdir(join(hiveHome, "projects", "hive"), { recursive: true });
      await mkdir(repoPath, { recursive: true });
      await writeFile(
        join(hiveHome, "projects", "hive", "config.md"),
        `---\nname: hive\npath: ${repoPath}\n---\n`,
      );

      const sessionDir = join(home, ".codex", "sessions", "2026", "05", "05");
      await mkdir(sessionDir, { recursive: true });
      const meta = JSON.stringify({
        timestamp: "2026-05-05T14:00:00.000Z",
        type: "session_meta",
        payload: { cwd: repoPath },
      });
      const msg = (timestamp: string, role: "user" | "assistant", text: string) =>
        JSON.stringify({
          timestamp,
          type: "response_item",
          payload: {
            type: "message",
            role,
            content: [{ type: role === "user" ? "input_text" : "output_text", text }],
          },
        });
      const first = msg("2026-05-05T14:00:01.000Z", "user", "first question");
      const second = msg("2026-05-05T14:00:02.000Z", "assistant", "first answer");
      const third = msg("2026-05-05T14:10:00.000Z", "user", "follow-up after resume");

      // Original session, a resumed copy that replays it and adds one message,
      // and a second resume that replays everything and adds nothing.
      await writeFile(join(sessionDir, "rollout-a.jsonl"), [meta, first, second].join("\n") + "\n");
      await writeFile(join(sessionDir, "rollout-b.jsonl"), [meta, first, second, third].join("\n") + "\n");
      await writeFile(join(sessionDir, "rollout-c.jsonl"), [meta, first, second, third].join("\n") + "\n");

      const projects = await extractAllRecentExchanges(
        24,
        new Date("2026-05-05T15:00:00.000Z"),
      );
      expect(projects).toHaveLength(1);
      const texts = projects[0]!.exchanges.map((e) => e.text);
      expect(texts.sort()).toEqual(
        ["first answer", "first question", "follow-up after resume"].sort(),
      );
      // File order is readdir order, so the credited sessions are 1 or 2 but
      // never 3: rollout-c adds nothing in any order.
      expect(projects[0]!.sessionCount).toBeGreaterThanOrEqual(1);
      expect(projects[0]!.sessionCount).toBeLessThan(3);

      // Two files with identical content are one session, in any order.
      await rm(join(sessionDir, "rollout-a.jsonl"));
      await rm(join(sessionDir, "rollout-b.jsonl"));
      await writeFile(join(sessionDir, "rollout-d.jsonl"), [meta, first, second, third].join("\n") + "\n");
      const again = await extractAllRecentExchanges(
        24,
        new Date("2026-05-05T15:00:00.000Z"),
      );
      expect(again[0]!.exchanges).toHaveLength(3);
      expect(again[0]!.sessionCount).toBe(1);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalHiveHome === undefined) delete process.env.HIVE_HOME;
      else process.env.HIVE_HOME = originalHiveHome;
      await rm(home, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// shouldSkipUserText
// ---------------------------------------------------------------------------

describe("shouldSkipUserText", () => {
  test("drops harness scaffolding that is not a human turn", () => {
    expect(shouldSkipUserText("<environment_context>\n  <current_date>2026-08-27</current_date>")).toBe(true);
    expect(shouldSkipUserText("exit")).toBe(true);
    expect(shouldSkipUserText("exit\n")).toBe(true);
    expect(shouldSkipUserText("<tool_result>ok</tool_result>")).toBe(true);
  });

  test("keeps terse real prompts", () => {
    expect(shouldSkipUserText("tests?")).toBe(false);
    expect(shouldSkipUserText("exit the loop early when the queue is empty")).toBe(false);
  });
});
