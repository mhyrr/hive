import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Buffer } from "node:buffer";

import { attachCommand } from "./commands/attach";
import { contextCommand } from "./commands/context";
import { councilCommand } from "./commands/council";
import { dashboardCommand } from "./commands/dashboard";
import { doctorCommand } from "./commands/doctor";
import { goalCommand } from "./commands/goal";
import { identityCommand } from "./commands/identity";
import { inboxCommand } from "./commands/inbox";
import { initCommand } from "./commands/init";
import { memoryCommand } from "./commands/memory";
import { nextCommand } from "./commands/next";
import { tasteCommand } from "./commands/taste";
import { projectCommand } from "./commands/project";
import { stackCommand } from "./commands/stack";
import { ticketCommand, ticketsCommand } from "./commands/ticket";
import { UsageError } from "./lib/errors";
import { resolveHarness, type ClaudeMode, type Harness } from "./lib/harness";
import { buildAgyLaunchArgs, findAgyBin, writeAgyIdentityRules } from "./lib/agy-wire";
import { writeCodexAgentsMd } from "./lib/codex-wire";
import { approveCursorHiveMcp, buildCursorLaunchArgs, findCursorBin } from "./lib/cursor-wire";
import { getIdentityName, assembleIdentity } from "./lib/identity";
import { findPiBin } from "./lib/pi-wire";

const hiveCommands: Record<string, (args: string[]) => Promise<void>> = {
  init: initCommand,
  attach: attachCommand,
  doctor: doctorCommand,
  context: contextCommand,
  prompts: contextCommand,
  project: projectCommand,
  stack: stackCommand,
  council: councilCommand,
  memory: memoryCommand,
  next: nextCommand,
  taste: tasteCommand,
  ticket: ticketCommand,
  tickets: ticketsCommand,
  goal: goalCommand,
  identity: identityCommand,
  inbox: inboxCommand,
  dashboard: dashboardCommand,
};

// Unknown words are valid interactive prompts, so retired command names need
// an explicit tombstone. Otherwise `hive dispatch ...` would quietly launch an
// agent conversation and look like a half-working command.
const retiredCommands = new Set(["campaign", "dispatch", "heartbeat", "ps", "kill", "watch"]);

function getUsage(): string {
  const name = getIdentityName();
  return `Usage: hive [command] [args]

When called with a HIVE command, runs that command directly.
When called with anything else (or no args), launches an interactive harness as ${name}.

HIVE Commands:
  init                       Set up ~/.hive and register MCP server
  doctor                     Validate installation health
  context                    Audit session-start context size vs budgets (alias: prompts)
  project add <name> <path>  Register a project (--bootstrap to scan)
  project bootstrap [name]   Scan repo and seed candidate facts
  stack list|install|sync    Manage language/framework skill stacks
  council "<question>"       Multi-model council deliberation
  memory [view|fact|...]     View or add project memory
  memory search <query>      Search memory (--top-k N, --logs; see: hive memory --help)
  next                       Show Act recommendations (one per project)
  taste status|review|...    Taste store: status, review, reject, admit, relink,
                             consolidate, extract (see: hive taste --help)
  tickets                    Open tickets for the project you're standing in
  ticket [create|list|...]   Project ticket tracker
  goal "<rough goal>"        Decompose a rough goal into epic + child tickets
  identity emit              Print canonical identity prefix (used by SessionStart hook)
  identity candidates        List pending IDENTITY.md/SELF.md candidates (approve|decline <id>)
  inbox                      Show project inbox (clear with: inbox clear)
  dashboard [build|open]     Build or open the Morning Edition dashboard
  attach <agent>             Attach this terminal to a comb agent, in its directory

${name} (default: Claude Code with identity):
  hive                       Interactive ${name} session
  hive "fix the auth bug"    ${name} with a prompt
  hive --agent <name>        ${name} as a specific Claude Code agent
  hive [any claude flags]    Passed through to claude with identity

Claude Code identity modes:
  (default)                  Append HIVE identity after Claude Code's base prompt (OAuth)
  hive --owned [prompt]      Replace base prompt with HIVE identity; keep hooks/MCP/OAuth
  hive --bare [prompt]       Full --bare; HIVE owns prompt, MCP rewired explicitly.
                             Requires ANTHROPIC_API_KEY (no subscription OAuth in --bare).
  HIVE_CLAUDE_MODE=owned     Set --owned via env
  HIVE_CLAUDE_MODE=bare      Set --bare via env

Alt harness:
  hive -3 [prompt]          Route through Pi CLI (Pi owns provider/model selection)
  hive -x [prompt]           Route through Codex CLI (ChatGPT subscription)
  hive -a [prompt]           Route through Cursor CLI (Cursor subscription)
  hive -g [prompt]           Route through Antigravity CLI (agy owns model selection)
  HIVE_HARNESS=pi hive       Same as -3, via env
  HIVE_HARNESS=codex hive    Same as -x, via env (use --claude to override)
  HIVE_HARNESS=cursor hive   Same as -a, via env (use --claude to override)
  HIVE_HARNESS=agy hive      Same as -g, via env (use --claude to override)

Persona (swappable register/voice, interactive only):
  hive --persona <name>      Load ~/.hive/personas/<name>.md (default: dry)
  HIVE_PERSONA=<name> hive    Same, via env`;
}

