# GSD for Qoder

![Release](https://img.shields.io/github/v/release/cainiao1992/gsd-qoder)

`gsd-qoder` is an Embeddable Orchestration System (EoS) that projects [GSD](https://github.com/open-gsd/gsd-core) — the spec-driven development system — into [Qoder](https://qoder.com) (Alibaba's AI coding product family, spanning Qoder CLI and Qoder Desktop). It is registered in the GSD EoS Registry and built against the GSD Host-Integration Interface. Running `gsd-qoder install` takes GSD's source commands, agents, skills and hooks and projects them into the Qoder config directory (`~/.qoder/` or `QODER_CONFIG_DIR`), which is shared by both the CLI and Desktop clients of the same region — so GSD's spec-driven workflows (spec authoring, planning, task decomposition, code review) are available everywhere you use Qoder, as `/gsd-*` slash commands and dispatchable subagents.

## Quick start (no install)

Run directly via `npx` without a global install:

```bash
npx -y github:cainiao1992/gsd-qoder install
```

This fetches the package on-the-fly, runs the interactive edition prompt, and projects GSD into your Qoder config directory. All commands work the same way:

```bash
npx -y github:cainiao1992/gsd-qoder uninstall
npx -y github:cainiao1992/gsd-qoder doctor
```

## Install

```bash
npm install --global github:cainiao1992/gsd-qoder
gsd-qoder install
```

Running `gsd-qoder install` interactively prompts you to choose a Qoder edition:

```
  Select your Qoder edition:
    1) Qoder International (qoder.com)   → ~/.qoder
    2) Qoder China (qoder.cn)            → ~/.qoder-cn

  Enter choice [1]:
```

- **Qoder International** (qoder.com) installs to `~/.qoder` — shared by Qoder CLI and Qoder Desktop
- **Qoder China** (qoder.cn) installs to `~/.qoder-cn` — shared by Qoder CLI CN and Qoder Desktop CN

Both editions are the same product; the only difference is the config directory. To skip the prompt, pass `--root` or set `QODER_CONFIG_DIR`:

```bash
# Explicit directory
gsd-qoder install --root ~/.qoder-cn

# Or via env var
QODER_CONFIG_DIR=~/.qoder-cn gsd-qoder install
```

In non-interactive environments (CI, pipes), the International edition (`~/.qoder`) is used by default.

To remove every file this package projected (tracked via the install manifest):

```bash
gsd-qoder uninstall
```

## Plugin mode

As an alternative to the traditional file-projection install, `gsd-qoder` packages GSD as a [Qoder Plugin](https://docs.qoder.com/cli/plugins.md) and installs it through a local marketplace — `qodercli plugins marketplace add` + `qodercli plugins install gsd-qoder@gsd-qoder-local`. Plugins are self-contained directories managed by the Qoder CLI — no manifest tracking or settings.json merging needed. The generated plugin carries commands, agents, skills and hooks, and bundles the `gsd-core/` runtime plus the package-root `scripts/` closure, so skill references and engine requires resolve inside the plugin cache (manifest at `.qoder-plugin/plugin.json`, marketplace manifest at `.qoder-plugin/marketplace.json`, per the [plugin reference](https://docs.qoder.com/cli/plugins-reference.md)).

```bash
# Generate + install as a user-level plugin through a local marketplace
gsd-qoder install --plugin

# Uninstall the plugin (removes the marketplace, its plugins, and the cache)
gsd-qoder uninstall --plugin
```

Plugin mode requires `qodercli` (or `qoderclicn` for the China edition) on PATH. The plugin is always installed at `user` scope (globally available across all projects). Qoder materializes the marketplace source at `<config>/plugins/cache/gsd-qoder-local/gsd-qoder/<version>`.

Three differences from the traditional install are worth knowing before choosing:

- **Names are plugin-namespaced.** Qoder registers plugin-provided agents and commands under the plugin name, so they surface as `/gsd-qoder:gsd-plan-phase` and `gsd-qoder:gsd-executor`, not `/gsd-plan-phase` and `gsd-executor`. Skills keep their bare names (`gsd-plan-phase`), and the runtime marker plus `hooks/hooks.json` are unaffected. Prose inside a GSD workflow that says "run `/gsd-execute-phase`" therefore does not match the registered name in plugin mode.
- **Content paths are baked to the plugin cache.** Qoder does not substitute `${QODER_PLUGIN_ROOT}` in skill/command/agent content, so the generator writes the resolved cache root into the projected shims (`_GSD_ENGINE_ROOT`) and ships `bin/gsd_run`, which Qoder puts on `PATH`. Without both, the shim falls through to a config dir the plugin does not populate and reports that `gsd-tools.cjs` was not found. Re-run `install --plugin` after changing `--root`.
- **The CLI owns the lifecycle.** No manifest and no `settings.json` merge: removing the marketplace also uninstalls its plugins, and `uninstall --plugin` drops the staged marketplace and cache.

The generated plugin can be checked against Qoder's own validator before installing:

```bash
qodercli plugins validate <config>/gsd-qoder-plugin/plugins/gsd-qoder --strict   # 0 errors, 0 warnings for a correct build
```

## Commands

| Command | Description |
|---|---|
| `gsd-qoder install` | Project GSD commands + agents + skills + hooks into the Qoder config directory, bundle the `gsd-core/` engine with its `qoder` runtime marker, wire hooks into `settings.json`, and write the install manifest. |
| `gsd-qoder uninstall` | Remove every file recorded in the manifest and drop GSD hook entries from `settings.json`; leaves anything GSD didn't project untouched. |
| `gsd-qoder descriptor` | Print the EoS descriptor (the 9 host-integration axis values) as JSON. `axes.dispatch` is the structured ADR-1239 object here; the EoS Registry entry carries a human summary string in that field instead. |
| `gsd-qoder doctor` | Diagnose the local install: verify gsd-core is present, run the handshake, report projection counts, and fail if `hooks.json` references a script the projection does not ship. |

## Axis provenance

Each GSD host-integration axis, the negotiated value, and the source it was derived from. ADR-1239 defines **eight required axes** under `interactions.axes` plus the optional ninth, `effortSurface` (added by amendment #2481); this integration declares all nine, and the `dispatch` sub-fields individually. Qoder moved its CLI docs from `/en/cli/*` to `/cli/*`; the links below are the current canonical paths (verified against https://docs.qoder.com/llms.txt).

| Axis | Value | Source | Evidence |
|---|---|---|---|
| embeddingMode | declarative | https://docs.qoder.com/cli/Skills.md | SKILL.md files with YAML frontmatter, discovered from `~/.qoder/skills/{skill-name}/SKILL.md` (user level) or `.qoder/skills/…` (project level) |
| commandSurface | slash-file | https://docs.qoder.com/cli/commands.md | Commands are markdown files under `~/.qoder/commands/<name>.md`; the invocation name is derived from the file path (subdirectories register as `:` namespaces) and `frontmatter.name` is display-only |
| dispatch.subagentToolkit | full | https://docs.qoder.com/cli/subagent.md | "Omitted means use the current available tool set; `*` means all tools" |
| dispatch.backgroundDispatch | true | https://docs.qoder.com/cli/subagent.md | "When background Subagent sessions are enabled, independent work can also run in the background and notify the main session later"; `background` is a per-agent frontmatter field |
| dispatch.isolation | none | ADR-1239 §2584 + https://docs.qoder.com/cli/subagent.md | Closed vocabulary `harness-worktree` / `orchestrator-worktree` / `none`. Qoder documents `isolation: worktree` as per-agent frontmatter and offers `qodercli --worktree` / `--cwd` at startup, but the engine resolves this axis from its own registry (`registry.runtimes[runtimeId]`, 19 runtimes, no `qoder` entry), so the declared value here is not what runs. The install writes a `qoder` runtime marker to keep that resolution fail-closed at `none` rather than falling through to `claude`/`harness-worktree` |
| dispatch.maxDepth | undocumented | https://docs.qoder.com/cli/subagent.md | Nesting is tool-availability-driven ("Yes, if the `Agent` tool remains available"); no numeric depth cap documented. The sentinel fail-closes to `0`, which makes `shouldFlattenDispatch` return `true` — the same outcome GSD reaches for codex/opencode/kimi, whose documented `maxDepth: 1` is also consumed by the backgrounded orchestrator |
| dispatch.maxConcurrency | undocumented | ADR-1239 §3672 + https://docs.qoder.com/cli/subagent.md | "Qoder CLI can dispatch multiple independent Subagents in parallel" with no numeric ceiling documented, so the sentinel is carried rather than a guessed integer; it fail-closes to `1`. Matches how gsd-core declares codex, opencode and kimi |
| modelMode | passive | https://docs.qoder.com/cli/sdk/references.md | The SDK exposes an async message stream (`query()` / `QoderSDKClient.openSession()`); the host owns the conversation loop |
| hookBus | host | https://docs.qoder.com/cli/hooks.md | "Hooks let you intercept the Agent's main execution flow at key points in Qoder CLI"; config lives in `~/.qoder/settings.json` |
| transport | mcp | https://docs.qoder.com/cli/mcp-servers.md | MCP is built-in (`qodercli mcp add`); transports: stdio / sse / http / ws |
| runtime | node | https://www.npmjs.com/package/@qoder-ai/qodercli | Ships as the npm package `@qoder-ai/qodercli`; Node.js 18+ |
| effortSurface | argv | https://docs.qoder.com/cli/model.md | `--reasoning-effort` startup flag (levels: low / medium / high / xhigh / max); `/effort` TUI command |

## Sources consulted

- https://docs.qoder.com/llms.txt — documentation index; source of every path below
- https://docs.qoder.com/cli/overview.md
- https://docs.qoder.com/cli/quickstart.md
- https://docs.qoder.com/cli/commands.md
- https://docs.qoder.com/cli/Skills.md
- https://docs.qoder.com/cli/subagent.md
- https://docs.qoder.com/cli/hooks.md
- https://docs.qoder.com/cli/hooks-reference.md
- https://docs.qoder.com/cli/mcp-servers.md
- https://docs.qoder.com/cli/model.md
- https://docs.qoder.com/cli/settings.md
- https://docs.qoder.com/cli/settings-reference.md
- https://docs.qoder.com/cli/plugins.md
- https://docs.qoder.com/cli/plugins-reference.md
- https://docs.qoder.com/cli/builtins-reference.md
- https://docs.qoder.com/cli/sdk/references.md
- https://github.com/open-gsd/gsd-core/blob/next/docs/registries/README.md — EoS entry schema and submission process
- https://github.com/open-gsd/gsd-core/blob/next/docs/adr/1239-gsd-embeddable-orchestration-engine.md — the host-integration contract (axes, sub-field negotiate/fail-closed rules, amendments #2481 / #2584 / #3672)
- https://www.npmjs.com/package/@qoder-ai/qodercli

## Known limitations

- **GSD runs flattened on Qoder** — `dispatch.maxDepth` is `undocumented` because Qoder states no numeric nesting cap, and ADR-1239 fail-closes that sentinel to `0`, so `dispatch-should-flatten` returns `true`. Plan and execute phases therefore run inline instead of being dispatched to background agents. This is GSD's deliberate fail-closed behaviour, not a projection gap: gsd-core declares `maxDepth: 1` for codex/opencode/kimi and those flatten too (a budget of 1 is consumed by the backgrounded orchestrator itself). Only claude, at `5`, escapes it. Unlocking nesting would require sourcing a real depth from Qoder rather than guessing one.
- **dispatch.isolation resolves to none — enforced, not just declared** — the engine does not read this integration's axes for isolation. `query dispatch-isolation` resolves the runtime (`GSD_RUNTIME` → `config.runtime` → install marker → `claude`), then reads `dispatch.isolation` from its **own** capability registry, which ships 19 runtimes and has no `qoder` entry. Two consequences:
  - Without the `.gsd-runtime` marker the chain falls through to `claude`, and the engine answers `harness-worktree` with `harnessFlag: isolation="worktree"` — a dispatch argument Qoder's Agent tool does not accept, since Qoder takes worktree isolation as per-agent-definition frontmatter. The install therefore writes `qoder` into the marker, which makes the unknown runtime fail closed to `none` (sequential waves) instead of claiming an isolation primitive the host does not honour.
  - Declaring `harness-worktree` or `orchestrator-worktree` in `QODER_AXES` would change nothing at runtime until gsd-core adds a `qoder` registry entry carrying the corresponding `harnessIsolationFlag` or `orchestratorExec` data. Qoder does expose `qodercli --worktree` / `--cwd`, so `orchestrator-worktree` is the plausible target if that entry ever lands.
- **Hook set follows gsd-core automatically** — the scripts to ship are derived from gsd-core's `hooks/hooks.json` on every install; there is no filename list to maintain here. A referenced script is shipped when it is portable, i.e. it has no module-top-level `require()` resolving outside `hooks/`. Accepted scripts pull in their `hooks/lib/` closure by static analysis. Two categories are skipped: `gsd-check-update*.js` by product decision (GSD's npm self-update has no meaning inside Qoder and would add a network call per session), and `gsd-agent-isolation-guard.js` on portability grounds (top-level `require('../gsd-core/bin/*')` of tsc build artifacts). Skipped entries are dropped from `settings.json` so it never points at a missing file; `gsd-qoder doctor` lists every skip with its reason.
- **Two hook dependencies degrade to fallbacks** — `gsd-context-monitor.js` and `gsd-worktree-path-guard.js` optionally require `../gsd-core/bin/*` inside `try/catch`. Outside a source build those requires fail: the former falls back from the GSD runtime clock to `new Date()`, the latter keeps an identity `readOnlyGitEnv`. Safety guards are unaffected.

## How it works

1. Depends on `@opengsd/gsd-core` (installed automatically as a regular npm dependency).
2. Reads GSD's source commands, agents, skills, and hooks from the gsd-core package.
3. Applies the gsd-core engine's conversion rules for the Qoder runtime (path and command rewrites, frontmatter sanitization, branding).
4. Writes projected files to `~/.qoder/commands/` (flat `gsd-<name>.md` → `/gsd-<name>`), `~/.qoder/agents/`, `~/.qoder/skills/`, and `~/.qoder/hooks/` (the scripts `hooks.json` invokes, plus the `hooks/lib/` helpers they require — discovered, not listed).
   GSD command bodies use the `$ARGUMENTS` placeholder, which Qoder's docs do not mention. Verified against Qoder CLI 1.1.107 (inspecting the persisted session transcript, with model inference blocked): the placeholder is substituted locally before the prompt is sent, including multi-token arguments — `/gsd-plan-phase 3 --auto` reached the prompt as `3 --auto`. Bodies are therefore projected verbatim.
5. Bundles the `gsd-core/` engine into `~/.qoder/gsd-core/`. Every projected skill opens with a `gsd_run` shim that resolves `<configDir>/gsd-core/bin/gsd-tools.cjs` first, so shipping agents and skills without the engine would leave every workflow unable to reach it.
6. Writes `~/.qoder/gsd-core/.gsd-runtime` containing `qoder`. The engine reads this marker to identify its host; see the `dispatch.isolation` limitation below for why that matters.
7. Merges GSD hook events into `settings.json` (preserves existing user hooks, deduplicates).
8. Tracks installed files in `.gsd-qoder-manifest.json` for clean uninstall. Engine runtime state under `~/.qoder/.gsd/` (e.g. the dispatch-isolation sentinel) is written by the engine during use and is deliberately left alone.

## License

Apache-2.0
