import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";

/**
 * Antigravity CLI (`agy`) wiring.
 *
 * Identity: agy loads every `trigger: always_on` rule in
 * ~/.gemini/config/rules/ into every session, but cuts each rule file off at
 * 24 KB, silently. HIVE identity with a persona runs past that (23 KB
 * without one on 2026-11-30, and growing), so it is split into numbered rule
 * files under the cap. Verified against agy 1.5.20 on 2026-11-30: three ~19 KB
 * always_on rules all loaded end to end, while a single 65 KB
 * ~/.gemini/GEMINI.md was truncated.
 *
 * MCP: registered through `agy mcp add`, agy's own interface, rather than by
 * editing its config file.
 */

export const AGY_RULE_PREFIX = "hive-identity-";
/** agy's documented per-rule cap is 24 KB; stay well under it, frontmatter included. */
export const AGY_RULE_MAX_BYTES = 20_000;
const RULE_FRONTMATTER = "---\ntrigger: always_on\n---\n";
const SUBPROCESS_TIMEOUT_MS = 10_000;

export interface AgyWireResult {
  detected: boolean;
  rulesWritten: number;
  rulesUnchanged: boolean;
  mcpAdded: boolean;
  mcpAlreadyRegistered: boolean;
}

function findOnPath(name: string): string | null {
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (!entry) continue;
    const candidate = join(entry, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // intentional: keep searching; `which` semantics skip non-executables
    }
  }
  return null;
}

export function findAgyBin(): string | null {
  const override = process.env.HIVE_AGY_BIN;
  if (override && existsSync(override)) return override;
  return findOnPath("agy");
}

export function isAgyInstalled(): boolean {
  return findAgyBin() !== null;
}

export function getAgyRulesDir(): string {
  return join(process.env.HOME || "", ".gemini", "config", "rules");
}

/**
 * Split identity into chunks whose UTF-8 size, plus rule frontmatter, stays
 * under AGY_RULE_MAX_BYTES. Splits on line boundaries, preferring blank lines
 * so sections stay whole. A single line longer than the budget is hard-split.
 */
export function chunkIdentity(identity: string, maxBytes = AGY_RULE_MAX_BYTES): string[] {
  const budget = maxBytes - Buffer.byteLength(RULE_FRONTMATTER);
  const bytes = (s: string) => Buffer.byteLength(s);
  const chunks: string[] = [];
  let current = "";

  const flush = () => {
    if (current.length > 0) chunks.push(current);
    current = "";
  };

  // Paragraph units keep markdown sections together where possible.
  const paragraphs = identity.split(/(?<=\n\n)/);
  for (const para of paragraphs) {
    if (bytes(current) + bytes(para) <= budget) {
      current += para;
      continue;
    }
    flush();
    if (bytes(para) <= budget) {
      current = para;
      continue;
    }
    // Oversized paragraph: fall back to lines, then to raw slices.
    for (const line of para.split(/(?<=\n)/)) {
      if (bytes(current) + bytes(line) <= budget) {
        current += line;
        continue;
      }
      flush();
      let rest = line;
      while (bytes(rest) > budget) {
        let cut = Math.min(rest.length, budget);
        while (bytes(rest.slice(0, cut)) > budget) cut--;
        // Never split a surrogate pair (emoji and other astral characters).
        const prev = rest.charCodeAt(cut - 1);
        if (prev >= 0xd800 && prev <= 0xdbff) cut--;
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      current = rest;
    }
  }
  flush();
  return chunks;
}

function ruleFileName(index: number): string {
  return `${AGY_RULE_PREFIX}${String(index + 1).padStart(2, "0")}.md`;
}

function listHiveRuleFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith(AGY_RULE_PREFIX) && name.endsWith(".md"))
    .sort();
}

/**
 * Write identity as always_on rule files. Leaves files byte-identical when
 * nothing changed, and removes stale higher-numbered files when identity
 * shrinks. Touches only files with the HIVE prefix.
 */
export async function writeAgyIdentityRules(identity: string): Promise<{ written: number; unchanged: boolean }> {
  const dir = getAgyRulesDir();
  await mkdir(dir, { recursive: true });

  const wanted = chunkIdentity(identity).map((chunk, i) => ({
    name: ruleFileName(i),
    content: RULE_FRONTMATTER + chunk,
  }));
  const wantedNames = new Set(wanted.map((w) => w.name));

  let written = 0;
  for (const { name, content } of wanted) {
    const path = join(dir, name);
    if (existsSync(path) && (await readFile(path, "utf-8")) === content) continue;
    await writeFile(path, content);
    written++;
  }

  let removed = 0;
  for (const name of listHiveRuleFiles(dir)) {
    if (wantedNames.has(name)) continue;
    await rm(join(dir, name));
    removed++;
  }

  return { written, unchanged: written === 0 && removed === 0 };
}

