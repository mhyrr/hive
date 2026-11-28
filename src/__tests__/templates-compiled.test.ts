/**
 * The compiled binary, run away from the repo with a temporary HOME and
 * HIVE_HOME (TK-118).
 *
 * A temporary HOME does not contain `launchctl`: `hive init` would load its
 * jobs into the real user's launchd. So the child gets a PATH that holds a
 * recording stub and /usr/bin only. The real launchctl is in /bin. That PATH
 * also hides codex, pi and cursor-agent.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const templatesRoot = join(repoRoot, "templates");
const template = (key: string): string => readFileSync(join(templatesRoot, key), "utf-8");

const SLOW = 60_000;

let scratch: string;
let stubs: string;
let binary: string;

function compile(sourceRoot: string, outfile: string): void {
  const built = Bun.spawnSync(
    [process.execPath, "build", join(sourceRoot, "src", "cli.ts"), "--compile", "--outfile", outfile],
    { cwd: scratch },
  );
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
}

type Sandbox = { home: string; hiveHome: string; launchctlLog: string };

function sandbox(name: string): Sandbox {
  const root = join(scratch, name);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { home, hiveHome: join(root, "hive"), launchctlLog: join(root, "launchctl.log") };
}

function run(command: string[], box: Sandbox, extraEnv: Record<string, string> = {}) {
  // Built from nothing, so no key or binary override from the real shell leaks in.
  const result = Bun.spawnSync(command, {
    cwd: box.home,
    env: {
      HOME: box.home,
      HIVE_HOME: box.hiveHome,
      PATH: `${stubs}:/usr/bin`,
      LAUNCHCTL_LOG: box.launchctlLog,
      ...extraEnv,
    },
  });
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

const fromSource = [process.execPath, join(repoRoot, "src", "cli.ts")];

/** Every file under a directory, keyed by relative path. */
function tree(root: string): Record<string, string> {
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  return Object.fromEntries(files.map((path) => [relative(root, path), readFileSync(path, "utf-8")]));
}