function findClaude(): string {
  try {
    return execSync("which claude", { encoding: "utf-8" }).trim();
  } catch {
    // intentional: `which claude` not on PATH — try known fallback
    const fallback = join(process.env.HOME || "", ".local", "bin", "claude");
    if (existsSync(fallback)) return fallback;
    throw new Error("Could not find claude CLI. Is it installed?");
  }
}

function findCodex(): string {
  if (process.env.HIVE_CODEX_BIN) return process.env.HIVE_CODEX_BIN;
  try {
    return execSync("which codex", { encoding: "utf-8" }).trim();
  } catch {
    // intentional: `which codex` not on PATH — try known fallback
    const fallback = join(process.env.HOME || "", ".local", "bin", "codex");
    if (existsSync(fallback)) return fallback;
    throw new Error("Could not find codex CLI. Is it installed?");
  }
}

function findPi(): string {
  const pi = findPiBin();
  if (pi) return pi;
  throw new Error("Could not find pi CLI. Install Pi or set HIVE_PI_BIN.");
}

function findCursor(): string {
  const cursor = findCursorBin();
  if (cursor) return cursor;
  throw new Error("Could not find Cursor CLI. Install cursor-agent or set HIVE_CURSOR_BIN.");
}

async function writePiIdentityExtensionTempFile(persona?: string): Promise<{ path: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), `hive-pi-ext-${process.pid}-`));
  const identity = await assembleIdentity({ includePersona: true, persona });
  const identityB64 = Buffer.from(identity, "utf-8").toString("base64");
  const source = [
    "// Generated by hive launcher. Do not edit.",
    'import { Buffer } from "node:buffer";',
    "",
    `const IDENTITY_B64 = "${identityB64}";`,
    'const identityText = Buffer.from(IDENTITY_B64, "base64").toString("utf-8");',
    "",
    "export default function hiveIdentityExtension(pi) {",
    '  pi.on("before_agent_start", async (event) => ({',
    '    systemPrompt: identityText + "\\n\\n---\\n\\n" + event.systemPrompt,',
    "  }));",
    "}",
    "",
  ].join("\n");

  const path = join(dir, "identity.ts");
  await writeFile(path, source, "utf-8");
  return { path, dir };
}

async function cleanupPiIdentityExtensionTempDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    /* intentional: best-effort temp dir cleanup */
  }
}

/** A source checkout runs its own MCP server. A compiled binary has no source
 * on disk, so it uses the installed one that `hive init` registers. */
function bareMcpServer(): { type: "stdio"; command: string; args: string[] } {
  const source = join(import.meta.dir, "mcp-server.ts");
  if (existsSync(source)) return { type: "stdio", command: "bun", args: [source] };

  const installed = join(process.env.HOME || "", ".local", "bin", "hive-mcp");
  if (existsSync(installed)) return { type: "stdio", command: installed, args: [] };

  throw new UsageError(`hive --bare: no HIVE MCP server at ${installed}. Run ./install.sh from the hive repo.`);
}

