// TK-163: a failed `claude --print` must say why it failed, and say it in a
// form the orchestrator's RunGuard can act on.
//
// fixtures/claude-envelopes/usage-limit-weekly.json is reconstructed, not a
// raw capture. Its usage block, stop_reason and session_id are the logged
// stdout of the 2026-11-22 Pass B call (nightly.log printed the first 400
// chars). The `result` text and the 429 come from that session's transcript,
// where the CLI recorded apiError usage_limit_reached.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ClaudeCallError, callErrorKind, completeClaudeText, withDeadline } from "../lib/claude";

const FIXTURES = join(import.meta.dir, "fixtures", "claude-envelopes");

let dir: string;
let savedBin: string | undefined;

beforeAll(async () => {
  dir = realpathSync(await mkdtemp(join(tmpdir(), "hive-claude-errors-")));
  // A stand-in `claude`: drain stdin, print $HIVE_TEST_ENVELOPE, exit $HIVE_TEST_EXIT.
  const bin = join(dir, "claude");
  await Bun.write(
    bin,
    '#!/bin/sh\ncat > /dev/null\n[ -n "$HIVE_TEST_ENVELOPE" ] && cat "$HIVE_TEST_ENVELOPE"\n' +
      '[ -n "$HIVE_TEST_STDERR" ] && echo "$HIVE_TEST_STDERR" >&2\nexit "${HIVE_TEST_EXIT:-0}"\n',
  );
  await chmod(bin, 0o755);
  savedBin = process.env.HIVE_CLAUDE_BIN;
  process.env.HIVE_CLAUDE_BIN = bin;
});

afterAll(async () => {
  if (savedBin === undefined) delete process.env.HIVE_CLAUDE_BIN;
  else process.env.HIVE_CLAUDE_BIN = savedBin;
  for (const k of ["HIVE_TEST_ENVELOPE", "HIVE_TEST_EXIT", "HIVE_TEST_STDERR"]) delete process.env[k];
  await rm(dir, { recursive: true, force: true });
});

async function failWith(env: { envelope?: string; exit: number; stderr?: string }): Promise<unknown> {
  process.env.HIVE_TEST_ENVELOPE = env.envelope ?? "";
  process.env.HIVE_TEST_EXIT = String(env.exit);
  process.env.HIVE_TEST_STDERR = env.stderr ?? "";
  try {
    await completeClaudeText({ modelId: "claude-sonnet-5-5", systemPrompt: "s", userContent: "u" });
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

describe("claude --print failure reasons", () => {
  test("exit 1 with a usage-limit envelope names the limit and is kind usage-limit", async () => {
    const err = await failWith({ envelope: join(FIXTURES, "usage-limit-weekly.json"), exit: 1 });
    expect(err).toBeInstanceOf(ClaudeCallError);
    expect((err as ClaudeCallError).kind).toBe("usage-limit");
    // The reason is in the message, not 400 chars of usage block.
    expect((err as Error).message).toContain("You've hit your weekly limit");
    expect((err as Error).message).toContain("api_error_status=429");
    expect((err as Error).message).not.toContain("output_tokens_details");
  });

  test("exit 0 with an is_error usage-limit envelope is also kind usage-limit", async () => {
    const err = await failWith({ envelope: join(FIXTURES, "usage-limit-weekly.json"), exit: 0 });
    expect(callErrorKind(err)).toBe("usage-limit");
  });

  test("exit 1 with no envelope keeps stderr and is kind exit", async () => {
    const err = await failWith({ exit: 1, stderr: "boom" });
    expect(callErrorKind(err)).toBe("exit");
    expect((err as Error).message).toContain("stderr: boom");
  });

  test("a deadline is kind timeout", async () => {
    const err = await withDeadline(10, "claude --print (x)", (signal) =>
      new Promise((_r, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
    ).catch((e: unknown) => e);
    expect(callErrorKind(err)).toBe("timeout");
  });

  test("plain Errors from injected callers classify by message", () => {
    expect(callErrorKind(new Error("claude --print (m) timed out after 900000ms"))).toBe("timeout");
    expect(callErrorKind(new Error("You've hit your weekly limit"))).toBe("usage-limit");
    expect(callErrorKind(new Error("Could not parse extractor output"))).toBeNull();
  });
});
