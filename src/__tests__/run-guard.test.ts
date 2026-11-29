import { describe, expect, test } from "bun:test";

import { ClaudeCallError } from "../lib/claude";
import { isRunStopped, RunGuard } from "../lib/run-guard";

const timeout = () => new ClaudeCallError("claude --print (m) timed out after 900000ms", "timeout");
const battery = () => "Now drawing from 'Battery Power'";
const ac = () => "Now drawing from 'AC Power'";

/** A step body that fails with `errs` in order, then returns "ok". */
function sequence(...errs: Array<Error | null>): { fn: () => Promise<string>; calls: () => number } {
  let n = 0;
  return {
    fn: async () => {
      const e = errs[n++];
      if (e) throw e;
      return "ok";
    },
    calls: () => n,
  };
}

describe("RunGuard on AC", () => {
  test("retries a timed-out step once", async () => {
    const g = new RunGuard({ powerSource: ac });
    const s = sequence(timeout(), null);
    expect(await g.step("B.a", s.fn)).toBe("ok");
    expect(s.calls()).toBe(2);
    expect(g.stop).toBeNull();
  });

  test("a step that times out twice fails alone", async () => {
    const g = new RunGuard({ powerSource: ac });
    const s = sequence(timeout(), timeout());
    await expect(g.step("B.a", s.fn)).rejects.toThrow(/timed out/);
    expect(s.calls()).toBe(2);
    expect(g.stop).toBeNull();
  });

  test("a success between timeouts keeps the run going", async () => {
    const g = new RunGuard({ powerSource: ac });
    await expect(g.step("B.a", sequence(timeout(), timeout()).fn)).rejects.toThrow();
    await g.step("B.b", sequence(null).fn);
    await expect(g.step("B.c", sequence(timeout(), timeout()).fn)).rejects.toThrow();
    expect(g.stop).toBeNull();
  });

  test("a second step timing out with no success between stops the run: 'calls stalled'", async () => {
    const g = new RunGuard({ powerSource: ac });
    await expect(g.step("B.a", sequence(timeout(), timeout()).fn)).rejects.toThrow();
    const b = sequence(timeout(), null);
    await expect(g.step("B.b", b.fn)).rejects.toThrow(/timed out/);
    expect(b.calls()).toBe(1);
    expect(g.stop?.headline).toBe("stopped: calls stalled");
    expect(g.stop?.detail).toContain("B.a, B.b");

    const after = sequence(null);
    const err = await g.step("C", after.fn).catch((e: unknown) => e);
    expect(isRunStopped(err)).toBe(true);
    expect(after.calls()).toBe(0);
  });

  test("with no power reading the same rule holds", async () => {
    const g = new RunGuard({ powerSource: () => null });
    await expect(g.step("B.a", sequence(timeout(), null).fn)).resolves.toBe("ok");
    expect(g.stop).toBeNull();
  });

  test("retry: false skips the retry", async () => {
    const g = new RunGuard({ powerSource: ac });
    const s = sequence(timeout(), null);
    await expect(g.step("X", s.fn, { retry: false })).rejects.toThrow();
    expect(s.calls()).toBe(1);
  });
});

describe("RunGuard on battery", () => {
  test("one timeout stops the run at once, with no retry: 'machine on battery / asleep'", async () => {
    const g = new RunGuard({ powerSource: battery });
    const s = sequence(timeout(), null);
    await expect(g.step("B.a", s.fn)).rejects.toThrow(/timed out/);
    expect(s.calls()).toBe(1);
    expect(g.stop?.kind).toBe("stalled");
    expect(g.stop?.headline).toBe("stopped: machine on battery / asleep");
    expect(g.stop?.detail).toContain("B.a timed out while the machine was on battery");
  });

  test("the last step of the night still names the stop (11-27: V.brief alone)", async () => {
    const g = new RunGuard({ powerSource: battery });
    await expect(g.step("V.brief", sequence(timeout()).fn)).rejects.toThrow();
    expect(g.stop?.headline).toBe("stopped: machine on battery / asleep");
  });

  test("calls that succeed on battery are untouched", async () => {
    const g = new RunGuard({ powerSource: battery });
    expect(await g.step("B.a", sequence(null).fn)).toBe("ok");
    expect(g.stop).toBeNull();
  });
});

describe("RunGuard, any power", () => {
  test("a usage limit stops at once", async () => {
    const g = new RunGuard({ powerSource: ac });
    const s = sequence(new ClaudeCallError("You've hit your weekly limit", "usage-limit"), null);
    await expect(g.step("B.a", s.fn)).rejects.toThrow(/weekly limit/);
    expect(s.calls()).toBe(1);
    expect(g.stop?.kind).toBe("usage-limit");
    expect(g.stop?.headline).toBe("stopped: usage limit reached");
  });

  test("other errors pass through untouched and do not count", async () => {
    const g = new RunGuard({ powerSource: battery });
    const s = sequence(new Error("Could not parse extractor output"), null);
    await expect(g.step("B.a", s.fn)).rejects.toThrow(/Could not parse/);
    expect(s.calls()).toBe(1);
    expect(g.stop).toBeNull();
  });
});
