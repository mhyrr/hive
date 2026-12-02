import { existsSync, statSync, readdirSync, readFileSync } from "node:fs";
import { execSync, spawnSync } from "node:child_process";
import { join } from "node:path";

import {
  CODEX_DEFAULT_PROJECT_DOC_MAX_BYTES,
  CODEX_PROJECT_DOC_MAX_BYTES,
  getCodexAgentsMdStatus,
  getCodexHome,
  getCodexHooksFeatureStatus,
  getCodexProjectDocMaxBytes,
  getRegisteredCodexHiveMcp,
  isCodexInstalled,
} from "../lib/codex-wire";
import {
  findCursorBin,
  getCursorHiveMcpStatus,
  getCursorMcpConfigPath,
  getRegisteredCursorHiveMcp,
  isCursorInstalled,
} from "../lib/cursor-wire";
import { LOAD_IDENTITY_HOOK } from "../lib/identity-hook-template";
import {
  findAgyBin,
  getAgyHiveMcpCommand,
  getAgyIdentityRulesStatus,
} from "../lib/agy-wire";
import { assembleIdentity } from "../lib/identity";
import { checkInstallDrift } from "../lib/install-drift";
import {
  auditProjectInstructionFiles,
  formatBytes,
  type InstructionFinding,
} from "../lib/instruction-files";
import { INDEX_SIZE_BUDGET_BYTES, validateMemoryStructure } from "../lib/memory";
import { getHivePaths, listProjects } from "../lib/paths";
import {
  getPiMcpConfigPath,
  getRegisteredPiHiveMcp,
  hasPiMcpAdapterConfigured,
  isPiInstalled,
} from "../lib/pi-wire";
import { resolveProjectFromCwd } from "../lib/project";
import { getTastePaths } from "../lib/taste";
import { findMissingTemplates } from "../lib/templates";

type Status = "pass" | "warn" | "fail";
type Check = { status: Status; label: string; detail?: string };

