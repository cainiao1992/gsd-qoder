# AGENTS.md — gsd-qoder

Guidance for any AI coding agent working in this repo. Read this before editing.

## What this is

`gsd-qoder` is a GSD **Embeddable Orchestration System (EoS)** package. It is *not* an application — it is a thin CLI that projects GSD's source commands + agents + skills + hooks (from the `@opengsd/gsd-core` npm dependency) into a Qoder config directory (`~/.qoder` or `~/.qoder-cn`), which is shared by both the Qoder CLI and Qoder Desktop clients of the same region. Claude → Qoder conversions are applied along the way. It is registered in the GSD EoS Registry and built against the GSD Host-Integration Interface.

Four source files, all CommonJS (`.cjs`), zero runtime dependencies, Node 18+.

## Layout

```
bin/gsd-qoder.cjs   — CLI entry point: install / uninstall / descriptor / doctor
src/eos.cjs         — host-integration handshake; declares Qoder's 9 axes, loads gsd-core SDK
src/projection.cjs  — reads gsd-core commands/agents/skills/hooks, applies conversions, emits { relativePath, content } artifacts
src/plugin.cjs      — Qoder Plugin builder; wraps projection output into a self-contained plugin directory plus a one-plugin local marketplace manifest
README.md           — user docs + authoritative § Axis provenance (cites docs.qoder.com/cli/*)
node_modules/@opengsd/gsd-core/ — source read by projection (commands/, agents/, skills/, hooks/); never edit, it's a dependency
```

## Commands

```bash
npm run lint      # node --check on all 4 source files — run before every commit
npm test          # node --test (see tests/projection.test.cjs)
                   # bin/gsd-qoder.cjs exports parseArgs, resolveRoot, resolveMode, resolvePluginBinary,
                   # sha256, atomicWrite, readManifest, writeManifest, pluginStageDir, pluginId, main —
                   # pure helpers, NOT frozen (unlike src/*).
npm run prepack   # lint + test
./bin/gsd-qoder.cjs doctor                       # verify gsd-core + protocol ≥ 1 + projection has no dangling hook
./bin/gsd-qoder.cjs install --root /tmp/qtest --force   # traditional install into a throwaway dir
./bin/gsd-qoder.cjs install --plugin --root ~/.qoder-cn  # stage a local marketplace + install as user plugin
```

No build step. Always `npm run lint` after touching a `.cjs` file.

## Architecture boundaries (do not cross)

- **`bin/` is the only layer that touches the filesystem and the user.** It writes files, prints, parses argv, reads stdin, owns the manifest. `src/` must stay pure and side-effect-free so it stays unit-testable.
- **`src/eos.cjs`** owns the handshake and the 9 `QODER_AXES`. Axis values are negotiated against `@opengsd/gsd-core`'s compiled SDK; every value must trace to a cited source — ADR-1239 for the contract, Qoder docs for the host's behaviour (see README § Axis provenance). Do not invent axis values. `initialize()` hard-asserts the negotiated profile is `declarative-cli` — if an axis edit drifts the profile, `install` and `doctor` throw at runtime.
- **`dispatch` sub-fields negotiate independently and fail closed.** ADR-1239 resolves each one with its own floor (`SAFE_DEFAULTS.dispatch`), so an `undocumented` value degrades only itself:
  - `maxDepth: 'undocumented'` → `0` → `shouldFlattenDispatch()` returns `true` → GSD runs plan/execute inline, never dispatching background agents. Only claude (`maxDepth: 5`) escapes flattening among the shipped hosts; codex/opencode/kimi declare `1` and flatten too.
  - `maxConcurrency: 'undocumented'` → `1`. gsd-core declares the same sentinel for codex/opencode/kimi; never substitute a guessed integer.
  - `isolation: 'harness-worktree'` — closed vocabulary is `harness-worktree` / `orchestrator-worktree` / `none`; see the deferred-work note on why the negotiated value and the applied value differ.
  Verify any edit by printing `ctx.negotiation.effective.dispatch` and `ctx.negotiation.warnings`; the engine reports each degradation with its own message.
