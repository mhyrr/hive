// TK-163: a prose answer from an extractor gets one JSON-only re-ask, then
// fails only the calling project.

import { describe, expect, test } from "bun:test";

import {
  callProjectExtractor,
  completeJsonArray,
  ExtractionParseError,
  JSON_ONLY_REASK,
  type ModelCaller,
} from "../lib/extract";

// The cryptics answer that failed the 2026-11-20 run, first 200 chars as logged.
const PROSE =
  "The events of this letter — Gianfrancesco Gonzaga's dealings with the Venetian envoys — " +
  "suggest a pattern worth recording, though none of it rises to a durable project fact.";

function replying(...texts: string[]): { caller: ModelCaller; prompts: string[] } {
  const prompts: string[] = [];
  const caller: ModelCaller = async (input) => {
    prompts.push(input.userContent);
    const text = texts[prompts.length - 1] ?? "[]";
    return {
      provider: "anthropic",
      model: input.modelId,
      text,
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      durationMs: 5,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };
  };
  return { caller, prompts };
}

const INPUT = { provider: "anthropic", modelId: "m", systemPrompt: "s", userContent: "u" };

describe("completeJsonArray", () => {
  test("a JSON answer is used as is, with one call", async () => {
    const { caller, prompts } = replying('[{"a":1}]');
    const { parsed } = await completeJsonArray(caller, INPUT);
    expect(parsed).toEqual([{ a: 1 }]);
    expect(prompts).toHaveLength(1);
  });

  test("a prose answer gets one JSON-only re-ask, and usage sums both calls", async () => {
    const { caller, prompts } = replying(PROSE, "[]");
    const { parsed, response } = await completeJsonArray(caller, INPUT);
    expect(parsed).toEqual([]);
    expect(prompts).toEqual(["u", "u" + JSON_ONLY_REASK]);
    expect(response.inputTokens).toBe(200);
    expect(response.outputTokens).toBe(20);
    expect(response.durationMs).toBe(10);
  });

  test("prose twice throws ExtractionParseError naming the re-ask", async () => {
    const { caller, prompts } = replying(PROSE, PROSE);
    const err = await completeJsonArray(caller, INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtractionParseError);
    expect((err as Error).message).toContain("after one JSON-only re-ask");
    expect(prompts).toHaveLength(2);
  });

  test("a call error is not re-asked", async () => {
    let calls = 0;
    const caller: ModelCaller = async () => {
      calls++;
      throw new Error("claude --print (m) timed out after 900000ms");
    };
    await expect(completeJsonArray(caller, INPUT)).rejects.toThrow(/timed out/);
    expect(calls).toBe(1);
  });
});

describe("Pass B extractor", () => {
  test("recovers from a prose answer through the re-ask", async () => {
    const { caller } = replying(
      PROSE,
      JSON.stringify([{ type: "fact", content: "Letters are dated in the Venetian style", tags: [], provenance: "x" }]),
    );
    const res = await callProjectExtractor("s", "u", caller);
    expect(res.candidates).toHaveLength(1);
  });
});
