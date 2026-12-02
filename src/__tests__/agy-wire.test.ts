import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AGY_RULE_MAX_BYTES,
  buildAgyLaunchArgs,
  chunkIdentity,
  findAgyBin,
  getAgyIdentityRulesStatus,
  getAgyRulesDir,
  getAgyHiveMcpCommand,
  registerAgyHiveMcp,
  wireAgy,
  writeAgyIdentityRules,
} from "../lib/agy-wire";

let originalHome: string | undefined;
let originalPath: string | undefined;
let originalOverride: string | undefined;
let scratch: string;
let binDir: string;

/** A big identity shaped like the real one: markdown sections, ~60 KB. */
function sampleIdentity(sections = 40): string {
  const parts: string[] = [];
  for (let s = 0; s < sections; s++) {
    parts.push(`# Section ${s} 🐝\n`);
    for (let l = 0; l < 20; l++) parts.push(`Line ${s}.${l}: honey ünïcödé the quick brown fox jumps over the lazy dog.\n`);
    parts.push("\n");
  }
  return parts.join("");
}

/**
 * Fake agy that keeps its MCP list in a file, so `mcp add` then `mcp list`
 * behaves like the real CLI. AGY_TEST_FAIL=list makes `mcp list` exit 1.
 */
async function installFakeAgy(): Promise<string> {
  const path = join(binDir, "agy");
  const state = join(scratch, "agy-mcp-state");
  await writeFile(path, `#!/bin/sh
if [ "$1" = "mcp" ] && [ "$2" = "list" ]; then
  [ "$AGY_TEST_FAIL" = "list" ] && exit 1
  if [ -s "${state}" ]; then echo "NAME  TYPE   STATUS   COMMAND/URL"; /bin/cat "${state}"; else echo "No MCP servers configured."; fi
  exit 0
fi
if [ "$1" = "mcp" ] && [ "$2" = "add" ]; then
  # agy mcp add updates in place; the fake keeps one row per name.
  if [ -s "${state}" ]; then /usr/bin/grep -v "^$3 " "${state}" > "${state}.tmp"; /bin/mv "${state}.tmp" "${state}"; fi
  echo "$3  stdio  enabled  $4" >> "${state}"
  exit 0
fi
if [ "$1" = "--version" ]; then echo "1.5.20"; exit 0; fi
exit 0
`);
  await chmod(path, 0o755);
  return path;
}

beforeEach(async () => {
  originalHome = process.env.HOME;
  originalPath = process.env.PATH;
  originalOverride = process.env.HIVE_AGY_BIN;
  scratch = await realpath(await mkdtemp(join(tmpdir(), "hive-agy-wire-")));
  binDir = join(scratch, "bin");
  await mkdir(binDir, { recursive: true });
  process.env.HOME = scratch;
  process.env.PATH = binDir;
  delete process.env.HIVE_AGY_BIN;
  delete process.env.AGY_TEST_FAIL;
});

afterEach(async () => {
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  if (originalPath !== undefined) process.env.PATH = originalPath;
  else delete process.env.PATH;
  if (originalOverride !== undefined) process.env.HIVE_AGY_BIN = originalOverride;
  else delete process.env.HIVE_AGY_BIN;
  delete process.env.AGY_TEST_FAIL;
  await rm(scratch, { recursive: true, force: true });
});

describe("chunkIdentity", () => {
  test("splits a 60 KB identity into chunks under the cap that rejoin byte-for-byte", () => {
    const identity = sampleIdentity();
    expect(Buffer.byteLength(identity)).toBeGreaterThan(50_000);

    const chunks = chunkIdentity(identity);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.join("")).toBe(identity);
    for (const chunk of chunks) {
      // Leave room for the rule frontmatter.
      expect(Buffer.byteLength(chunk)).toBeLessThan(AGY_RULE_MAX_BYTES);
    }
  });

  test("breaks between sections, not mid-section, when sections fit", () => {
    const chunks = chunkIdentity(sampleIdentity());
    for (const chunk of chunks.slice(1)) expect(chunk.startsWith("# Section")).toBe(true);
  });

  test("hard-splits a single line longer than the cap without splitting a multibyte character", () => {
    const line = "é🐝".repeat(10_000); // 60 KB, no newlines, 2- and 4-byte chars
    const chunks = chunkIdentity(line, 1_000);
    expect(chunks.join("")).toBe(line);
    for (const chunk of chunks) expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(1_000);
    for (const chunk of chunks) {
      // A lone surrogate would not survive a UTF-8 round trip.
      expect(Buffer.from(chunk, "utf-8").toString("utf-8")).toBe(chunk);
    }
  });

  test("small identity is one chunk", () => {
    expect(chunkIdentity("# Identity\nshort\n")).toEqual(["# Identity\nshort\n"]);
  });
});

