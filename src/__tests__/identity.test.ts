import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assembleIdentity } from "../lib/identity";

// ---------------------------------------------------------------------------
// Fixture: a self-contained ~/.hive scaffold + project so assembleIdentity
// has something to work with.
// ---------------------------------------------------------------------------

let tempHive: string;
let tempCwd: string;
let originalHiveHome: string | undefined;
let originalCwd: string;

async function seedHive(hiveDir: string, projectId: string, projectPath: string): Promise<void> {
  await mkdir(hiveDir, { recursive: true });

  // Soul stack — minimal but distinguishable per file
  await writeFile(join(hiveDir, "SOUL.md"), "# soul-marker\n");
  await writeFile(join(hiveDir, "IDENTITY.md"), "# identity-marker\n- Name: TestMaya\n");
  await writeFile(join(hiveDir, "SELF.md"), "# self-marker\n");
  await writeFile(join(hiveDir, "AGENTS.md"), "# agents-marker\n");
  await writeFile(join(hiveDir, "TRUST.md"), "# trust-marker\n");

  // Project registration
  const projDir = join(hiveDir, "projects", projectId);
  await mkdir(projDir, { recursive: true });
  await writeFile(join(projDir, "config.md"), `---\nname: ${projectId}\npath: ${projectPath}\n---\n`);

  // Project memory index
  const memDir = join(hiveDir, "memory", "projects", projectId);
  await mkdir(memDir, { recursive: true });
  await writeFile(join(memDir, "_index.md"), "# project-memory-marker\n");

  // Taste layer — principles.md is the only artifact in V1.
  const tasteDir = join(hiveDir, "taste");
  await mkdir(tasteDir, { recursive: true });
  await writeFile(join(tasteDir, "principles.md"), "# taste-principles-marker\n");

  // Swappable persona register (default: dry).
  const personasDir = join(hiveDir, "personas");
  await mkdir(personasDir, { recursive: true });
  await writeFile(join(personasDir, "dry.md"), "# persona-dry-marker\n");
  await writeFile(join(personasDir, "skeptic.md"), "# persona-skeptic-marker\n");
}

beforeEach(async () => {
  tempHive = await mkdtemp(join(tmpdir(), "hive-identity-test-hive-"));
  tempCwd = await mkdtemp(join(tmpdir(), "hive-identity-test-proj-"));
  originalHiveHome = process.env.HIVE_HOME;
  originalCwd = process.cwd();
  process.env.HIVE_HOME = tempHive;
  await seedHive(tempHive, "testproj", tempCwd);
  process.chdir(tempCwd);
});