async function writeBareMcpConfigTempFile(): Promise<{ path: string; dir: string }> {
  // In --bare mode Claude Code skips MCP auto-discovery from ~/.claude.json.
  // Re-register HIVE MCP (and only HIVE MCP) via --mcp-config so HIVE tools
  // remain reachable.
  const config = { mcpServers: { hive: bareMcpServer() } };
  const dir = await mkdtemp(join(tmpdir(), `hive-bare-mcp-${process.pid}-`));
  const path = join(dir, "mcp.json");
  await writeFile(path, JSON.stringify(config, null, 2), "utf-8");
  return { path, dir };
}

async function launchClaude(mode: ClaudeMode, args: string[], persona?: string): Promise<void> {
  const identity = await assembleIdentity({ includePersona: true, persona });

  let bareMcpDir: string | null = null;
  const cleanup = () => {
    if (bareMcpDir) {
      try { require("fs").rmSync(bareMcpDir, { recursive: true, force: true }); } catch { /* intentional: best-effort temp dir cleanup */ }
    }
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });

  const claude = findClaude();

  // Build claude args based on mode.
  const claudeArgs: string[] = [];
  const env: Record<string, string | undefined> = { ...process.env };
  // Propagate the chosen persona so any SessionStart hook re-emit matches the
  // identity we just built (the hook reads HIVE_PERSONA).
  if (persona) env.HIVE_PERSONA = persona;

  if (mode === "bare") {
    // --bare requires ANTHROPIC_API_KEY (OAuth + keychain are never read).
    if (!process.env.ANTHROPIC_API_KEY) {
      console.error(
        "hive --bare: ANTHROPIC_API_KEY is required.\n" +
        "  --bare mode skips OAuth/keychain entirely (Claude Code's design).\n" +
        "  Set ANTHROPIC_API_KEY or drop --bare to use subscription OAuth."
      );
      cleanup();
      process.exit(1);
    }
    const bareMcp = await writeBareMcpConfigTempFile();
    bareMcpDir = bareMcp.dir;
    claudeArgs.push(
      "--bare",
      "--system-prompt", identity,
      "--mcp-config", bareMcp.path,
      "--add-dir", join(process.env.HOME || "", ".hive"),
    );
  } else if (mode === "owned") {
    // Replace the default system prompt; keep hooks/plugins/MCP/OAuth.
    claudeArgs.push(
      "--system-prompt", identity,
      "--add-dir", join(process.env.HOME || "", ".hive"),
    );
    env.ANTHROPIC_API_KEY = undefined; // force subscription
    // Identity is already in the system prompt above; tell the SessionStart/
    // PostCompact hook to skip its context emit so we don't duplicate ~63KB
    // every turn. A plain claude session (no env var) still gets the hook.
    env.HIVE_IDENTITY_IN_PROMPT = "1";
  } else {
    // append: legacy default — HIVE identity sits AFTER the base system prompt.
    claudeArgs.push(
      "--append-system-prompt", identity,
      "--add-dir", join(process.env.HOME || "", ".hive"),
    );
    env.ANTHROPIC_API_KEY = undefined; // force subscription
    // Identity is already in the system prompt above; tell the SessionStart/
    // PostCompact hook to skip its context emit so we don't duplicate ~63KB
    // every turn. A plain claude session (no env var) still gets the hook.
    env.HIVE_IDENTITY_IN_PROMPT = "1";
  }

  claudeArgs.push(...args);

  const result = Bun.spawnSync([claude, ...claudeArgs], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env,
  });

  cleanup();
  process.exit(result.exitCode ?? 0);
}

async function launchCodex(args: string[], persona?: string): Promise<void> {
  const codex = findCodex();

  // Codex auto-loads ~/.codex/AGENTS.md natively. Refresh it from the current
  // cwd before spawning so project memory/stack context cannot lag behind the
  // last direct Codex session.
  const identity = await assembleIdentity({ harness: "codex", includePersona: true, persona });
  const agents = await writeCodexAgentsMd(identity);
  if (!agents.written && agents.reason !== "unchanged") {
    console.error(`hive: could not refresh Codex AGENTS.md (${agents.reason})`);
  }

  const result = Bun.spawnSync([codex, ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      OPENAI_API_KEY: undefined, // force ChatGPT subscription
      HIVE_PERSONA: persona ?? process.env.HIVE_PERSONA,
    },
  });

  process.exit(result.exitCode ?? 0);
}