describe("writeAgyIdentityRules", () => {
  test("writes numbered always_on rules under the cap", async () => {
    const result = await writeAgyIdentityRules(sampleIdentity());
    const files = (await readdir(getAgyRulesDir())).sort();

    expect(result.written).toBe(files.length);
    expect(files[0]).toBe("hive-identity-01.md");
    for (const name of files) {
      const content = await readFile(join(getAgyRulesDir(), name), "utf-8");
      expect(content.startsWith("---\ntrigger: always_on\n---\n")).toBe(true);
      expect(Buffer.byteLength(content)).toBeLessThanOrEqual(AGY_RULE_MAX_BYTES);
    }
  });

  test("second write with the same identity changes nothing", async () => {
    await writeAgyIdentityRules(sampleIdentity());
    const again = await writeAgyIdentityRules(sampleIdentity());
    expect(again).toEqual({ written: 0, unchanged: true });
  });

  test("shrinking identity removes stale higher-numbered files and keeps the user's own rules", async () => {
    await writeAgyIdentityRules(sampleIdentity(40));
    const userRule = join(getAgyRulesDir(), "my-rule.md");
    await writeFile(userRule, "---\ntrigger: always_on\n---\nmine\n");

    const result = await writeAgyIdentityRules(sampleIdentity(2));
    expect(result.unchanged).toBe(false);
    expect((await readdir(getAgyRulesDir())).sort()).toEqual(["hive-identity-01.md", "my-rule.md"]);
    expect(await readFile(userRule, "utf-8")).toBe("---\ntrigger: always_on\n---\nmine\n");
  });

  test("status reports missing, current, then stale", async () => {
    expect(await getAgyIdentityRulesStatus("x")).toEqual({ present: false, current: false, files: 0 });

    await writeAgyIdentityRules(sampleIdentity());
    expect((await getAgyIdentityRulesStatus(sampleIdentity())).current).toBe(true);
    expect((await getAgyIdentityRulesStatus(sampleIdentity(41))).current).toBe(false);
  });
});

describe("agy MCP registration", () => {
  test("adds hive once, then reports it already registered", async () => {
    const agy = await installFakeAgy();
    expect(getAgyHiveMcpCommand(agy)).toBeUndefined();

    expect(registerAgyHiveMcp(agy, "/x/hive-mcp")).toEqual({ added: true, alreadyRegistered: false });
    expect(getAgyHiveMcpCommand(agy)).toBe("/x/hive-mcp");
    expect(registerAgyHiveMcp(agy, "/x/hive-mcp")).toEqual({ added: false, alreadyRegistered: true });
  });

  test("repairs a hive registration that points at the wrong command", async () => {
    const agy = await installFakeAgy();
    registerAgyHiveMcp(agy, "/stale/hive-mcp");

    expect(registerAgyHiveMcp(agy, "/x/hive-mcp")).toEqual({ added: true, alreadyRegistered: false });
    expect(getAgyHiveMcpCommand(agy)).toBe("/x/hive-mcp");
  });

  test("a server merely prefixed with hive does not count", async () => {
    const agy = await installFakeAgy();
    await writeFile(join(scratch, "agy-mcp-state"), "hive-other  stdio  enabled  /bin/x\n");
    expect(getAgyHiveMcpCommand(agy)).toBeUndefined();
  });

  test("a failing `agy mcp list` is surfaced, not treated as absent", async () => {
    const agy = await installFakeAgy();
    process.env.AGY_TEST_FAIL = "list";
    expect(getAgyHiveMcpCommand(agy)).toBeNull();
    expect(() => registerAgyHiveMcp(agy, "/x/hive-mcp")).toThrow("agy mcp list");
  });
});

describe("wireAgy", () => {
  test("skips everything when agy is not installed", async () => {
    const result = await wireAgy({ identity: sampleIdentity(), mcpBinPath: "/x/hive-mcp" });
    expect(result.detected).toBe(false);
    expect(findAgyBin()).toBeNull();
  });

  test("writes rules and registers MCP when agy is installed", async () => {
    await installFakeAgy();
    const result = await wireAgy({ identity: sampleIdentity(), mcpBinPath: "/x/hive-mcp" });
    expect(result.detected).toBe(true);
    expect(result.mcpAdded).toBe(true);
    expect(result.rulesWritten).toBeGreaterThan(0);
    expect((await getAgyIdentityRulesStatus(sampleIdentity())).current).toBe(true);
  });
});

describe("buildAgyLaunchArgs", () => {
  test("no args stays empty (plain interactive session)", () => {
    expect(buildAgyLaunchArgs([])).toEqual([]);
  });

  test("loose prompt text becomes an interactive initial prompt", () => {
    expect(buildAgyLaunchArgs(["fix", "the", "bug"])).toEqual(["-i", "fix the bug"]);
  });

  test("options and their values stay options; the rest is the prompt", () => {
    expect(buildAgyLaunchArgs(["--model", "gemini-4-hydrogen-high", "fix it", "--sandbox"]))
      .toEqual(["--model", "gemini-4-hydrogen-high", "--sandbox", "-i", "fix it"]);
  });

  test("an explicit prompt option passes through untouched", () => {
    expect(buildAgyLaunchArgs(["-p", "summarize", "--output-format", "json"]))
      .toEqual(["-p", "summarize", "--output-format", "json"]);
  });

  test("subcommands pass through untouched", () => {
    expect(buildAgyLaunchArgs(["mcp", "list"])).toEqual(["mcp", "list"]);
    expect(buildAgyLaunchArgs(["models"])).toEqual(["models"]);
  });

  test("-- forces the remainder into the prompt", () => {
    expect(buildAgyLaunchArgs(["--", "--not-a-flag"])).toEqual(["-i", "--not-a-flag"]);
  });
});