afterEach(async () => {
  process.chdir(originalCwd);
  if (originalHiveHome) process.env.HIVE_HOME = originalHiveHome;
  else delete process.env.HIVE_HOME;
  await rm(tempHive, { recursive: true, force: true });
  await rm(tempCwd, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// assembleIdentity — section presence + ordering
// ---------------------------------------------------------------------------

describe("assembleIdentity", () => {
  test("emits all four sections in canonical order", async () => {
    const out = await assembleIdentity();

    const markers = [
      "soul-marker",
      "identity-marker",
      "self-marker",
      "agents-marker",
      "trust-marker",
      "project-memory-marker",
      "taste-principles-marker",
    ];
    const positions = markers.map((m) => out.indexOf(m));
    for (const [i, m] of markers.entries()) {
      expect(positions[i], `section "${m}" should be present`).toBeGreaterThan(-1);
    }
    for (let i = 1; i < positions.length; i++) {
      expect(
        positions[i]!,
        `"${markers[i]}" should come after "${markers[i - 1]}"`,
      ).toBeGreaterThan(positions[i - 1]!);
    }
  });

  test("taste layer is the LAST section (loudest in system prompt)", async () => {
    const out = await assembleIdentity();
    const tasteIdx = out.indexOf("taste-principles-marker");
    // Nothing of substance after taste — only trailing whitespace allowed.
    const tail = out.slice(tasteIdx + "taste-principles-marker".length);
    expect(tail.trim()).toBe("");
  });

  test("loads only principles.md — no per-domain applications layer in V1", async () => {
    const out = await assembleIdentity();
    expect(out).toContain("taste-principles-marker");
  });

  test("persona slot is absent unless includePersona", async () => {
    const out = await assembleIdentity();
    expect(out).not.toContain("persona-dry-marker");
  });

  test("includePersona appends the register last — the loudest slot", async () => {
    const out = await assembleIdentity({ includePersona: true });
    expect(out).toContain("persona-dry-marker");
    const personaIdx = out.indexOf("persona-dry-marker");
    const selfIdx = out.indexOf("self-marker");
    const tasteIdx = out.indexOf("taste-principles-marker");
    expect(personaIdx).toBeGreaterThan(selfIdx);
    expect(personaIdx).toBeGreaterThan(tasteIdx);
    // Nothing of substance after the register — only trailing whitespace.
    const tail = out.slice(personaIdx + "persona-dry-marker".length);
    expect(tail.trim()).toBe("");
  });

  test("explicit persona name overrides the default", async () => {
    const out = await assembleIdentity({ includePersona: true, persona: "skeptic" });
    expect(out).toContain("persona-skeptic-marker");
    expect(out).not.toContain("persona-dry-marker");
  });

  test("unknown persona falls back to the default register", async () => {
    const out = await assembleIdentity({ includePersona: true, persona: "does-not-exist" });
    expect(out).toContain("persona-dry-marker");
  });

  test("cursor harness uses the Claude-style stack hint", async () => {
    const cursor = await assembleIdentity({ harness: "cursor" });
    const claude = await assembleIdentity({ harness: "claude" });
    expect(cursor).toBe(claude);
  });

  test("task agents receive the same prompt except for Maya's file", () => {
    const emit = (...args: string[]) => spawnSync(
      "bun", [join(import.meta.dir, "../../src/cli.ts"), "identity", "emit", ...args],
      { cwd: tempCwd, env: { ...process.env, HIVE_HOME: tempHive }, encoding: "utf-8" },
    );
    const maya = emit();
    const agent = emit("--role", "agent");
    expect(maya.status).toBe(0);
    expect(agent.status).toBe(0);
    expect(maya.stdout).toContain("TestMaya");
    expect(agent.stdout).not.toContain("TestMaya");
    expect(agent.stdout).toBe(maya.stdout.replace("# identity-marker\n- Name: TestMaya\n\n---\n\n", ""));
    expect(emit("--role", "unknown").status).not.toBe(0);
  });

  test("identity emit accepts --harness cursor", () => {
    const repoRoot = join(import.meta.dir, "..", "..");
    const result = spawnSync(
      "bun",
      [join(repoRoot, "src", "cli.ts"), "identity", "emit", "--harness", "cursor"],
      {
        cwd: tempCwd,
        env: { ...process.env, HIVE_HOME: tempHive },
        encoding: "utf-8",
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("identity-marker");
    expect(result.stderr).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Drift guard: the SessionStart hook (template) must produce byte-identical
// output to assembleIdentity(). This is the test that prevents the bash and
// TypeScript paths from drifting again — break this test if you change either.
// ---------------------------------------------------------------------------

describe("hook ↔ assembleIdentity parity", () => {
  test("template hook output equals assembleIdentity() output", async () => {
    const repoRoot = join(import.meta.dir, "..", "..");
    const hookPath = join(repoRoot, "templates", "hooks", "load-identity.sh");
    const hiveBin = join(repoRoot, "hive-bin");

    if (!existsSync(hiveBin)) {
      console.warn("hive-bin not found; skipping parity test. Run: bun build src/cli.ts --compile --outfile hive-bin");
      return;
    }

    // The hook resolves `hive` via PATH lookup. Point PATH at a tempdir
    // containing only our just-built binary so we know exactly which one runs.
    const binDir = await mkdtemp(join(tmpdir(), "hive-identity-test-bin-"));
    const { symlinkSync } = await import("node:fs");
    try {
      symlinkSync(hiveBin, join(binDir, "hive"));
    } catch { /* already linked */ }

    try {
      // Strip the dedup guard: hive-launched sessions set HIVE_IDENTITY_IN_PROMPT=1,
      // which makes the hook exit early with empty output.
      const hookEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, HIVE_HOME: tempHive };
      delete hookEnv.HIVE_IDENTITY_IN_PROMPT;
      const hookResult = spawnSync("bash", [hookPath], {
        cwd: tempCwd,
        env: hookEnv,
        encoding: "utf-8",
      });
      expect(hookResult.status).toBe(0);

      // The hook runs `hive identity emit`, an interactive path that includes
      // the persona slot — compare against the same.
      const direct = await assembleIdentity({ includePersona: true });
      expect(hookResult.stdout).toBe(direct);
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("live ~/.claude/hooks/load-identity.sh matches the template", async () => {
    const realHome = process.env.HOME;
    if (!realHome) return;

    const livePath = join(realHome, ".claude", "hooks", "load-identity.sh");
    const repoRoot = join(import.meta.dir, "..", "..");
    const templatePath = join(repoRoot, "templates", "hooks", "load-identity.sh");

    if (!existsSync(livePath) || !existsSync(templatePath)) return;

    const liveContent = await readFile(livePath, "utf-8");
    const templateContent = await readFile(templatePath, "utf-8");
    expect(liveContent).toBe(templateContent);
  });

  test("on-disk template byte-equals embedded LOAD_IDENTITY_HOOK constant", async () => {
    const repoRoot = join(import.meta.dir, "..", "..");
    const templatePath = join(repoRoot, "templates", "hooks", "load-identity.sh");
    const { LOAD_IDENTITY_HOOK } = await import("../lib/identity-hook-template");
    const diskContent = await readFile(templatePath, "utf-8");
    expect(diskContent).toBe(LOAD_IDENTITY_HOOK);
  });
});
