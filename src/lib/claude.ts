// Claude Code subprocess driver — invokes the user's `claude` CLI in
// `--print --output-format json` mode for one-shot text completions.
//
// HIVE rides on Claude Code: the subscription harness is the API. Pi (and
// direct Anthropic SDK) are intentionally NOT used here. Pi remains for the
// `hive -3` interactive path only.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ModelTextCompletion } from "./model";
import { BATCH_PROVIDER, completeBatchText, nightlyTransport } from "./anthropic-batch";

export type { ModelTextCompletion };

/** Levels `claude --effort` accepts (an unknown value is ignored with a warning). */
export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeTextCompletion extends ModelTextCompletion {
  /** "anthropic-batch" when HIVE_NIGHTLY_TRANSPORT=batch sent the call (TK-168). */
  provider: "anthropic" | typeof BATCH_PROVIDER;
}

interface ClaudeJsonEnvelope {
  type: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  api_error_status?: string | null;
  duration_ms?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    /** TTL split of cache_creation_input_tokens. `claude --print` writes 1h entries. */
    cache_creation?: {
      ephemeral_5m_input_tokens?: number;
      ephemeral_1h_input_tokens?: number;
    };
  };
  modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number }>;
}

function resolveClaudeBin(): string {
  if (process.env.HIVE_CLAUDE_BIN) return process.env.HIVE_CLAUDE_BIN;
  const fallback = join(process.env.HOME || "", ".local", "bin", "claude");
  if (existsSync(fallback)) return fallback;
  return "claude";
}

/** What went wrong with a `claude --print` call, for callers that decide
 * whether to retry, skip, or stop the run (orchestrator RunGuard).
 *   timeout      — the in-process deadline fired (withDeadline)
 *   usage-limit  — the subscription quota is spent; every later call fails too
 *   exit         — the CLI exited non-zero for another reason
 *   envelope     — exit 0 but an error, non-JSON or empty envelope */
export type ClaudeCallErrorKind = "timeout" | "usage-limit" | "exit" | "envelope";

export class ClaudeCallError extends Error {
  constructor(
    message: string,
    readonly kind: ClaudeCallErrorKind,
  ) {
    super(message);
    this.name = "ClaudeCallError";
  }
}

// The CLI's text when the subscription quota is spent, observed 2026-11-21:
// "You've hit your weekly limit · resets 2pm (America/New_York) · out of usage
// credits" (apiError usage_limit_reached, HTTP 429). Match the family, not the
// exact wording: weekly, session and 5-hour limits share the shape.
const USAGE_LIMIT_RE = /hit your [\w -]*limit|usage limit|out of usage credits|usage_limit_reached/i;

/** The kind of a failed call. Injected test callers and older code throw plain
 * Errors, so a timeout is also recognised by withDeadline's message. */
export function callErrorKind(err: unknown): ClaudeCallErrorKind | null {
  if (err instanceof ClaudeCallError) return err.kind;
  const msg = err instanceof Error ? err.message : String(err);
  if (/ timed out after \d+ms/.test(msg)) return "timeout";
  if (USAGE_LIMIT_RE.test(msg)) return "usage-limit";
  return null;
}

/** Read an envelope from stdout when there is one. A failed call still prints
 * its JSON envelope, and `result` carries the reason — the only place the
 * usage-limit message appears. */
function parseEnvelope(stdout: string): ClaudeJsonEnvelope | null {
  try {
    const v = JSON.parse(stdout) as unknown;
    return v && typeof v === "object" ? (v as ClaudeJsonEnvelope) : null;
  } catch {
    // intentional: not JSON — the caller reports raw stdout instead
    return null;
  }
}

function envelopeErrorKind(envelope: ClaudeJsonEnvelope): ClaudeCallErrorKind | null {
  return USAGE_LIMIT_RE.test(envelope.result ?? "") ? "usage-limit" : null;
}

interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function spawnClaude(
  bin: string,
  args: string[],
  stdinPayload: string,
  signal?: AbortSignal,
  extraEnv: Record<string, string> = {},
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      // Force OAuth/subscription path. ANTHROPIC_API_KEY would route through
      // the paid API and bypass the harness entirely.
      //
      // HIVE_IDENTITY_IN_PROMPT=1 suppresses the SessionStart identity hook for
      // this one-shot extraction subprocess. Without it the hook injects the
      // full ~63KB HIVE/Maya identity, so a cheap extractor runs *as Maya* —
      // verbose, slow, and off-task (observed: a Haiku classify ballooning to
      // 9k output tokens / 159s). Extraction passes carry their own system
      // prompt and disallow tools; they must not inherit the interactive persona.
      env: { ...process.env, ANTHROPIC_API_KEY: undefined, HIVE_IDENTITY_IN_PROMPT: "1", ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf-8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf-8")));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ stdout, stderr, exitCode: code ?? 1 }),
    );

    if (signal) {
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        child.kill("SIGTERM");
        // Escalate if the child ignores SIGTERM, so an aborted call always
        // settles via 'close' instead of leaving the promise pending forever.
        // Give the child a grace period before the hard stop.
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // intentional: process already gone
          }
        }, 3000);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.on("close", () => {
        if (killTimer) clearTimeout(killTimer);
        signal.removeEventListener("abort", onAbort);
      });
    }

    child.stdin.write(stdinPayload);
    child.stdin.end();
  });
}

/** Default in-process deadline for a one-shot nightly `claude --print` call.
 *
 * The nightly pipeline runs as a detached launchd LaunchAgent at 2am. In that
 * no-GUI context `claude --print` stalls on OAuth/Keychain credential access —
 * calls have been observed hanging for 1-2+ hours while exchanging *zero*
 * tokens, then either squeaking through or being killed by claude's own ~6-min
 * request cap. That cap does not reliably fire, so HIVE bounds every nightly
 * call itself. Override with HIVE_NIGHTLY_CALL_TIMEOUT_MS.
 *
 * 15 minutes (TK-135): Fable-class models at higher effort legitimately run
 * many minutes on a synthesis pass — a 6-minute bound false-kills real work.
 * nightly.sh's whole-pipeline cap needs a GNU timeout binary that macOS does
 * not ship, so stall damage is bounded by the orchestrator's RunGuard: it
 * stops the run's model calls once timeouts look environmental (TK-163). */
export function nightlyCallTimeoutMs(): number {
  const raw = Number(process.env.HIVE_NIGHTLY_CALL_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : defaultCallTimeoutMs();
}

/** Per-call deadline when nothing overrides it. A batch call waits in the
 * Message Batches queue ("most batches complete within 1 hour", up to 24h), so
 * the 15-minute `claude --print` bound would cancel healthy batches. */
export function defaultCallTimeoutMs(): number {
  return nightlyTransport() === "batch" ? 3 * 3_600_000 : 900_000;
}

/** Deadline for a taste-track call (TA/TB/TC/TR). Override with
 * HIVE_TASTE_CALL_TIMEOUT_MS; otherwise the transport's default (3h in batch
 * mode, 15 minutes for `claude --print`). */
export function tasteCallTimeoutMs(): number {
  const raw = Number(process.env.HIVE_TASTE_CALL_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : defaultCallTimeoutMs();
}

/** Race `run` against a deadline. On timeout: abort the signal (so a spawned
 * child gets killed) AND reject immediately with a clear timeout error rather
 * than waiting on the child's SIGTERM→close round-trip. If the deadline wins,
 * `run`'s later settlement is swallowed so it can't surface as an unhandled
 * rejection. */
export async function withDeadline<T>(
  ms: number,
  label: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject FIRST so the deadline's own error wins the race, THEN abort as
      // cleanup. Aborting first lets `run`'s abort-triggered rejection (which
      // can settle synchronously) beat the timeout message to the race.
      reject(new ClaudeCallError(`${label} timed out after ${ms}ms`, "timeout"));
      ctrl.abort();
    }, ms);
  });
  const work = run(ctrl.signal);
  // If the deadline wins, `work` settles later with no listener on this chain —
  // swallow it. (When `work` wins, Promise.race still rethrows its rejection.)
  work.catch(() => {});
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** `completeClaudeText` wrapped in the nightly deadline. The nightly pipeline's
 * callers use this so a stalled extraction/verification fails fast and visibly
 * (in minutes) instead of eating hours of wall-clock. */