export async function getAgyIdentityRulesStatus(identity: string): Promise<{ present: boolean; current: boolean; files: number }> {
  const dir = getAgyRulesDir();
  const files = listHiveRuleFiles(dir);
  if (files.length === 0) return { present: false, current: false, files: 0 };

  const expected = chunkIdentity(identity).map((chunk) => RULE_FRONTMATTER + chunk);
  if (expected.length !== files.length) return { present: true, current: false, files: files.length };
  for (let i = 0; i < files.length; i++) {
    if (files[i] !== ruleFileName(i)) return { present: true, current: false, files: files.length };
    if ((await readFile(join(dir, files[i]!), "utf-8")) !== expected[i]) {
      return { present: true, current: false, files: files.length };
    }
  }
  return { present: true, current: true, files: files.length };
}

function stripAnsi(value: string): string {
  return value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

/**
 * The command agy runs for the `hive` MCP server. `undefined` means not
 * registered; `null` means `agy mcp list` failed. agy 1.5.20 prints a table:
 * `NAME  TYPE  STATUS  COMMAND/URL`, then one row per server.
 */
export function getAgyHiveMcpCommand(agyBin: string): string | undefined | null {
  try {
    const result = spawnSync(agyBin, ["mcp", "list"], {
      env: process.env,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: SUBPROCESS_TIMEOUT_MS,
    });
    if (result.status !== 0 || result.error) return null;
    const output = stripAnsi(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    for (const line of output.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols[0] === "hive") return cols.slice(3).join(" ");
    }
    return undefined;
  } catch {
    return null;
  }
}

/**
 * Register HIVE MCP with agy, or repair a registration that points at the
 * wrong command. `agy mcp add` adds or updates, so one call covers both.
 */
export function registerAgyHiveMcp(agyBin: string, mcpBinPath: string): { added: boolean; alreadyRegistered: boolean } {
  const command = getAgyHiveMcpCommand(agyBin);
  if (command === null) throw new Error("`agy mcp list` failed");
  if (command === mcpBinPath) return { added: false, alreadyRegistered: true };

  const result = spawnSync(agyBin, ["mcp", "add", "hive", mcpBinPath], {
    env: process.env,
    stdio: "ignore",
    timeout: SUBPROCESS_TIMEOUT_MS,
  });
  if (result.status !== 0 || result.error) throw new Error("`agy mcp add hive` failed");
  return { added: true, alreadyRegistered: false };
}

// agy options that consume the next argument. Prompt-carrying options are
// listed separately: their presence means the caller already chose a mode.
const AGY_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "--add-dir", "--agent", "--conversation", "-r", "--resume", "--effort",
  "--input-format", "--json-schema", "--log-file", "--mode", "--model",
  "--output-format", "--print-timeout", "--project", "--settings",
]);
const AGY_PROMPT_OPTIONS: ReadonlySet<string> = new Set([
  "-p", "--print", "--prompt", "-i", "--prompt-interactive",
]);

/**
 * agy takes its initial prompt through -i (interactive) or -p (print), not
 * positionally. `hive -g "fix the bug"` should open an interactive session
 * with that prompt, so loose positional text becomes `-i <text>`. When the
 * caller passes a prompt option or a subcommand, args pass through untouched.
 */
const AGY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "acp", "agent", "agents", "changelog", "conversations", "help", "install",
  "mcp", "mic-serve", "models", "plugin", "plugins", "remote-control", "update",
]);

export function buildAgyLaunchArgs(args: string[]): string[] {
  if (args[0] !== undefined && AGY_SUBCOMMANDS.has(args[0])) return [...args];
  if (args.some((arg) => AGY_PROMPT_OPTIONS.has(arg) || [...AGY_PROMPT_OPTIONS].some((o) => o.startsWith("--") && arg.startsWith(`${o}=`)))) {
    return [...args];
  }

  const options: string[] = [];
  const promptParts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      promptParts.push(...args.slice(i + 1));
      break;
    }
    if (AGY_OPTIONS_WITH_VALUE.has(arg)) {
      options.push(arg);
      if (args[i + 1] !== undefined) options.push(args[++i]!);
      continue;
    }
    if (arg.startsWith("-")) {
      options.push(arg);
      continue;
    }
    promptParts.push(arg);
  }

  const prompt = promptParts.join(" ").trim();
  return prompt ? [...options, "-i", prompt] : options;
}

export async function wireAgy(opts: { mcpBinPath: string; identity: string }): Promise<AgyWireResult> {
  const result: AgyWireResult = {
    detected: false,
    rulesWritten: 0,
    rulesUnchanged: false,
    mcpAdded: false,
    mcpAlreadyRegistered: false,
  };

  const agyBin = findAgyBin();
  if (!agyBin) return result;
  result.detected = true;

  const rules = await writeAgyIdentityRules(opts.identity);
  result.rulesWritten = rules.written;
  result.rulesUnchanged = rules.unchanged;

  const mcp = registerAgyHiveMcp(agyBin, opts.mcpBinPath);
  result.mcpAdded = mcp.added;
  result.mcpAlreadyRegistered = mcp.alreadyRegistered;

  return result;
}