- **`src/projection.cjs` owns the Qoder projection and reuses gsd-core's conversion engine.** gsd-core ships no `qoder` runtime descriptor, so `loadEngine()` registers a local descriptor in-process and `buildGsdCoreArtifacts()` appends the same descriptor to the bundled `capability-registry.cjs` (plus the static `runtime-name-policy.cjs` / `model-catalog.cjs` tables). Text conversion therefore runs through upstream `_applyRuntimeRewrites` (`branded-lookahead-own-derived`), `transformContentToHyphen`, `_restoreClaudeGlobalAtRefTilde`, and `computePathPrefix`; only Qoder-specific leftovers the descriptor does not model (env var names, the bare `./.claude` relative form, the quoted `'.claude'` hook literal) stay local. Engine code ships verbatim apart from the registry/tables patch — never blanket-convert it, or other runtimes' descriptors are corrupted.
- **`src/projection.cjs` owns hook discovery — there is no filename list.** `discoverHookScripts()` reads `hooks/hooks.json`, seeds on every script it invokes, and ships a seed when it is *portable*: no module-top-level `require()` resolving outside `hooks/`. Seeds also include every `hooks/` file the engine requires directly (e.g. `gsd-tools.cjs` → `hooks/lib/isolation-sentinel.js`), which `hooks.json` never mentions. Accepted seeds are expanded through their in-`hooks` closure (relative requires like `./lib/hook-exit.js`, plus sibling scripts built via `path.join(__dirname, …)`). `buildHooksConfig()` filters `settings.json` against the same set, so config and artifacts can never disagree. Only `UNSUPPORTED_HOOKS` is a manual list, and it is a *product* decision, not a portability one. **Do not reintroduce a hardcoded hook list** — the whole point is that a gsd-core update needs no edit here. `doctor` prints every skip with its reason.
- **The engine ships with the projection, in both modes.** `buildGsdCoreArtifacts()` bundles `gsd-core/` (692 files) plus `gsd-core/VERSION` (written the way the official installer does — `update-context` and capability gates read it), the extensionless `bin/gsd_run` launcher, and the package-root `scripts/` files the engine requires at runtime — `discoverPackageScripts()` derives them from require() call sites (e.g. `command-roster.cjs` → `scripts/fix-slash-commands.cjs`, loaded by every `gsd-tools` invocation; `undo-commit-selection.cjs` → `scripts/release-notes/conventional-title.cjs`) and follows their relative closure, because every projected skill opens with a `gsd_run` shim that resolves `<configDir>/gsd-core/bin/gsd-tools.cjs` before any fallback — agents and skills without the engine cannot reach it. The plugin builder passes `transform: convertToPluginPaths` so the same walk rewrites config-dir paths to the resolved plugin cache root; the walk itself lives in `projection.cjs` and is not duplicated.
- **The runtime marker is load-bearing, not decoration.** `gsd-core/.gsd-runtime` containing `qoder` is what keeps the engine's `resolveActiveRuntime()` chain (`GSD_RUNTIME` → `config.runtime` → marker → `claude`) from falling through to `claude`. Without it `query dispatch-isolation` answers `harness-worktree` with `harnessFlag: isolation="worktree"`, and the scheduler would pass an argument Qoder's Agent tool does not accept. **Never drop this artifact**, and never point it at a runtime name the shipped registry does not know unless you intend the fail-closed path.
- **`src/plugin.cjs`** owns Qoder Plugin directory generation. It reuses `projection.cjs` for commands/agents/skills/hook-scripts/engine and adds `.qoder-plugin/plugin.json`, `.qoder-plugin/marketplace.json`, wrapped `hooks.json` with `${QODER_PLUGIN_ROOT}`, and the plugin-root `bin/gsd_run` launcher. The CLI stages that marketplace under `<config>/gsd-qoder-plugin`, installs `gsd-qoder@gsd-qoder-local`, and Qoder materializes it at `<config>/plugins/cache/gsd-qoder-local/gsd-qoder/<version>`. Because Qoder does not substitute `${QODER_PLUGIN_ROOT}` in skill/command/agent content, the builder bakes the resolved cache root into the shims (`_GSD_ENGINE_ROOT`); hook commands keep the variable, which Qoder injects. `bin/` is on Qoder's PATH, so `bin/gsd_run` is the last resolution branch. Re-run `install --plugin` after changing `--root`, or the baked paths go stale.
- **Plugin mode namespaces agents and commands.** `qodercli plugins validate` reports plugin agents and commands as `gsd-qoder:gsd-<stem>` while skills stay bare (`gsd-<stem>`). This is Qoder's plugin namespacing, not ours — do not try to strip it. It means prose references like "run `/gsd-execute-phase`" resolve differently between modes, which is documented in README § Plugin mode. Use `qodercli plugins validate <stage>/plugins/gsd-qoder --strict` as the pre-install gate: a correct build yields 0 errors and 0 warnings.
- Agent and command frontmatter is sanitized to **only** `name` + `description` (Qoder rejects `tools`/`color`/`hooks`; command-only keys like `allowed-tools`/`effort`/`requires` are dropped). Skill frontmatter is converted as-is.
- **Command filenames carry the invocation name.** Qoder derives the slash name from the path, not from `frontmatter.name`, so commands are emitted flat as `commands/gsd-<stem>.md` (→ `/gsd-<stem>`). A nested `commands/gsd/<stem>.md` would register as `/gsd:<stem>`.
- **`.compact.md` agent variants are skipped.** gsd-core ships ~29 `gsd-<name>.compact.md` files that redeclare the same frontmatter `name` as the full definition; projecting both collides on `agents/<name>.md`. `buildProjectedArtifacts` also de-duplicates by `relativePath` as a backstop, so the manifest never records one path twice.
- **`$ARGUMENTS` is substituted by Qoder (verified).** Undocumented but real: Qoder rewrites the placeholder before sending the prompt, including multi-token arguments. Confirmed on Qoder CLI 1.1.107 by inspecting the persisted session transcript (`~/.qoder/projects/<dir>/<session>.jsonl`) with inference blocked — the injected body contained the argument text where `$ARGUMENTS` had been. Do not add translation logic for it. If a future CLI drops the behaviour, this transcript check is the cheapest way to re-verify, since it costs no tokens.

