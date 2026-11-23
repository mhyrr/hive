import { describe, expect, test } from "bun:test";

import { formatNightlySummary } from "../lib/nightly-summary";
import type { NightlyResult, PassReport } from "../lib/orchestrator";

const ok = (pass: string, detail?: string): PassReport => ({ pass, status: "complete", detail });
const bad = (pass: string): PassReport => ({ pass, status: "failed", error: "x" });
const skip = (pass: string, detail: string): PassReport => ({ pass, status: "skipped", detail });

function result(over: Partial<NightlyResult["passes"]>, rest: Partial<NightlyResult> = {}): NightlyResult {
  return {
    date: "2026-11-23",
    dryRun: false,
    trivial: false,
    trivialReason: null,
    startedAt: "",
    finishedAt: "",
    totalDurationMs: 0,
    artifactsDir: "",
    briefingPath: null,
    errors: [],
    stopped: null,
    candidateCounts: { bByProject: {}, c: 0 },
    decisionCounts: { accept: 0, supersede: 0, merge: 0, reject: 0 },
    passes: {
      A: ok("A"),
      B: [],
      C: ok("C"),
      V: ok("V"),
      F: ok("F", "+28 ~1 ⊕7 ✗24"),
      P: ok("P"),
      dashboard: ok("dashboard"),
      TA: [],
      TB: [],
      TC: [],
      W: [],
      ...over,
    },
    ...rest,
  };
}

describe("formatNightlySummary", () => {
  test("a run with some failures still says canon applied, and which passes succeeded", () => {
    // The 2026-11-20 08:30 shape: three B projects timed out, V and F still landed.
    const lines = formatNightlySummary(
      result({
        B: [ok("B.cryptics"), bad("B.comb"), bad("B.contentdash"), bad("B.hive"), ok("B.instadash")],
        W: [ok("W.hive"), bad("W.arete"), ok("W.comb")],
      }),
    );
    expect(lines).toEqual([
      "Succeeded: A, C, V, F, P, dashboard, B (2 of 5), W (2 of 3)",
      "Failed: B.comb, B.contentdash, B.hive, W.arete",
      "Canon: applied (+28 ~1 ⊕7 ✗24)",
    ]);
  });

  test("a stopped run names the stop and says canon was not applied", () => {
    const stop = "stopped: machine asleep on battery";
    const lines = formatNightlySummary(
      result(
        {
          B: [ok("B.comb"), bad("B.contentdash"), bad("B.hive"), skip("B.seodash", stop)],
          C: skip("C", stop),
          V: skip("V", stop),
          F: skip("F", "verify did not run; nothing to apply"),
          P: skip("P", "apply failed"),
          dashboard: skip("dashboard", "verify did not run"),
          W: [skip("W", stop)],
        },
        { stopped: { kind: "stalled", headline: stop, detail: "Calls timed out on B.contentdash, B.hive.", at: "" } },
      ),
    );
    expect(lines).toEqual([
      "Succeeded: A, B (1 of 3)",
      "Failed: B.contentdash, B.hive",
      "Canon: not applied (verify did not run; nothing to apply)",
      "Stopped: machine asleep on battery — Calls timed out on B.contentdash, B.hive.",
    ]);
  });

  test("a resumed date says canon was applied earlier", () => {
    const lines = formatNightlySummary(result({ F: skip("F", "resumed — fact track already applied at T") }));
    expect(lines[2]).toBe("Canon: resumed — fact track already applied at T");
  });
});
