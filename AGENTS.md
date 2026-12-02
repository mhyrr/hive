# HIVE

Identity and project memory load via the user-level SessionStart hook at
`~/.claude/hooks/load-identity.sh` — no per-repo wiring needed. If identity
feels missing, run `hive doctor`.

Claude Code is the default interactive harness. Pi is optional via `hive -3`
/ `hive --pi`; HIVE injects identity with a generated `pi -e` extension and
Pi owns provider/model selection. Codex is optional via `hive -x` /
`hive --codex`; `hive init` wires `~/.codex/AGENTS.md`,
`[mcp_servers.hive]`, and a Codex SessionStart hook when Codex is installed.
Cursor CLI is optional via `hive -a` / `hive --cursor`. HIVE prepends the
canonical identity to Cursor's positional initial prompt. `hive init`
registers HIVE in `~/.cursor/mcp.json`; Cursor approval remains per project.
Antigravity CLI is optional via `hive -g` / `hive --agy`. agy loads always-on
rules from `~/.gemini/config/rules/` but cuts each file at 24 KB, so HIVE
splits identity into `hive-identity-NN.md` files (`src/lib/agy-wire.ts`) and
registers MCP with `agy mcp add`. agy owns model selection.

HIVE's MCP tools live in `src/mcp-server.ts`; each tool's description is its
contract. Claude Code defers them, so schemas load via ToolSearch on first use.

## Auth

HIVE defaults to **subscription OAuth** for detached Claude work. Detached
calls (the nightly pipeline's `claude --print`, `src/lib/claude.ts`) unset
`ANTHROPIC_API_KEY` before launch to enforce that default. If subscription
OAuth fails, the run fails — surface the failure, don't silently fall back.

On macOS the OAuth token lives in Keychain (`Claude Code-credentials` in
`login.keychain-db`). Detached subprocesses without a GUI session can hit
Keychain access errors, which claude surfaces as `ConnectionRefused`. That's
a real failure to expose, not paper over with an API key fallback.

Detached work has no API-key fallback. Interactive harnesses retain
their native authentication behavior.

One opt-in exception, chosen up front and never as a fallback (TK-168):
`HIVE_NIGHTLY_TRANSPORT=batch` sends every nightly call through the Message
Batches API (`src/lib/anthropic-batch.ts`) with `ANTHROPIC_API_KEY`, billed at
50% to the Console org linked to the Max plan's monthly API credit. If the key
is missing or a batch fails, the run fails. It never drops back to OAuth, and
the OAuth path never picks up the key. Batch calls wait in a queue (most finish
within an hour), so the per-call deadline defaults to 3h in this mode and
nightly.sh's whole-run cap must be raised to match.

## Development

- Runtime: Bun + TypeScript
- Build (deployable binaries): `bun build src/cli.ts --compile --outfile hive-bin`
  and `bun build src/mcp-server.ts --compile --outfile hive-mcp`. Use `--compile`,
  not `--target bun` — the latter emits a `// @bun` JS bundle that only runs via
  `bun <file>`, not a standalone executable, so it can't be installed as `hive`.
- Install a rebuilt binary: `rm ~/.local/bin/hive && cp hive-bin ~/.local/bin/hive`
  (rm-then-cp — overwriting in place trips the macOS cdhash cache and SIGKILLs the
  next run). Then `launchctl kickstart -k gui/$(id -u)/com.hive.dashboard` — the
  dashboard is long-lived and keeps serving the old binary's code until restarted.
  `~/.local/bin/hive-mcp` symlinks to the repo's `hive-mcp`.
- Templates: the binaries carry `templates/` inside them, and runtime code reads
  it only through `src/lib/templates.ts` (never `import.meta.dir`). After you
  add, rename or delete a template, or edit one, rebuild the binaries. After an
  add, rename or delete, also run `bun run scripts/gen-templates.ts` and commit
  `src/lib/templates.generated.ts`. `templates.test.ts` fails if you don't.
- Run CLI directly (no build): `bun run src/cli.ts <command>`
- Test MCP server: `echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0.0"}}}' | bun src/mcp-server.ts`

## Architecture

Two entry points:
- `src/cli.ts` — CLI (init, doctor, context/prompts, identity, project, stack, council, memory, ticket/tickets, goal, next, inbox, taste, dashboard) plus interactive harness routing (`hive` -> Claude Code, `hive -3` -> Pi, `hive -x` -> Codex, `hive -a` -> Cursor). The `memory` subcommand exposes the V1 nightly pipeline: `condition`, `extract-project`, `extract-reflections`, `verify`, `apply`, `nightly`.
- `src/mcp-server.ts` — MCP server.

Crown-jewel modules:
- `src/lib/council.ts` — parallel multi-model deliberation
- `src/lib/harness.ts` / `src/lib/pi-wire.ts` / `src/lib/codex-wire.ts` / `src/lib/cursor-wire.ts` — interactive harness selection and optional runtime wiring
- `src/lib/orchestrator.ts` — nightly pipeline (Pass A → B → C → V → F → P)
- `src/lib/verify.ts` — Opus verifier; the only path into `knowledge.md`
- `src/lib/memory.ts` — storage layer: BM25, decay, hashed supersede/merge primitives, candidates queue

Identity lives in `~/.hive/`. Nightly artifacts at `~/.hive/memory/runs/{DATE}/`.
See `docs/memory-architecture.md` for the read/write paths and pipeline diagram.