## Conventions

- **CommonJS only.** Use `require` / `module.exports`; `.cjs` extensions are mandatory (no `"type": "module"`).
- **No runtime deps.** Node built-ins only (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:readline/promises`). Adding a dependency is a design change — raise it first.
- **Freeze exports:** `module.exports = Object.freeze({ ... })` for `src/*.cjs`; top-level axis objects are `Object.freeze`-d.
- Atomic writes via `atomicWrite` (temp sibling + rename) — never raw `fs.writeFileSync` to a final path.
- User-modified files are hash-protected; never overwrite without `--force` (see `cmdInstall`).
- Every source file starts with `'use strict';` and a header comment describing purpose + any provenance constraint.

## Install / edition behavior

`install` / `uninstall` resolve the target dir in priority order: `--root` flag → `QODER_CONFIG_DIR` env → interactive TTY prompt (International `~/.qoder` / China `~/.qoder-cn`) → non-TTY default `~/.qoder`. Keep this priority when editing `resolveRoot`.

## Known deferred work

- **Isolation is declared but not yet applied** — `QODER_AXES.dispatch.isolation` is `harness-worktree`, matching the ADR's cursor row (`--worktree [name]` creates an isolated worktree the host owns; GSD runs no git). The engine, however, resolves the isolation it applies from its own capability registry (`registry.runtimes[runtimeId]`), which ships 19 runtimes and has no `qoder` entry, so `query dispatch-isolation` fails closed to `none`. Closing the gap needs an upstream `qoder` runtime entry carrying `harnessIsolationFlag` (Qoder's flag is `--worktree`); `orchestrator-worktree` would need `orchestratorExec` data instead. Keep the declared value honest even while the applied value is `none` — do not "fix" the mismatch by downgrading the declaration.
- **The registry entry lives upstream and is stale** — `docs/registries/eos.json` in gsd-core still records `gsd-qoder` at `v0.3.4`, `enginesGsd: "1.12.0"`, a description that omits commands, and a `dispatch` summary predating `maxConcurrency`. Registry `axes.dispatch` is a free descriptive string (ADR-1239 `dispatch` is the structured object), so sub-field detail belongs in the description, not as a nested object. Updating it is a separate PR in the gsd-core repo.
- **Two hooks are skipped by design** — `gsd-check-update*` is listed in `UNSUPPORTED_HOOKS` (GSD's npm self-update is meaningless here and costs a network call per session); `gsd-agent-isolation-guard` is skipped automatically because its top-level `require('../gsd-core/bin/*')` targets gitignored tsc build artifacts. Both are dropped from the generated hooks config so `settings.json` stays resolvable.
- **Portability detection is static and heuristic** — top level is inferred from leading whitespace, and optional external requires are assumed to sit inside `try/catch` (gsd-core's documented convention for `../gsd-core/*`). If upstream ever adds a top-level external require written with indentation, the hook ships and fails at runtime; `doctor` cannot catch that. Nothing consumes the hook until it fires, so the blast radius is one broken event.
- **Tests cover the projection and engine registration** — `tests/projection.test.cjs` pins the path prefix, engine-driven conversion, frontmatter sanitisation, runtime registration and plugin cache paths.

Before changing sensitive areas (axes, conversions, manifest format), read README.md fully — it is the source of truth for documented behavior.
