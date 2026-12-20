import { afterAll, beforeAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Point HOME at an empty temp dir for the calling test file. Transcript
 * discovery reads ~/.claude/projects and ~/.codex/sessions, so a test that
 * builds a condition report would otherwise scan this machine's real sessions
 * and time out (TK-159).
 */
export function isolateHome(): void {
  let saved: string | undefined;
  let home = "";
  beforeAll(async () => {
    saved = process.env.HOME;
    home = await mkdtemp(join(tmpdir(), "hive-test-home-"));
    process.env.HOME = home;
  });
  afterAll(async () => {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
    await rm(home, { recursive: true, force: true });
  });
}
