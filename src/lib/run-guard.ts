// RunGuard — per-run failure policy for the nightly's model calls (TK-163).
//
// Every call is already deadline-bound (claude.ts withDeadline). The guard
// decides what a failure means for the rest of the run:
//
//   timeout, on AC     retry that step once. A single slow call is a blip.
//   timeout, battery   stop at once. On battery macOS sleeps between
//                      maintenance wakes, and every battery timeout on record
//                      was that sleep (Aug 10-12, Nov 20, Nov 23, Nov 27).
//   timeout, spreading two different steps time out with no success between
//                      them. That is the environment, not the input: a CLI or
//                      network stall. Stop the run's model calls.
//   usage-limit        the subscription quota is spent, so every later call
//                      fails in a second (Nov 21-22: six firings, ~26 failed
//                      calls each). Stop at once.
//
// A stopped run ends in minutes instead of hours and names why in plain words.
// Nothing it skips is lost: the resume manifest keeps what finished, and the
// next launchd firing picks up the rest.

import { spawnSync } from "node:child_process";

import { callErrorKind } from "./claude";

export interface RunStop {
  kind: "usage-limit" | "stalled";
  /** Plain words for the summary and the briefing, e.g. "stopped: usage limit reached". */
  headline: string;
  detail: string;
  at: string;
}

/** Thrown by a step that the guard refused to start because the run stopped. */
export class RunStoppedError extends Error {
  constructor(readonly stop: RunStop) {
    super(stop.headline);
    this.name = "RunStoppedError";
  }
}

export function isRunStopped(err: unknown): err is RunStoppedError {
  return err instanceof RunStoppedError;
}

/** `pmset -g batt`'s first line, e.g. "Now drawing from 'Battery Power'". Null
 * when pmset is missing (non-macOS) or fails. */
export function readPowerSource(): string | null {
  try {
    const r = spawnSync("pmset", ["-g", "batt"], { encoding: "utf-8", timeout: 5_000 });
    if (r.status !== 0) return null;
    return r.stdout.split("\n")[0]?.trim() || null;
  } catch {
    // intentional: power source is context for the stop message, never required
    return null;
  }
}

function onBattery(power: string | null): boolean {
  return !!power && /battery/i.test(power);
}

export interface RunGuardOptions {
  /** Testing seam. Defaults to readPowerSource. */
  powerSource?: () => string | null;
}

export class RunGuard {
  stop: RunStop | null = null;
  /** Steps that timed out since the last success. */
  private readonly timedOut = new Set<string>();
  private readonly powerSource: () => string | null;

  constructor(options: RunGuardOptions = {}) {
    this.powerSource = options.powerSource ?? readPowerSource;
  }

  /** Throw RunStoppedError if the run has stopped. */
  check(): void {
    if (this.stop) throw new RunStoppedError(this.stop);
  }

  /**
   * Run one step (one project's extraction, one verifier shard, one watch).
   * The step's own error always propagates, so the caller reports it as
   * before; the guard only adds the retry and the stop.
   */
  async step<T>(label: string, fn: () => Promise<T>, opts: { retry?: boolean } = {}): Promise<T> {
    const retry = opts.retry ?? true;
    for (let attempt = 1; ; attempt++) {
      this.check();
      try {
        const value = await fn();
        this.timedOut.clear();
        return value;
      } catch (err) {
        const kind = callErrorKind(err);
        if (kind === "usage-limit") {
          this.trip({
            kind: "usage-limit",
            headline: "stopped: usage limit reached",
            detail:
              `${label}: ${err instanceof Error ? err.message : String(err)}. ` +
              `Every later call would fail the same way; the next firing resumes once the limit resets.`,
          });
          throw err;
        }
        if (kind !== "timeout") throw err;
        this.timedOut.add(label);
        // On battery a timeout is the machine asleep, not the input: every
        // battery-power timeout on record (11-20, 11-23, 11-27) was sleep, and
        // 11-27's V timed out with only the brief to write. A retry would ride
        // the same sleep for another full deadline, so stop at once. That
        // also names the stop when the timed-out step is the last one left.
        const power = this.powerSource();
        if (onBattery(power) || this.timedOut.size >= 2) {
          this.trip(this.stallStop(power));
          throw err;
        }
        if (!retry || attempt >= 2) throw err;
        // One retry: fall through to the next loop iteration.
      }
    }
  }

  private trip(stop: Omit<RunStop, "at">): void {
    if (this.stop) return;
    this.stop = { ...stop, at: new Date().toISOString() };
  }

  private stallStop(power: string | null): Omit<RunStop, "at"> {
    const steps = [...this.timedOut].join(", ");
    if (onBattery(power)) {
      return {
        kind: "stalled",
        headline: "stopped: machine on battery / asleep",
        detail:
          `${steps} timed out while the machine was on battery (${power}). macOS sleeps on ` +
          `battery between maintenance wakes, and caffeinate holds the machine awake only on AC, ` +
          `so calls ride the sleep into their deadline. The next firing resumes; plug in for the run.`,
      };
    }
    return {
      kind: "stalled",
      headline: "stopped: calls stalled",
      detail:
        `Calls timed out on ${steps} with no success between` +
        (power ? ` (${power})` : "") +
        `. Input size does not explain two different steps timing out in a row; suspect the ` +
        `network or the claude CLI. The next firing resumes.`,
    };
  }
}