export function completeClaudeTextBounded(
  input: {
    modelId: string;
    systemPrompt: string;
    userContent: string;
    effort?: ClaudeEffort;
    promptCacheOff?: boolean;
    disableThinking?: boolean;
  },
  timeoutMs: number = nightlyCallTimeoutMs(),
): Promise<ClaudeTextCompletion> {
  return withDeadline(timeoutMs, `claude --print (${input.modelId})`, (signal) =>
    completeClaudeText({
      modelId: input.modelId,
      systemPrompt: input.systemPrompt,
      userContent: input.userContent,
      effort: input.effort,
      promptCacheOff: input.promptCacheOff,
      disableThinking: input.disableThinking,
      signal,
    }),
  );
}

export async function completeClaudeText(input: {
  modelId: string;
  systemPrompt: string;
  userContent: string;
  signal?: AbortSignal;
  /** Override the user's global `alwaysThinkingEnabled` for this one-shot call.
   * For the cheap Haiku classifier, where thinking only adds latency and hidden
   * output tokens. Judgment routes keep adaptive thinking and set `effort`
   * instead — Claude Opus 5.5 and Fable 5.1 reject disabled thinking outright.
   * Default: inherit the user's setting. */
  disableThinking?: boolean;
  /** `--effort` for this call. Unset inherits the user's effortLevel. */
  effort?: ClaudeEffort;
  /** Send no `cache_control` (DISABLE_PROMPT_CACHING=1), so every input token
   * bills once at base. Otherwise Claude Code writes the whole prompt to the
   * 1-hour cache at 2× base, and a one-shot call never reads it back. The
   * measurement is in nightlyPromptCacheOff(), nightly-config.ts. */
  promptCacheOff?: boolean;
}): Promise<ClaudeTextCompletion> {
  if (nightlyTransport() === "batch") {
    const done = await completeBatchText({
      modelId: input.modelId,
      systemPrompt: input.systemPrompt,
      userContent: input.userContent,
      effort: input.effort,
      signal: input.signal,
    });
    return { ...done, provider: BATCH_PROVIDER };
  }

  const bin = resolveClaudeBin();
  const startedAt = Date.now();

  // Tools are forbidden for one-shot extraction. We pass the entire context in
  // the user message; the model must reason from it, not go fetch files.
  //
  // A denylist of built-ins is not enough: in a repo with project MCP servers
  // and skill injection, the model could still reach for `mcp__*`, `Skill`, or
  // `ToolSearch`, emit a tool_use, and trip `--max-turns 1` with
  // `error_max_turns` (observed: a 27-window Haiku classify failing this way).
  // Lock it down to ZERO tools instead:
  //   --tools ""            disables every built-in tool (per claude --help)
  //   --strict-mcp-config   with no --mcp-config, loads zero MCP servers
  // Now the model can only produce text, so a stray tool_use is impossible.
  const args = [
    "--print",
    "--output-format", "json",
    "--model", input.modelId,
    "--system-prompt", input.systemPrompt,
    "--tools", "",
    "--strict-mcp-config",
    "--max-turns", "1",
    "--permission-mode", "bypassPermissions",
  ];

  // Suppress extended thinking when asked. The user's global
  // `alwaysThinkingEnabled` otherwise applies to every spawned `claude --print`,
  // burning thousands of hidden reasoning tokens (and ~60-90s) before a tiny
  // extraction answer. `--settings` merges on top of the user config.
  if (input.disableThinking) {
    args.push("--settings", JSON.stringify({ alwaysThinkingEnabled: false }));
  }
  if (input.effort) args.push("--effort", input.effort);

  // Pass the user prompt over stdin to avoid argv length limits and any
  // shell-quoting traps for prompts containing newlines, quotes, or markdown.
  const { stdout, stderr, exitCode } = await spawnClaude(
    bin,
    args,
    input.userContent,
    input.signal,
    input.promptCacheOff ? { DISABLE_PROMPT_CACHING: "1" } : {},
  );

  const envelope = parseEnvelope(stdout);

  if (exitCode !== 0) {
    // A failed call still prints its envelope, and `result` names the reason.
    // The first 400 chars of raw stdout are the usage block, which hid a
    // two-day quota outage behind "exited 1" (TK-163).
    if (envelope?.result) {
      throw new ClaudeCallError(
        `claude --print exited ${exitCode}: ${envelope.result.slice(0, 300)} ` +
          `(api_error_status=${envelope.api_error_status ?? "n/a"})`,
        envelopeErrorKind(envelope) ?? "exit",
      );
    }
    throw new ClaudeCallError(
      `claude --print exited ${exitCode}.\nstderr: ${stderr.slice(0, 400)}\nstdout: ${stdout.slice(0, 400)}`,
      USAGE_LIMIT_RE.test(stderr) ? "usage-limit" : "exit",
    );
  }

  if (!envelope) {
    throw new ClaudeCallError(
      `claude --print output was not JSON. First 400 chars: ${stdout.slice(0, 400)}`,
      "envelope",
    );
  }

  if (envelope.is_error || envelope.subtype !== "success") {
    throw new ClaudeCallError(
      `claude --print returned error envelope (subtype=${envelope.subtype}, api_error_status=${envelope.api_error_status ?? "n/a"}). result: ${envelope.result?.slice(0, 200) ?? "(none)"}`,
      envelopeErrorKind(envelope) ?? "envelope",
    );
  }

  // TK-136: a success envelope carrying no text is not a valid completion.
  // HIVE rides the CLI, so it never sees a `stop_reason` — Claude Code owns
  // refusal detection and its own fallback/continuation retries internally. What
  // reaches us when that chain comes up empty is exactly this: subtype=success,
  // result="". Returning "" lets it read downstream as "the model found nothing"
  // — Pass B then reports `0 candidate(s), 0 rejected`, indistinguishable from a
  // genuinely quiet day. Fail loudly instead; a declined call is not an empty one.
  const text = envelope.result ?? "";
  if (text.trim() === "") {
    throw new ClaudeCallError(
      `claude --print returned an empty result (model=${input.modelId}, subtype=${envelope.subtype}). ` +
        `Treat as a declined or dropped completion, not an empty extraction.`,
      "envelope",
    );
  }
  // `input_tokens` is only the uncached slice of the prompt. The CLI's prompt
  // cache carries nearly all of a system-prompt-plus-canon call, so the raw
  // field reads 2–8 tokens and the nightly cost log under-reports by the whole
  // canon. Report the full context size; keep the cache split for pricing.
  const u = envelope.usage;
  const uncachedTokens = u?.input_tokens ?? null;
  const cacheCreationTokens = u?.cache_creation_input_tokens ?? 0;
  const cacheReadTokens = u?.cache_read_input_tokens ?? 0;
  // A 1-hour cache write bills at 2× base input, a 5-minute one at 1.25×.
  const cacheCreation1hTokens = u?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const inputTokens =
    uncachedTokens === null ? null : uncachedTokens + cacheCreationTokens + cacheReadTokens;
  const outputTokens = u?.output_tokens ?? null;

  return {
    provider: "anthropic",
    model: input.modelId,
    text,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheCreation1hTokens,
    totalTokens:
      inputTokens !== null && outputTokens !== null
        ? inputTokens + outputTokens
        : null,
    durationMs: Date.now() - startedAt,
  };
}