function writeStub(name: string, body: string): void {
  writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(stubs, name), 0o755);
}

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "hive-compiled-")));
  stubs = join(scratch, "stubs");
  mkdirSync(stubs);
  writeStub("launchctl", 'echo "$*" >> "$LAUNCHCTL_LOG"');
  binary = join(scratch, "hive-under-test");
  compile(repoRoot, binary);
}, SLOW);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("compiled binary templates", () => {
  test("init installs one file of each kind, and keeps files that exist", () => {
    const box = sandbox("init");
    const first = run([binary, "init", "--name=Tess"], box);
    expect(first.stderr).toBe("");
    expect(first.status).toBe(0);

    const filled = (key: string) => template(key).replaceAll("{{userName}}", "Tess");
    const installed: Array<[path: string, expected: string]> = [
      [join(box.hiveHome, "SOUL.md"), filled("SOUL.md")],
      [join(box.hiveHome, "personas", "dry.md"), filled("personas/dry.md")],
      [join(box.home, ".claude", "agents", "browser-verifier.md"), template("agents/browser-verifier.md")],
      [
        join(box.home, ".claude", "skills", "context-audit", "references", "patterns.md"),
        template("skills/context-audit/references/patterns.md"),
      ],
      [join(box.home, ".claude", "hooks", "load-identity.sh"), template("hooks/load-identity.sh")],
      [join(box.hiveHome, "scripts", "nightly.sh"), template("scripts/nightly.sh")],
      [
        join(box.home, "Library", "LaunchAgents", "com.hive.nightly.plist"),
        template("launchd/com.hive.nightly.plist"),
      ],
    ];
    for (const [path, expected] of installed) {
      expect(readFileSync(path, "utf-8")).toBe(expected);
    }
    for (const path of [
      join(box.hiveHome, "scripts", "nightly.sh"),
      join(box.home, ".claude", "hooks", "load-identity.sh"),
    ]) {
      expect(statSync(path).mode & 0o777).toBe(0o755);
    }
    // The stub took every load, so the real launchd saw none of them.
    expect(readFileSync(box.launchctlLog, "utf-8").trim().split("\n").sort()).toEqual(
      ["dashboard", "nightly", "sync", "taste-review"].map(
        (job) => `load ${join(box.home, "Library", "LaunchAgents", `com.hive.${job}.plist`)}`,
      ),
    );

    for (const [path] of installed) writeFileSync(path, "edited by hand\n");
    const second = run([binary, "init", "--name=Tess"], box);
    expect(second.status).toBe(0);
    for (const [path] of installed) {
      expect(readFileSync(path, "utf-8")).toBe("edited by hand\n");
    }
  }, SLOW);

  test("stack install and stack list match the source run", () => {
    const results = [
      { box: sandbox("stack-compiled"), command: [binary] },
      { box: sandbox("stack-source"), command: fromSource },
    ].map(({ box, command }) => {
      const install = run([...command, "stack", "install", "elixir"], box);
      expect(install.stderr).toBe("");
      expect(install.status).toBe(0);
      const list = run([...command, "stack", "list"], box);
      expect(list.status).toBe(0);
      const anonymous = (text: string) => text.replaceAll(box.hiveHome, "$HIVE_HOME");
      return {
        install: anonymous(install.stdout),
        list: anonymous(list.stdout),
        files: tree(join(box.hiveHome, "stacks", "elixir")),
      };
    });

    const [compiled, source] = results;
    expect(compiled).toEqual(source!);
    expect(compiled!.files).toEqual(tree(join(templatesRoot, "stacks", "elixir")));
    expect(compiled!.list).toContain("elixir  (8 skills, not synced) [canned]");
    expect(compiled!.list).toContain("hive stack install typescript");
  }, SLOW);

  test("--bare points claude at the installed MCP server", () => {
    const box = sandbox("bare");
    const captured = join(box.home, "captured-mcp.json");
    writeStub(
      "claude",
      'while [ $# -gt 0 ]; do if [ "$1" = "--mcp-config" ]; then /usr/bin/tee "$CAPTURE" < "$2" >/dev/null; fi; shift; done',
    );
    const env = { ANTHROPIC_API_KEY: "not-a-key", CAPTURE: captured };

    const without = run([binary, "--bare", "hi"], box, env);
    expect(without.status).not.toBe(0);
    expect(without.stderr).toContain("no HIVE MCP server at");

    const mcpBin = join(box.home, ".local", "bin", "hive-mcp");
    mkdirSync(dirname(mcpBin), { recursive: true });
    writeFileSync(mcpBin, "");
    const withServer = run([binary, "--bare", "hi"], box, env);
    expect(withServer.status).toBe(0);
    expect(JSON.parse(readFileSync(captured, "utf-8")).mcpServers.hive).toEqual({
      type: "stdio",
      command: mcpBin,
      args: [],
    });
    rmSync(join(stubs, "claude"));
  }, SLOW);

  test("a build with a missing manifest entry fails and names the file", () => {
    const broken = join(scratch, "broken-source");
    cpSync(join(repoRoot, "src"), join(broken, "src"), { recursive: true });
    cpSync(templatesRoot, join(broken, "templates"), { recursive: true });
    // A worktree has no node_modules of its own; link the one Bun resolves from here.
    const dependency = Bun.resolveSync("marked", repoRoot);
    const marker = `${sep}node_modules${sep}`;
    const modules = dependency.slice(0, dependency.indexOf(marker) + marker.length - 1);
    symlinkSync(modules, join(broken, "node_modules"));

    // A launchd plist: init used to read these inside a try that hid any error.
    const manifest = join(broken, "src", "lib", "templates.generated.ts");
    const source = readFileSync(manifest, "utf-8");
    const without = source.replace(/^ {2}"launchd\/com\.hive\.nightly\.plist": .*\n/m, "");
    expect(without).not.toBe(source);
    writeFileSync(manifest, without);

    const brokenBinary = join(scratch, "hive-broken");
    compile(broken, brokenBinary);

    const box = sandbox("broken");
    const init = run([brokenBinary, "init", "--name=Tess"], box);
    expect(init.status).not.toBe(0);
    expect(init.stderr).toContain("Missing template: templates/launchd/com.hive.nightly.plist");
    expect(init.stdout).not.toContain("Initialized hive home");
    expect(existsSync(join(box.home, "Library", "LaunchAgents", "com.hive.nightly.plist"))).toBe(false);

    const doctor = run([brokenBinary, "doctor"], box);
    expect(doctor.stdout).toContain("Missing template: templates/launchd/com.hive.nightly.plist");
  }, SLOW);
});