async function launchCursor(args: string[], persona?: string): Promise<void> {
  const cursor = findCursor();
  const identity = await assembleIdentity({ harness: "cursor", includePersona: true, persona });

  // Cursor stores MCP approval per project directory, so `hive init` cannot
  // approve once for every repo. Best-effort here keeps the local HIVE server
  // ready without blanket-approving unrelated third-party servers.
  approveCursorHiveMcp(cursor, process.cwd());

  const result = Bun.spawnSync([
    cursor,
    "--trust",
    "--add-dir", join(process.env.HOME || "", ".hive"),
    ...buildCursorLaunchArgs(identity, args),
  ], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      HIVE_PERSONA: persona ?? process.env.HIVE_PERSONA,
    },
  });

  process.exit(result.exitCode ?? 0);
}

function findAgy(): string {
  const agy = findAgyBin();
  if (agy) return agy;
  throw new Error("Could not find agy. Install it (brew install --cask antigravity-cli) or set HIVE_AGY_BIN.");
}

async function launchAgy(args: string[], persona?: string): Promise<void> {
  const agy = findAgy();

  // agy loads ~/.gemini/config/rules/*.md natively. Refresh HIVE's identity
  // rules from the current cwd before spawning, as Codex does with AGENTS.md,
  // so project memory and stack context match this repo.
  const identity = await assembleIdentity({ harness: "agy", includePersona: true, persona });
  try {
    await writeAgyIdentityRules(identity);
  } catch (err) {
    console.error(`hive: could not refresh agy identity rules (${err instanceof Error ? err.message : String(err)})`);
  }

  const result = Bun.spawnSync([
    agy,
    "--add-dir", join(process.env.HOME || "", ".hive"),
    ...buildAgyLaunchArgs(args),
  ], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      HIVE_PERSONA: persona ?? process.env.HIVE_PERSONA,
    },
  });

  process.exit(result.exitCode ?? 0);
}

async function launchPi(args: string[], persona?: string): Promise<void> {
  const pi = findPi();
  const extension = await writePiIdentityExtensionTempFile(persona);

  const cleanup = () => {
    void cleanupPiIdentityExtensionTempDir(extension.dir);
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });

  const result = Bun.spawnSync([pi, "-e", extension.path, ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
    },
  });

  await cleanupPiIdentityExtensionTempDir(extension.dir);
  process.exit(result.exitCode ?? 0);
}

async function launchAgent(harness: Harness, claudeMode: ClaudeMode, args: string[], persona?: string): Promise<void> {
  if (harness === "pi") {
    if (claudeMode !== "append") {
      console.error("hive: --owned/--bare only apply to Claude Code; ignored for Pi.");
    }
    await launchPi(args, persona);
    return;
  }
  if (harness === "codex") {
    if (claudeMode !== "append") {
      console.error("hive: --owned/--bare only apply to Claude Code; ignored for Codex.");
    }
    await launchCodex(args, persona);
    return;
  }
  if (harness === "cursor") {
    if (claudeMode !== "append") {
      console.error("hive: --owned/--bare only apply to Claude Code; ignored for Cursor.");
    }
    await launchCursor(args, persona);
    return;
  }
  if (harness === "agy") {
    if (claudeMode !== "append") {
      console.error("hive: --owned/--bare only apply to Claude Code; ignored for agy.");
    }
    await launchAgy(args, persona);
    return;
  }
  await launchClaude(claudeMode, args, persona);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  // No args → interactive session via default harness
  if (!command) {
    const { harness, claudeMode, persona, remainingArgs } = resolveHarness([]);
    await launchAgent(harness, claudeMode, remainingArgs, persona);
    return;
  }

  // Help
  if (command === "help" || command === "--help" || command === "-h") {
    console.log(getUsage());
    return;
  }

  // Known HIVE command → handle directly
  const handler = hiveCommands[command];
  if (handler) {
    try {
      await handler(args.slice(1));
    } catch (error) {
      if (error instanceof UsageError) {
        console.error(error.message);
        process.exit(1);
      }
      throw error;
    }
    return;
  }

  if (retiredCommands.has(command)) {
    console.error(`hive: ${command} was retired. Use tickets for ongoing work.`);
    process.exit(1);
  }

  // Everything else → pass through to a harness with identity.
  const { harness, claudeMode, persona, remainingArgs } = resolveHarness(args);
  await launchAgent(harness, claudeMode, remainingArgs, persona);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