function run(cmd: string): string | null {
  try {
    return execSync(cmd, { encoding: "utf-8", timeout: 5000, stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch {
    // intentional: command not found or failed — return null
    return null;
  }
}

function binaryVersion(name: string): string | null {
  const path = run(`which ${name}`);
  if (!path) return null;
  const version = run(`${name} --version 2>/dev/null`) ?? run(`${name} -v 2>/dev/null`);
  return version?.split("\n")[0] ?? "found";
}

// ---------------------------------------------------------------------------
// Check groups
// ---------------------------------------------------------------------------

function checkCore(): Check[] {
  const checks: Check[] = [];

  // bun
  const bunV = binaryVersion("bun");
  checks.push(bunV
    ? { status: "pass", label: `bun ${bunV}` }
    : { status: "fail", label: "bun not found", detail: "Install: https://bun.sh/" });

  // claude
  const claudeV = binaryVersion("claude");
  checks.push(claudeV
    ? { status: "pass", label: `claude ${claudeV}` }
    : { status: "fail", label: "claude CLI not found", detail: "Install: https://claude.ai/claude-code" });

  // hive-mcp — check symlink or source file
  const mcpBin = join(process.env.HOME || "", ".local", "bin", "hive-mcp");
  const mcpSource = join(process.cwd(), "src", "mcp-server.ts");
  if (existsSync(mcpBin)) {
    checks.push({ status: "pass", label: "hive-mcp binary" });
  } else if (existsSync(mcpSource)) {
    checks.push({ status: "pass", label: "hive-mcp source" });
  } else {
    checks.push({ status: "warn", label: "hive-mcp not found", detail: `Expected binary at ${mcpBin} or source at ${mcpSource}` });
  }

  // codex (optional — alt harness for `hive -x`)
  const codexV = binaryVersion("codex");
  if (codexV) {
    checks.push({ status: "pass", label: `codex ${codexV}` });
  }

  // pi (optional — alt harness for `hive -3`)
  const piV = binaryVersion("pi");
  if (piV) {
    checks.push({ status: "pass", label: `pi ${piV}` });
  }

  return checks;
}

async function checkPi(): Promise<Check[]> {
  const checks: Check[] = [];

  if (!isPiInstalled()) {
    checks.push({ status: "pass", label: "pi CLI not installed (skipping)", detail: "Optional alt harness; install pi to use `hive -3`." });
    return checks;
  }

  const registered = await getRegisteredPiHiveMcp();
  if (registered) {
    const cmdExists = existsSync(registered.command) || run(`which ${registered.command}`) !== null;
    checks.push(cmdExists
      ? { status: "pass", label: "hive registered in ~/.pi/agent/mcp.json" }
      : { status: "fail", label: `Pi MCP command missing: ${registered.command}` });
  } else {
    checks.push({
      status: "warn",
      label: "hive not registered in ~/.pi/agent/mcp.json",
      detail: `Run: hive init. Config path: ${getPiMcpConfigPath()}`,
    });
  }

  if (await hasPiMcpAdapterConfigured()) {
    checks.push({ status: "pass", label: "pi-mcp-adapter configured" });
  } else {
    checks.push({
      status: "warn",
      label: "pi-mcp-adapter not configured",
      detail: "Run: pi install npm:pi-mcp-adapter",
    });
  }

  return checks;
}

async function checkCodex(): Promise<Check[]> {
  const checks: Check[] = [];

  if (!isCodexInstalled()) {
    checks.push({ status: "pass", label: "codex CLI not installed (skipping)", detail: "Optional alt harness; install codex to use `hive -x`." });
    return checks;
  }

  const codexHome = getCodexHome();
  if (!existsSync(codexHome)) {
    checks.push({ status: "warn", label: "~/.codex/ not found", detail: "Run `codex login` once to initialize, then `hive init`." });
    return checks;
  }

  // MCP registration
  const registered = await getRegisteredCodexHiveMcp();
  if (registered) {
    const cmdExists = existsSync(registered) || run(`which ${registered}`) !== null;
    checks.push(cmdExists
      ? { status: "pass", label: "hive registered in ~/.codex/config.toml" }
      : { status: "fail", label: `Codex MCP command missing: ${registered}` });
  } else {
    checks.push({ status: "warn", label: "hive not registered in ~/.codex/config.toml", detail: "Run: hive init" });
  }

  // Instruction-file budget. Codex loads ~/.codex/AGENTS.md and the repo's
  // AGENTS.md under one `project_doc_max_bytes` ceiling and truncates the
  // overflow mid-file with no notice. TK-153A.
  const docMax = await getCodexProjectDocMaxBytes();
  const effectiveDocMax = docMax ?? CODEX_DEFAULT_PROJECT_DOC_MAX_BYTES;
  if (docMax !== null && docMax >= CODEX_PROJECT_DOC_MAX_BYTES) {
    checks.push({ status: "pass", label: `project_doc_max_bytes = ${docMax} (${formatBytes(docMax)})` });
  } else {
    checks.push({
      status: "warn",
      label: docMax === null
        ? `project_doc_max_bytes unset — Codex defaults to ${effectiveDocMax} (${formatBytes(effectiveDocMax)})`
        : `project_doc_max_bytes = ${docMax} (${formatBytes(docMax)}) below ${CODEX_PROJECT_DOC_MAX_BYTES}`,
      detail: `Run: hive init — raises it to ${CODEX_PROJECT_DOC_MAX_BYTES} (${formatBytes(CODEX_PROJECT_DOC_MAX_BYTES)}); effective now ${effectiveDocMax} (${formatBytes(effectiveDocMax)}), shared by ~/.codex/AGENTS.md and every repo AGENTS.md.`,
    });
  }

  // Hooks feature flag — required for HIVE hooks to fire.
  // Codex 0.128 used `codex_hooks`; 0.129+ renamed to `hooks`.
  const hooksStatus = await getCodexHooksFeatureStatus();
  if (hooksStatus === null) {
    checks.push({ status: "warn", label: "config.toml missing — cannot verify hooks feature", detail: "Run: codex login" });
  } else if (hooksStatus.enabled) {
    const keyNote = hooksStatus.key === "codex_hooks" ? " (legacy key — will rename to hooks in 0.129+)" : "";
    checks.push({ status: "pass", label: `[features] ${hooksStatus.key} = true${keyNote}` });
  } else {
    checks.push({
      status: "warn",
      label: "hooks feature not enabled in config.toml",
      detail: hooksStatus.reason
        ? `${hooksStatus.reason}. Add hooks = true under [features] or run: codex features enable hooks`
        : "Add hooks = true under [features] in ~/.codex/config.toml",
    });
  }

  // AGENTS.md freshness. Codex uses a single global AGENTS.md, while HIVE's
  // prefix is cwd/project-sensitive, so presence alone is not enough.
  // TK-114: compare against the codex-variant identity (different stack hint
  // wording from the claude default).
  const identity = await assembleIdentity({ harness: "codex" });
  const agents = await getCodexAgentsMdStatus(identity);
  if (!agents.exists) {
    checks.push({ status: "warn", label: "~/.codex/AGENTS.md missing", detail: "Run: hive init or launch with hive -x" });
  } else if (agents.empty) {
    checks.push({ status: "warn", label: "~/.codex/AGENTS.md empty", detail: "Run: hive init or launch with hive -x" });
  } else if (agents.current) {
    checks.push({ status: "pass", label: "~/.codex/AGENTS.md matches current HIVE identity" });
  } else {
    checks.push({
      status: "warn",
      label: "~/.codex/AGENTS.md stale for current project",
      detail: "Run: hive init or launch with hive -x to refresh from hive identity emit",
    });
  }

  // Hook script + wiring
  const hookScript = join(process.env.HOME || "", ".hive", "codex-load-identity.sh");
  const hooksJson = join(codexHome, "hooks.json");

  if (!existsSync(hookScript)) {
    checks.push({ status: "warn", label: "Codex identity hook script missing", detail: `Expected at ${hookScript}` });
  } else if (!existsSync(hooksJson)) {
    checks.push({ status: "warn", label: "~/.codex/hooks.json missing", detail: "Run: hive init" });
  } else {
    try {
      const config = JSON.parse(readFileSync(hooksJson, "utf-8"));
      const sessionStart = config.hooks?.SessionStart ?? [];
      const wired = sessionStart.some((entry: { hooks?: Array<{ command?: string }> }) =>
        entry.hooks?.some((h) => h.command === hookScript),
      );
      checks.push(wired
        ? { status: "pass", label: "SessionStart hook wired in ~/.codex/hooks.json" }
        : { status: "warn", label: "Codex SessionStart hook not wired", detail: "Run: hive init" });
    } catch {
      // intentional: malformed hooks.json — report as failure
      checks.push({ status: "fail", label: "~/.codex/hooks.json is malformed" });
    }
  }

  return checks;
}

async function checkAgy(): Promise<Check[]> {
  const agy = findAgyBin();
  if (!agy) {
    return [{
      status: "pass",
      label: "Antigravity CLI not installed (skipping)",
      detail: "Optional alt harness; brew install --cask antigravity-cli to use `hive -g`.",
    }];
  }

  const checks: Check[] = [];
  const version = spawnSync(agy, ["--version"], { encoding: "utf-8", timeout: 5000 });
  checks.push(version.status === 0
    ? { status: "pass", label: `agy ${(version.stdout ?? "").trim().split("\n")[0] || "found"}` }
    : { status: "warn", label: "agy version check failed" });

  const command = getAgyHiveMcpCommand(agy);
  if (command === null) {
    checks.push({ status: "warn", label: "Could not read agy MCP servers", detail: "Run: agy mcp list" });
  } else if (command === undefined) {
    checks.push({ status: "warn", label: "hive not registered with agy", detail: "Run: hive init" });
  } else if (existsSync(command)) {
    checks.push({ status: "pass", label: "hive registered as an agy MCP server" });
  } else {
    checks.push({ status: "fail", label: `agy HIVE MCP command missing: ${command}`, detail: "Run: hive init" });
  }

  // Like Codex's global AGENTS.md, the rules reflect whichever project last
  // refreshed them; `hive -g` refreshes them on every launch.
  const rules = await getAgyIdentityRulesStatus(await assembleIdentity({ harness: "agy", includePersona: true }));
  if (!rules.present) {
    checks.push({ status: "warn", label: "agy identity rules missing", detail: "Run: hive init or launch with hive -g" });
  } else if (rules.current) {
    checks.push({ status: "pass", label: `agy identity rules match current HIVE identity (${rules.files} file(s))` });
  } else {
    checks.push({
      status: "warn",
      label: "agy identity rules stale for current project",
      detail: "Launch with hive -g from this project, or run: hive init",
    });
  }

  return checks;
}

async function checkCursor(): Promise<Check[]> {
  const checks: Check[] = [];

  if (!isCursorInstalled()) {
    checks.push({
      status: "pass",
      label: "Cursor CLI not installed (skipping)",
      detail: "Optional alt harness; install cursor-agent to use `hive -a`.",
    });
    return checks;
  }

  const cursor = findCursorBin();
  if (!cursor) {
    checks.push({ status: "warn", label: "Cursor CLI was detected but its binary cannot be resolved" });
    return checks;
  }

  const version = spawnSync(cursor, ["--version"], { encoding: "utf-8", timeout: 5000 });
  checks.push(version.status === 0
    ? { status: "pass", label: `cursor-agent ${(version.stdout ?? "").trim().split("\n")[0] || "found"}` }
    : { status: "warn", label: "Cursor CLI version check failed" });

  try {
    const registered = await getRegisteredCursorHiveMcp();
    if (registered) {
      const cmdExists = existsSync(registered.command) || Bun.which(registered.command) !== null;
      checks.push(cmdExists
        ? { status: "pass", label: "hive registered in ~/.cursor/mcp.json" }
        : { status: "fail", label: `Cursor MCP command missing: ${registered.command}` });
    } else {
      checks.push({
        status: "warn",
        label: "hive not registered in ~/.cursor/mcp.json",
        detail: `Run: hive init. Config path: ${getCursorMcpConfigPath()}`,
      });
    }
  } catch {
    checks.push({
      status: "fail",
      label: "~/.cursor/mcp.json is malformed",
      detail: `Repair ${getCursorMcpConfigPath()}, then run: hive init`,
    });
  }

  const mcpStatus = getCursorHiveMcpStatus(cursor, process.cwd());
  if (mcpStatus === "ready") {
    checks.push({ status: "pass", label: "Cursor HIVE MCP ready for this workspace" });
  } else if (mcpStatus === "needs-approval") {
    checks.push({
      status: "warn",
      label: "Cursor HIVE MCP needs approval for this workspace",
      detail: "Run: cursor-agent mcp enable hive (or launch hive -a once here)",
    });
  } else if (mcpStatus === "absent") {
    checks.push({ status: "warn", label: "Cursor HIVE MCP absent", detail: "Run: hive init" });
  } else {
    checks.push({ status: "warn", label: "Could not read Cursor HIVE MCP status" });
  }

  const auth = spawnSync(cursor, ["status"], { encoding: "utf-8", timeout: 5000 });
  if (auth.status === 0) {
    checks.push({ status: "pass", label: "Cursor authentication ready" });
  } else {
    const detail = `${auth.stderr ?? ""}\n${auth.stdout ?? ""}`.trim().split("\n")[0];
    checks.push({
      status: "warn",
      label: "Cursor authentication unavailable",
      detail: detail ? `${detail}. Run: cursor-agent login` : "Run: cursor-agent login",
    });
  }

  return checks;
}

function checkIdentity(): Check[] {
  const checks: Check[] = [];
  const paths = getHivePaths();

  if (!existsSync(paths.home)) {
    checks.push({ status: "fail", label: "~/.hive/ not found", detail: "Run: hive init" });
    return checks;
  }
  checks.push({ status: "pass", label: "~/.hive/ scaffold" });

  const identityFiles = [
    { key: "SOUL.md", path: paths.soul },
    { key: "IDENTITY.md", path: paths.identity },
    { key: "SELF.md", path: paths.self },
    { key: "AGENTS.md", path: paths.agents },
    { key: "TRUST.md", path: paths.trust },
  ];

  const present = identityFiles.filter(f => existsSync(f.path));
  const missing = identityFiles.filter(f => !existsSync(f.path));

  if (missing.length === 0) {
    checks.push({ status: "pass", label: "5/5 identity files" });
  } else {
    checks.push({
      status: "fail",
      label: `${present.length}/5 identity files`,
      detail: `Missing: ${missing.map(f => f.key).join(", ")}`,
    });
  }

  // Canonical SessionStart hook at user level
  const home = process.env.HOME || "";
  const hookPath = join(home, ".claude", "hooks", "load-identity.sh");
  if (existsSync(hookPath)) {
    try {
      const st = statSync(hookPath);
      const isExec = (st.mode & 0o111) !== 0;
      if (isExec) {
        checks.push({ status: "pass", label: "~/.claude/hooks/load-identity.sh" });
      } else {
        checks.push({
          status: "warn",
          label: "load-identity.sh not executable",
          detail: `Run: chmod +x ${hookPath}`,
        });
      }

      // Drift guard: live hook must byte-match the canonical template that
      // ships with this `hive` binary. The hook delegates identity assembly
      // to the binary, so a stale live hook means the install is out of date.
      try {
        const liveContent = readFileSync(hookPath, "utf-8");
        if (liveContent === LOAD_IDENTITY_HOOK) {
          checks.push({ status: "pass", label: "load-identity.sh matches canonical template (no drift)" });
        } else {
          checks.push({
            status: "warn",
            label: "load-identity.sh drifted from canonical template",
            detail: `Live hook differs from this binary's canonical template. Run: hive init --force-hook`,
          });
        }
      } catch {
        // intentional: canonical template read failed — warn
        checks.push({ status: "warn", label: "could not read live hook for drift check" });
      }
    } catch {
      // intentional: hook file unreadable — warn
      checks.push({ status: "warn", label: "load-identity.sh unreadable" });
    }
  } else {
    checks.push({
      status: "fail",
      label: "load-identity.sh missing",
      detail: `Expected at ${hookPath}. Run: hive init`,
    });
  }

  // Hook wired in ~/.claude/settings.json for SessionStart + PostCompact
  const settingsPath = join(home, ".claude", "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      const events = ["SessionStart", "PostCompact"] as const;
      const missingEvents: string[] = [];
      for (const event of events) {
        const entries = settings.hooks?.[event] ?? [];
        const wired = entries.some((e: { hooks?: Array<{ command?: string }> }) =>
          e.hooks?.some((h) => h.command === hookPath),
        );
        if (!wired) missingEvents.push(event);
      }
      if (missingEvents.length === 0) {
        checks.push({ status: "pass", label: "hook wired in SessionStart + PostCompact" });
      } else {
        checks.push({
          status: "fail",
          label: `hook not wired in ${missingEvents.join(", ")}`,
          detail: "Run: hive init (re-wires hooks without overwriting other settings)",
        });
      }
    } catch {
      // intentional: malformed settings.json — report as warning
      checks.push({
        status: "warn",
        label: "~/.claude/settings.json malformed — cannot verify hook wiring",
      });
    }
  } else {
    checks.push({
      status: "warn",
      label: "~/.claude/settings.json absent — hook wiring unverifiable",
    });
  }

  // Claude Code version ≥ 2.1.x (where the hook event set was stabilized)
  const version = run("claude --version 2>/dev/null");
  if (version) {
    const match = version.match(/(\d+)\.(\d+)\.\d+/);
    if (match) {
      const major = parseInt(match[1]!, 10);
      const minor = parseInt(match[2]!, 10);
      const meets = major > 2 || (major === 2 && minor >= 1);
      if (meets) {
        checks.push({ status: "pass", label: `claude-code ${match[0]}` });
      } else {
        checks.push({
          status: "warn",
          label: `claude-code ${match[0]} (pre-2.1.x)`,
          detail: "HIVE identity injection tuned for 2.1.x+ hook events",
        });
      }
    }
  }

  return checks;
}

function checkTemplates(): Check[] {
  const missing = findMissingTemplates();
  if (missing.length === 0) return [{ status: "pass", label: "every required template is built in" }];
  return missing.map((message): Check => ({ status: "fail", label: message }));
}

async function checkStaleClaudeMd(): Promise<Check[]> {
  const checks: Check[] = [];
  const paths = getHivePaths();

  if (!existsSync(paths.projectsDir)) return checks;

  const projects = await listProjects(paths.projectsDir);
  for (const projectId of projects) {
    const configPath = join(paths.projectsDir, projectId, "config.md");
    if (!existsSync(configPath)) continue;

    const config = readFileSync(configPath, "utf-8");
    const pathMatch = config.match(/^path:\s*(.+)$/m);
    if (!pathMatch) continue;
    const projectPath = pathMatch[1]!.trim();

    const claudeMd = join(projectPath, "CLAUDE.md");
    if (!existsSync(claudeMd)) continue;

    const content = readFileSync(claudeMd, "utf-8");
    if (content.includes("Read and internalize") && content.includes("~/.hive/")) {
      checks.push({
        status: "warn",
        label: `${projectId}: stale identity block in CLAUDE.md`,
        detail: `${claudeMd} still has "Read and internalize ~/.hive/" — redundant with canonical hook. Safe to delete.`,
      });
    }
  }

  if (checks.length === 0) {
    checks.push({ status: "pass", label: "no stale identity blocks in registered CLAUDE.md files" });
  }

  return checks;
}

/**
 * TK-153D: audit every registered project's instruction files against the
 * fact-sheet doctrine — root under 8 KB / 200 lines, one source of truth,
 * no generated framework blocks, small nested files, and the Codex arithmetic
 * (global identity + repo AGENTS.md + largest nested one vs project_doc_max_bytes).
 */
async function checkInstructionFiles(): Promise<Check[]> {
  const checks: Check[] = [];
  const paths = getHivePaths();

  if (!existsSync(paths.projectsDir)) return checks;

  const codexAgentsPath = join(getCodexHome(), "AGENTS.md");
  const codexGlobalBytes = existsSync(codexAgentsPath) ? statSync(codexAgentsPath).size : null;
  const codexMaxBytes = (await getCodexProjectDocMaxBytes()) ?? CODEX_DEFAULT_PROJECT_DOC_MAX_BYTES;

  // Codes worth repeating in the collapsed one-line summary for a clean project.
  const summaryCodes = new Set(["root-size", "codex-budget", "codex-claude-only", "root-none"]);

  const projects = await listProjects(paths.projectsDir);
  for (const projectId of projects) {
    const configPath = join(paths.projectsDir, projectId, "config.md");
    if (!existsSync(configPath)) continue;

    const config = readFileSync(configPath, "utf-8");
    const pathMatch = config.match(/^path:\s*(.+)$/m);
    if (!pathMatch) continue;
    const projectPath = pathMatch[1]!.trim();
    if (!existsSync(projectPath)) continue;

    let findings: InstructionFinding[];
    try {
      findings = auditProjectInstructionFiles(projectPath, { codexGlobalBytes, codexMaxBytes });
    } catch {
      // intentional: unreadable project tree — skip rather than fail the doctor
      continue;
    }

    const warnings = findings.filter((f) => f.severity === "warn");
    if (warnings.length === 0) {
      const summary = findings
        .filter((f) => summaryCodes.has(f.code))
        .map((f) => f.label)
        .join(", ");
      checks.push({ status: "pass", label: `${projectId}: ${summary || "instruction files within budget"}` });
    } else {
      for (const warning of warnings) {
        checks.push({ status: "warn", label: `${projectId}: ${warning.label}`, detail: warning.detail });
      }
    }
  }

  if (checks.length === 0) {
    checks.push({ status: "pass", label: "no registered projects to audit" });
  }

  return checks;
}

function checkTaste(): Check[] {
  const checks: Check[] = [];
  const paths = getTastePaths();

  if (!existsSync(paths.root)) {
    // Optional layer; absence is not a failure.
    checks.push({
      status: "warn",
      label: "taste/ not configured",
      detail: `Optional. Drop principles into ${paths.principles} to enable.`,
    });
    return checks;
  }

  if (existsSync(paths.principles)) {
    checks.push({ status: "pass", label: "taste/principles.md" });
  } else {
    checks.push({
      status: "warn",
      label: "taste/ exists but principles.md missing",
      detail: `Layer won't load until ${paths.principles} is present.`,
    });
  }


  return checks;
}

function checkMcp(): Check[] {
  const checks: Check[] = [];
  const mcpConfigPath = join(process.env.HOME || "", ".claude.json");

  if (!existsSync(mcpConfigPath)) {
    checks.push({ status: "fail", label: "~/.claude.json not found" });
    return checks;
  }

  try {
    const config = JSON.parse(require("fs").readFileSync(mcpConfigPath, "utf-8"));
    const servers = config.mcpServers ?? {};

    if (!servers.hive) {
      checks.push({ status: "fail", label: "hive not registered in ~/.claude.json", detail: "Run: hive init" });
      return checks;
    }

    checks.push({ status: "pass", label: "hive registered in ~/.claude.json" });

    // HIVE tools defer behind ToolSearch by design — AGENTS.md carries the
    // usage policy, so eager schemas would only add session-start weight.
    if (servers.hive.alwaysLoad === true) {
      checks.push({
        status: "warn",
        label: "alwaysLoad: true — HIVE tool schemas load eagerly at session start",
        detail: "Run: hive init (removes alwaysLoad; tools defer behind ToolSearch)",
      });
    } else {
      checks.push({ status: "pass", label: "tools defer behind ToolSearch (lean session start)" });
    }

    // Duplicate registrations shadow the user-scope entry.
    // Project-local scope: ~/.claude.json projects.<path>.mcpServers.hive
    const projectEntries = (config.projects ?? {}) as Record<string, { mcpServers?: Record<string, unknown> }>;
    const shadowing = Object.entries(projectEntries)
      .filter(([, p]) => p?.mcpServers?.hive)
      .map(([path]) => path);
    // Legacy file: ~/.claude/.mcp.json
    const legacyMcpPath = join(process.env.HOME || "", ".claude", ".mcp.json");
    if (existsSync(legacyMcpPath)) {
      try {
        const legacy = JSON.parse(require("fs").readFileSync(legacyMcpPath, "utf-8"));
        if (legacy?.mcpServers?.hive) shadowing.push("~/.claude/.mcp.json");
      } catch {
        // intentional: unreadable legacy file is not this check's failure
      }
    }
    if (shadowing.length === 0) {
      checks.push({ status: "pass", label: "no duplicate hive registrations shadowing user scope" });
    } else {
      checks.push({
        status: "warn",
        label: `duplicate hive registration(s) shadow user scope: ${shadowing.join(", ")}`,
        detail: "These override the user-scope entry — remove them; user scope is canonical",
      });
    }

    // Validate the MCP command is resolvable
    const mcpCommand = servers.hive.command as string;
    const mcpArgs = (servers.hive.args ?? []) as string[];
    const cmdExists = mcpCommand && (existsSync(mcpCommand) || run(`which ${mcpCommand}`) !== null);

    if (cmdExists) {
      // If args reference a file, check it exists too
      const firstArg = mcpArgs[0];
      if (firstArg && firstArg.endsWith(".ts") && !existsSync(firstArg)) {
        checks.push({ status: "fail", label: `MCP source missing`, detail: `${firstArg} not found` });
      } else {
        const label = firstArg ? `${mcpCommand} ${firstArg}` : mcpCommand;
        checks.push({ status: "pass", label: `MCP command: ${label}` });
      }
    } else {
      checks.push({ status: "fail", label: `MCP command not found: ${mcpCommand}` });
    }
  } catch {
    // intentional: malformed ~/.claude.json — report as failure
    checks.push({ status: "fail", label: "~/.claude.json is malformed" });
  }

  return checks;
}

function checkModels(): Check[] {
  const checks: Check[] = [];

  // claude auth — check if claude can respond
  const claudeAuth = run("claude --version");
  checks.push(claudeAuth
    ? { status: "pass", label: "claude" }
    : { status: "warn", label: "claude auth unclear" });

  // codex
  const codexPath = run("which codex");
  checks.push(codexPath
    ? { status: "pass", label: "codex" }
    : { status: "warn", label: "codex not found", detail: "Council will skip OpenAI models" });

  // gemini
  const geminiPath = run("which gemini");
  checks.push(geminiPath
    ? { status: "pass", label: "gemini" }
    : { status: "warn", label: "gemini not found", detail: "Council will skip Gemini models" });

  // ollama
  const ollamaPath = run("which ollama");
  if (ollamaPath) {
    const ollamaRunning = run("ollama list 2>/dev/null");
    checks.push(ollamaRunning
      ? { status: "pass", label: "ollama (running)" }
      : { status: "warn", label: "ollama installed but not running" });
  } else {
    checks.push({ status: "warn", label: "ollama not found", detail: "Council will skip local models" });
  }

  return checks;
}

function checkScheduler(): Check[] {
  const checks: Check[] = [];
  const plists = [
    "com.hive.nightly",
    "com.hive.sync",
    "com.hive.dashboard",
  ];

  const launchAgentsDir = join(process.env.HOME || "", "Library", "LaunchAgents");
  const loadedList = run("launchctl list") ?? "";

  for (const plist of plists) {
    const plistFile = join(launchAgentsDir, `${plist}.plist`);
    const installed = existsSync(plistFile);
    const loaded = loadedList.includes(plist);

    if (installed && loaded) {
      checks.push({ status: "pass", label: `${plist} (loaded)` });
    } else if (installed && !loaded) {
      checks.push({ status: "warn", label: `${plist} (installed, not loaded)`, detail: `Run: launchctl load ${plistFile}` });
    } else {
      checks.push({ status: "warn", label: `${plist} not installed`, detail: "Run: hive init" });
    }
  }

  const dashboard = checkDashboardFreshness(loadedList);
  if (dashboard) checks.push(dashboard);

  const retiredHeartbeat = join(launchAgentsDir, "com.hive.heartbeat.plist");
  if (existsSync(retiredHeartbeat)) {
    checks.push({
      status: "warn",
      label: "obsolete com.hive.heartbeat still installed",
      detail: "Run: hive init (unloads it and preserves the plist as .retired)",
    });
  }

  return checks;
}

/** Parse `ps -o etime=` output (`[[dd-]hh:]mm:ss`) into seconds. */
export function parseElapsed(etime: string): number | null {
  const m = etime.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const [, days, hours, minutes, seconds] = m;
  return ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

/** The dashboard is the one long-lived launchd service. Replacing the binary on
 * disk does not restart it, so it keeps serving the code it loaded at start. */
export function dashboardFreshness(startedAtMs: number, binaryPath: string, binaryMtimeMs: number): Check {
  if (binaryMtimeMs <= startedAtMs) return { status: "pass", label: "com.hive.dashboard runs the installed binary" };
  const uid = process.getuid?.() ?? "$(id -u)";
  return {
    status: "warn",
    label: "com.hive.dashboard predates its binary (serving old code)",
    detail: `${binaryPath} changed after the dashboard started. Run: launchctl kickstart -k gui/${uid}/com.hive.dashboard`,
  };
}

function checkDashboardFreshness(loadedList: string): Check | null {
  const line = loadedList.split("\n").find((l) => l.trim().split(/\s+/)[2] === "com.hive.dashboard");
  const pid = Number(line?.trim().split(/\s+/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return null; // not running — the loaded check covers it

  const elapsed = parseElapsed(run(`ps -o etime= -p ${pid}`) ?? "");
  const binaryPath = run(`ps -o comm= -p ${pid}`);
  if (elapsed === null || !binaryPath || !existsSync(binaryPath)) return null;

  return dashboardFreshness(Date.now() - elapsed * 1000, binaryPath, statSync(binaryPath).mtimeMs);
}

async function checkProject(): Promise<{ heading: string; checks: Check[] }> {
  const paths = getHivePaths();
  const checks: Check[] = [];
  const cwd = process.cwd();

  if (!existsSync(paths.projectsDir)) {
    return { heading: "Project", checks: [{ status: "warn", label: "No projects directory" }] };
  }

  const projectId = resolveProjectFromCwd();

  if (!projectId) {
    // List registered projects for context
    const projects = await listProjects(paths.projectsDir);
    return {
      heading: "Project",
      checks: [{
        status: "warn",
        label: "No project matches current directory",
        detail: projects.length > 0
          ? `Registered: ${projects.join(", ")}. Run from a project directory.`
          : "No projects registered. Run: hive project add <name> <path>",
      }],
    };
  }

  checks.push({ status: "pass", label: `resolved from ${cwd}` });

  // Memory
  const knowledgePath = join(paths.memoryProjectsDir, projectId, "knowledge.md");
  const indexPath = join(paths.memoryProjectsDir, projectId, "_index.md");
  if (existsSync(knowledgePath)) {
    checks.push({ status: "pass", label: `memory/projects/${projectId}/knowledge.md` });
  } else {
    checks.push({ status: "warn", label: "knowledge.md missing", detail: "Memory won't persist" });
  }
  if (existsSync(indexPath)) {
    checks.push({ status: "pass", label: `_index.md present` });
  } else {
    checks.push({ status: "warn", label: "_index.md missing", detail: "Session start won't have memory summary" });
  }

  return { heading: `Project (${projectId})`, checks };
}

function checkBuild(): Check[] {
  const checks: Check[] = [];
  const hiveBin = join(process.cwd(), "hive-bin");

  if (!existsSync(hiveBin)) {
    // Not in the hive repo — skip this section
    return [];
  }

  const binStat = statSync(hiveBin);
  const binMtime = binStat.mtimeMs;

  // Find newest source file
  let newestSource = 0;
  let newestFile = "";
  function scanDir(dir: string) {
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git") {
          scanDir(full);
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
          const mtime = statSync(full).mtimeMs;
          if (mtime > newestSource) {
            newestSource = mtime;
            newestFile = full;
          }
        }
      }
    } catch { /* intentional: skip unreadable directory during walk */ }
  }

  scanDir(join(process.cwd(), "src"));

  if (newestSource > binMtime) {
    const delta = Math.round((newestSource - binMtime) / 60000);
    const unit = delta >= 60 ? `${Math.round(delta / 60)}h` : `${delta}m`;
    checks.push({
      status: "warn",
      label: `hive-bin is stale (source newer by ${unit})`,
      detail: `Newest: ${newestFile.replace(process.cwd() + "/", "")}. Run: bun build src/cli.ts --compile --outfile hive-bin`,
    });
  } else {
    checks.push({ status: "pass", label: "hive-bin up to date" });
  }

  return checks;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const ICONS: Record<Status, string> = {
  pass: "\x1b[32mPASS\x1b[0m",
  warn: "\x1b[33mWARN\x1b[0m",
  fail: "\x1b[31mFAIL\x1b[0m",
};

function printGroup(heading: string, checks: Check[], verbose: boolean) {
  if (checks.length === 0) return;
  console.log(`\n  ${heading}`);
  for (const check of checks) {
    console.log(`  ${ICONS[check.status]}  ${check.label}`);
    if (verbose && check.detail) {
      console.log(`        ${check.detail}`);
    }
  }
}

// TK-058: validate every project's knowledge.md against the canonical schema.
// Schema drift is silent on read but fatal on write (reflect_session, Pass F),
// so a hygiene check that surfaces it proactively saves the next reflection
// batch from being dropped on the floor.
async function checkMemorySchema(): Promise<Check[]> {
  const checks: Check[] = [];
  const paths = getHivePaths();
  if (!existsSync(paths.projectsDir)) {
    return [{ status: "warn", label: "No projects directory — nothing to validate" }];
  }

  const projects = await listProjects(paths.projectsDir);
  if (projects.length === 0) {
    return [{ status: "pass", label: "No projects registered" }];
  }

  for (const projectId of projects) {
    const knowledgePath = join(paths.memoryProjectsDir, projectId, "knowledge.md");
    if (!existsSync(knowledgePath)) {
      // Missing knowledge is its own check elsewhere; not a schema concern here.
      checks.push({ status: "pass", label: `${projectId}: no knowledge.md yet` });
      continue;
    }
    let raw: string;
    try {
      raw = readFileSync(knowledgePath, "utf-8");
    } catch (err) {
      checks.push({
        status: "fail",
        label: `${projectId}: knowledge.md unreadable`,
        detail: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const result = validateMemoryStructure(raw);
    if (result.valid) {
      checks.push({ status: "pass", label: `${projectId}: knowledge.md schema OK` });
    } else {
      checks.push({
        status: "fail",
        label: `${projectId}: knowledge.md schema drift`,
        detail: `${result.error} — next reflect_session/Pass F to this project will drop entries silently until repaired.`,
      });
    }
  }

  // Index size budget (TK-133) — the index is session-start context; caps in
  // rebuildIndex target the budget but can't hard-guarantee it.
  let oversized = 0;
  for (const projectId of projects) {
    const iPath = join(paths.memoryProjectsDir, projectId, "_index.md");
    if (!existsSync(iPath)) continue;
    const size = statSync(iPath).size;
    if (size > INDEX_SIZE_BUDGET_BYTES) {
      oversized++;
      checks.push({
        status: "warn",
        label: `${projectId}: _index.md ${(size / 1024).toFixed(1)}KB exceeds ${INDEX_SIZE_BUDGET_BYTES / 1024}KB budget`,
        detail: "Rebuilt nightly — persistent overage means caps need tightening or memory needs pruning.",
      });
    }
  }
  if (oversized === 0) {
    checks.push({ status: "pass", label: `all _index.md within ${INDEX_SIZE_BUDGET_BYTES / 1024}KB budget` });
  }
  return checks;
}

export async function doctorCommand(args: string[]): Promise<void> {
  const verbose = args.includes("--verbose") || args.includes("-v");

  console.log("hive doctor\n");

  const templates = checkTemplates();
  const templatesComplete = templates.every((check) => check.status === "pass");

  const groups: { heading: string; checks: Check[] }[] = [
    { heading: "Core", checks: checkCore() },
    { heading: "Templates", checks: templates },
    { heading: "Identity", checks: checkIdentity() },
    { heading: "Taste", checks: checkTaste() },
    { heading: "MCP", checks: checkMcp() },
    { heading: "Codex", checks: await checkCodex() },
    { heading: "Pi", checks: await checkPi() },
    { heading: "Cursor", checks: await checkCursor() },
    { heading: "Antigravity", checks: await checkAgy() },
    { heading: "Models", checks: checkModels() },
    { heading: "Scheduler", checks: checkScheduler() },
    {
      heading: "Install drift",
      checks: templatesComplete
        ? checkInstallDrift({
            scripts: join(getHivePaths().home, "scripts"),
            launchd: join(process.env.HOME || "", "Library", "LaunchAgents"),
          })
        : [],
    },
    { heading: "Memory schema", checks: await checkMemorySchema() },
    { heading: "Registered CLAUDE.md", checks: await checkStaleClaudeMd() },
    { heading: "Instruction files", checks: await checkInstructionFiles() },
    await checkProject(),
    { heading: "Build", checks: checkBuild() },
  ];

  for (const group of groups) {
    printGroup(group.heading, group.checks, verbose);
  }

  const all = groups.flatMap(g => g.checks);
  const passed = all.filter(c => c.status === "pass").length;
  const warnings = all.filter(c => c.status === "warn").length;
  const failures = all.filter(c => c.status === "fail").length;

  console.log();
  const parts: string[] = [];
  parts.push(`${passed} passed`);
  if (warnings > 0) parts.push(`\x1b[33m${warnings} warning${warnings > 1 ? "s" : ""}\x1b[0m`);
  if (failures > 0) parts.push(`\x1b[31m${failures} failure${failures > 1 ? "s" : ""}\x1b[0m`);
  console.log(`  ${parts.join(", ")}`);

  // Show details hint if there were issues and not verbose
  if (!verbose && (warnings > 0 || failures > 0)) {
    console.log("  Run with --verbose for details");
  }

  console.log();
  process.exit(failures > 0 ? 1 : 0);
}
