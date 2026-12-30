'use strict';

/**
 * gsd-qoder — artifact projection module.
 *
 * Reads GSD's source agents (<coreRoot>/agents/gsd-NAME.md), skills
 * (<coreRoot>/skills/gsd-NAME/SKILL.md), commands, hooks and the bundled
 * engine from the installed @opengsd/gsd-core, applies the engine's own
 * conversion rules for the `qoder` runtime, and returns an array of
 * { relativePath, content } artifacts ready for the declarative adapter to write
 * under ~/.qoder/.
 *
 * Qoder is not a registered runtime in gsd-core's shipped capability registry,
 * so this module registers a local descriptor at projection time (and injects
 * the same descriptor into the bundled engine). Every path, branding, command
 * form and attribution rewrite then comes from gsd-core's conversion module.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { QODER_AXES } = require('./eos.cjs');

/** Canonical runtime id and config directory name. */
const RUNTIME = 'qoder';
const DIR_NAME = '.qoder';
const DEFAULT_PATH_PREFIX = '$HOME/.qoder/';

/**
 * Local runtime descriptor, injected into both the in-process capability
 * registry (so gsd-core's conversion functions resolve `qoder`) and the bundled
 * engine copy. Mirrors the fields of a shipped runtime capability that the
 * engine's runtime accessors and rewrite engine read.
 */
const QODER_RUNTIME_DESCRIPTOR = Object.freeze({
  id: RUNTIME,
  role: 'runtime',
  version: '1.0.0',
  title: 'Qoder',
  description: 'Qoder (Alibaba) — Claude-shaped markdown agents/skills/commands; settings-json hooks.',
  tier: 'community',
  requires: [],
  engines: { gsd: '>=1.6.0' },
  runtime: {
    configHome: {
      kind: 'dot-home',
      name: DIR_NAME,
      env: ['QODER_CONFIG_DIR'],
    },
    localConfigDir: DIR_NAME,
    configFormat: 'settings-json',
    artifactLayout: {
      global: [
        {
          kind: 'commands',
          destSubpath: 'commands',
          prefix: 'gsd-',
          nesting: 'flat',
          recursive: false,
          converter: null,
        },
        {
          kind: 'skills',
          destSubpath: 'skills',
          prefix: 'gsd-',
          nesting: 'nested',
          recursive: false,
          converter: 'convertClaudeCommandToClaudeSkill',
        },
        {
          kind: 'agents',
          destSubpath: 'agents',
          prefix: 'gsd-',
          nesting: 'flat',
          recursive: false,
          converter: 'convertClaudeAgentToQwenAgent',
        },
      ],
      local: [],
    },
    triggerPrecedence: ['skills', 'commands'],
    commandStyle: 'slash-hyphen',
    hooksSurface: 'settings-json',
    hookEvents: 'claude',
    sandboxTier: 'none',
    supportTier: 2,
    installSurface: 'settings-json',
    writesSharedSettings: true,
    permissionWriter: null,
    extendedHookEvents: ['SubagentStop', 'Stop', 'PreCompact', 'SubagentStart'],
    hostIntegration: QODER_AXES,
    hostBehaviors: {
      projectInstructionFile: 'AGENTS.md',
      hyphenNameAgentBody: true,
      brandingRewrites: {
        'CLAUDE.md': 'AGENTS.md',
        'Claude Code': 'Qoder',
        '.claude/': '.qoder/',
      },
      contentRewriteProfile: 'branded-lookahead-own-derived',
    },
  },
});

// ── Engine module loading ───────────────────────────────────────────────────

const engineCache = new Map();

/** Resolve the installed @opengsd/gsd-core root when the caller did not pass one. */
function defaultCoreRoot() {
  return path.dirname(require.resolve('@opengsd/gsd-core/package.json'));
}

/**
 * Load the gsd-core modules the projection reuses, from the installed dependency.
 * Registers the local `qoder` descriptor in-process before the conversion module
 * resolves any runtime accessor.
 */
function loadEngine(coreRoot) {
  if (engineCache.has(coreRoot)) return engineCache.get(coreRoot);
  const lib = path.join(coreRoot, 'gsd-core', 'bin', 'lib');
  const registry = require(path.join(lib, 'capability-registry.cjs'));
  if (registry && registry.runtimes && !registry.runtimes[RUNTIME]) {
    registry.runtimes[RUNTIME] = QODER_RUNTIME_DESCRIPTOR;
  }
  const engine = Object.freeze({
    conversion: require(path.join(lib, 'runtime-artifact-conversion.cjs')),
  });
  engineCache.set(coreRoot, engine);
  return engine;
}

// ── Path prefix ─────────────────────────────────────────────────────────────

/**
 * Compute the path prefix that replaces `~/.claude/`-style references, through
 * gsd-core's `computePathPrefix` (single owner of the $HOME/absolute spelling).
 * Qoder always installs into a config root (traditional) or a plugin cache,
 * never a project tree, so `isGlobal` is always true.
 */
function computePathPrefix({ coreRoot = defaultCoreRoot(), root, platform = process.platform, homedir = os.homedir }) {
  const { conversion } = loadEngine(coreRoot);
  return conversion.computePathPrefix({
    isGlobal: true,
    isOpencode: false,
    isWindowsHost: platform === 'win32',
    resolvedTarget: path.resolve(root).replace(/\\/g, '/'),
    homeDir: homedir().replace(/\\/g, '/'),
    localDirName: DIR_NAME,
  });
}

// ── Text conversion ─────────────────────────────────────────────────────────

/**
 * Rewrite a Claude-flavoured markdown/JS body for Qoder.
 *
 * The rules come from gsd-core's rewrite engine for the local `qoder`
 * descriptor: command forms via `transformContentToHyphen`, branding/path
 * rewrites via `_applyRuntimeRewrites` (`branded-lookahead-own-derived`), and
 * `@`-reference tilde restoration. Qoder-only leftovers the descriptor does not
 * model: env var names, the bare `./.claude` relative form, and the quoted
 * `'.claude'` literal used by hook scripts.
 */
function convertClaudeToQoderMarkdown(content, ctx = {}) {
  const coreRoot = ctx.coreRoot || defaultCoreRoot();
  const pathPrefix = ctx.pathPrefix || DEFAULT_PATH_PREFIX;
  const isGlobal = ctx.isGlobal !== false;
  const { conversion } = loadEngine(coreRoot);
  let converted = conversion.transformContentToHyphen(content, conversion.readGsdCommandNames());
  converted = conversion._applyRuntimeRewrites(converted, RUNTIME, pathPrefix, isGlobal);
  converted = conversion._restoreClaudeGlobalAtRefTilde(converted, pathPrefix, { anchorBare: true });
  converted = converted.replace(/\.\/\.claude(?![\w-])/g, `./${DIR_NAME}`);
  converted = converted.replace(/'\.claude'/g, `'${DIR_NAME}'`);
  converted = converted.replace(/\bCLAUDE_CONFIG_DIR\b/g, 'QODER_CONFIG_DIR');
  converted = converted.replace(/\bCLAUDE_PLUGIN_ROOT\b/g, 'QODER_PLUGIN_ROOT');
  return converted;
}

/** Split a markdown file into { fmRaw, body }; fmRaw is the YAML between the fences. */
function splitFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) return { fmRaw: '', body: content };
  return { fmRaw: match[1], body: match[2] };
}

/** Extract the raw (quote-preserving) value of a top-level `field:` line. */
function extractField(fmRaw, fieldName) {
  const re = new RegExp(`^${fieldName}:[ \\t]*(.*)$`, 'm');
  const match = re.exec(fmRaw);
  return match ? match[1].trim() : '';
}

/**
 * Project a single agent: sanitise frontmatter to exactly name + description
 * (regression fix — Qoder rejects tools/color/hooks), then convert the body.
 */
function projectAgent(content, ctx = {}) {
  const { fmRaw, body } = splitFrontmatter(content);
  const name = extractField(fmRaw, 'name');
  const description = convertClaudeToQoderMarkdown(extractField(fmRaw, 'description'), ctx);
  const sanitizedFm = `---\nname: ${name}\ndescription: ${description}\n---`;
  const convertedBody = convertClaudeToQoderMarkdown(body.replace(/^\r?\n+/, ''), ctx);
  return { relativePath: `agents/${name}.md`, content: `${sanitizedFm}\n\n${convertedBody}` };
}

/**
 * Project a single skill: convert the entire file (frontmatter + body).
 * Existing name/description are preserved as-is.
 */
function projectSkill(name, content, ctx = {}) {
  return { relativePath: `skills/${name}/SKILL.md`, content: convertClaudeToQoderMarkdown(content, ctx) };
}

/**
 * Iterate coreRoot's agents and skills, project each, and return a deterministic
 * array of { relativePath, content } artifacts.
 */
function buildProjectedArtifacts({ coreRoot, pathPrefix = DEFAULT_PATH_PREFIX, isGlobal = true }) {
  const ctx = { coreRoot, pathPrefix, isGlobal };
  const artifacts = [];
  const agentsDir = path.join(coreRoot, 'agents');
  const skillsDir = path.join(coreRoot, 'skills');

  if (fs.existsSync(agentsDir)) {
    for (const entry of fs.readdirSync(agentsDir).sort()) {
      if (!entry.startsWith('gsd-') || !entry.endsWith('.md')) continue;
      // Skip `.compact.md` variants: they redeclare the same frontmatter `name`
      // as the full definition, so projecting both collides on agents/<name>.md.
      if (entry.endsWith('.compact.md')) continue;
      const content = fs.readFileSync(path.join(agentsDir, entry), 'utf8');
      artifacts.push(projectAgent(content, ctx));
    }
  }

  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir).sort()) {
      if (!entry.startsWith('gsd-')) continue;
      const skillFile = path.join(skillsDir, entry, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      const content = fs.readFileSync(skillFile, 'utf8');
      artifacts.push(projectSkill(entry, content, ctx));
    }
  }

  // Last writer wins on any residual path collision so the manifest never
  // records the same file twice; insertion order is preserved.
  const byPath = new Map();
  for (const artifact of artifacts) byPath.set(artifact.relativePath, artifact);
  return [...byPath.values()];
}

// ── Hook projection ────────────────────────────────────────────────────────

/**
 * Hooks that ship in gsd-core but are not meaningful inside Qoder. This is a
 * product decision, not a portability one: both degrade gracefully, so the
 * projection would otherwise ship them. GSD's npm self-update hints are dead
 * weight here — users update `gsd-qoder` through npm, and the check would fire
 * an extra network call on every session start.
 *
 * Everything else is discovered from hooks/hooks.json at install time; no
 * filename list is maintained. Adding a hook upstream requires no change here.
 */
const UNSUPPORTED_HOOKS = Object.freeze([
  'gsd-check-update.js',
  'gsd-check-update-worker.js',
]);

/**
 * Locate the `require(...)` calls in a source file. Each hit records whether the
 * call sits at module top level (no leading whitespace) or inside a block —
 * gsd-core's convention is that dependencies reachable outside hooks/ are wrapped
 * in try/catch, so an indented external require degrades instead of crashing.
 * Commented-out requires are ignored.
 */
function relativeRequires(source) {
  const lines = source.split('\n');
  const calls = [];
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    const request = match[1];
    if (!request.startsWith('.')) continue;
    const lineNo = source.slice(0, match.index).split('\n').length;
    const line = lines[lineNo - 1] || '';
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    calls.push({ request, topLevel: !/^\s/.test(line) });
  }
  return calls;
}

/** Resolve a relative require against `fromFile`, tolerating a missing extension. */
function resolveRequire(fromFile, request) {
  const base = path.resolve(path.dirname(fromFile), request);
  const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, path.join(base, 'index.js')];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** True when `child` lives under `parent` (strictly, not equal). */
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Discover which hook scripts to ship, derived from hooks/hooks.json.
 *
 * Seeds are every script the hooks config invokes. A seed is shipped when it is
 * portable, i.e. it has no module-top-level require() resolving outside hooks/ —
 * such a require cannot be satisfied from a bare hooks/ projection and would
 * throw while loading. Accepted seeds are followed through their in-hooks
 * dependency closure: relative requires (hooks/lib/*.js) and sibling scripts the
 * source references by name (a worker spawned via path.join(__dirname, …), which
 * require() analysis cannot see).
 *
 * @returns {{ scripts: string[], skipped: Array<{file: string, reason: string}> }}
 *   `scripts` are hooks/-relative paths, including lib helpers, sorted.
 */
function discoverHookScripts({ coreRoot }) {
  const hooksDir = path.join(coreRoot, 'hooks');
  const hooksJsonPath = path.join(hooksDir, 'hooks.json');
  const scripts = [];
  const skipped = [];
  if (!fs.existsSync(hooksJsonPath)) return { scripts, skipped };

  const SCRIPT_RE = /hooks\/([A-Za-z0-9._-]+\.(?:c?js|mjs|sh))/g;
  const raw = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
  const seeds = new Set();
  for (const groups of Object.values(raw.hooks || {})) {
    for (const group of groups || []) {
      for (const hook of group.hooks || []) {
        SCRIPT_RE.lastIndex = 0;
        let match;
        while ((match = SCRIPT_RE.exec(hook.command || '')) !== null) seeds.add(match[1]);
      }
    }
  }

  // Engine modules read hooks/lib helpers directly even though hooks.json never
  // mentions them — gsd-tools.cjs requires hooks/lib/isolation-sentinel.js for
  // dispatch-isolation records. Seed those files too so they travel with the
  // projection; portability and closure handling below apply unchanged.
  const gsdCoreDir = path.join(coreRoot, 'gsd-core');
  const seedEngineHookRefs = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        seedEngineHookRefs(full);
        continue;
      }
      if (!/\.(c?js|mjs)$/.test(entry.name)) continue;
      for (const ref of extractRelativeRequires(full)) {
        const target = resolveRequire(full, ref);
        if (target && isInside(target, hooksDir)) {
          seeds.add(path.relative(hooksDir, target).split(path.sep).join('/'));
        }
      }
    }
  };
  if (fs.existsSync(gsdCoreDir)) seedEngineHookRefs(gsdCoreDir);

  const accepted = new Set();
  const rejected = new Set();
  const queue = [...seeds].sort();
  while (queue.length > 0) {
    const file = queue.shift();
    if (accepted.has(file) || rejected.has(file)) continue;
    if (UNSUPPORTED_HOOKS.includes(file)) {
      rejected.add(file);
      skipped.push({ file, reason: 'not applicable to a Qoder install (npm self-update)' });
      continue;
    }

    const abs = path.join(hooksDir, file);
    if (!fs.existsSync(abs)) {
      rejected.add(file);
      skipped.push({ file, reason: 'referenced by hooks.json but absent from gsd-core' });
      continue;
    }

    const source = fs.readFileSync(abs, 'utf8');
    const calls = relativeRequires(source);
    const blocker = calls.find((call) => {
      if (!call.topLevel) return false;
      const target = resolveRequire(abs, call.request);
      return !target || !isInside(target, hooksDir);
    });
    if (blocker) {
      rejected.add(file);
      skipped.push({
        file,
        reason: `top-level require('${blocker.request}') resolves outside hooks/`,
      });
      continue;
    }

    accepted.add(file);
    for (const call of calls) {
      const target = resolveRequire(abs, call.request);
      if (target && isInside(target, hooksDir)) {
        queue.push(path.relative(hooksDir, target).split(path.sep).join('/'));
      }
    }
    // Sibling scripts loaded at runtime, e.g.
    // `path.join(__dirname, 'gsd-check-update-worker.js')`. Only path-building
    // sites count: bare filenames in comments or messages are not dependencies.
    const siblingRe =
      /(?:path\.(?:join|resolve)\(\s*__dirname\s*,|__dirname\s*\+)\s*['"]([^'"]+\.(?:c?js|mjs|sh))['"]/g;
    let sibling;
    while ((sibling = siblingRe.exec(source)) !== null) {
      if (fs.existsSync(path.join(hooksDir, sibling[1]))) queue.push(sibling[1]);
    }
  }

  return { scripts: [...accepted].sort(), skipped };
}

/**
 * Return the discovered hook scripts and their helpers as artifacts.
 * Shipping an entry script without its hooks/lib/ closure produces
 * MODULE_NOT_FOUND the first time a hook fires.
 */
function buildHookArtifacts({ coreRoot, pathPrefix = DEFAULT_PATH_PREFIX, isGlobal = true }) {
  const hooksDir = path.join(coreRoot, 'hooks');
  const { scripts } = discoverHookScripts({ coreRoot });
  return scripts.map((rel) => ({
    relativePath: `hooks/${rel}`,
    content: convertClaudeToQoderMarkdown(
      fs.readFileSync(path.join(hooksDir, rel), 'utf8'),
      { coreRoot, pathPrefix, isGlobal },
    ),
  }));
}

// ── Command projection ─────────────────────────────────────────────────────

/**
 * Project one gsd-core slash command into a Qoder command file.
 *
 * Qoder derives the invocation name from the file path and documents
 * `frontmatter.name` as a TUI display label only, so commands are written as a
 * flat `commands/gsd-<stem>.md` (→ `/gsd-<stem>`) rather than
 * `commands/gsd/<stem>.md`, which Qoder would register as `/gsd:<stem>`.
 * Claude-only frontmatter keys (allowed-tools, effort, requires, argument-hint)
 * are dropped, mirroring the agent sanitisation policy.
 */
function projectCommand(stem, content, ctx = {}) {
  const { fmRaw, body } = splitFrontmatter(content);
  const name = `gsd-${stem}`;
  const description = convertClaudeToQoderMarkdown(extractField(fmRaw, 'description'), ctx);
  const sanitizedFm = `---\nname: ${name}\ndescription: ${description}\n---`;
  const convertedBody = convertClaudeToQoderMarkdown(body.replace(/^\r?\n+/, ''), ctx);
  return { relativePath: `commands/${name}.md`, content: `${sanitizedFm}\n\n${convertedBody}` };
}

/** Iterate <coreRoot>/commands/gsd and project every .md into a Qoder command. */
function buildCommandArtifacts({ coreRoot, pathPrefix = DEFAULT_PATH_PREFIX, isGlobal = true }) {
  const commandsDir = path.join(coreRoot, 'commands', 'gsd');
  if (!fs.existsSync(commandsDir)) return [];
  const artifacts = [];
  for (const entry of fs.readdirSync(commandsDir).sort()) {
    if (!entry.endsWith('.md')) continue;
    const content = fs.readFileSync(path.join(commandsDir, entry), 'utf8');
    artifacts.push(projectCommand(entry.slice(0, -'.md'.length), content, { coreRoot, pathPrefix, isGlobal }));
  }
  return artifacts;
}

// ── gsd-core runtime projection ────────────────────────────────────────────

/**
 * Runtime marker consumed by gsd-core's `resolveActiveRuntime()`, which reads
 * `<pkgRoot>/gsd-core/.gsd-runtime` relative to its own `__dirname`.
 *
 * Declaring `qoder` keeps the engine's self-identification honest. Without the
 * marker the resolution chain (`GSD_RUNTIME` → `config.runtime` → marker →
 * `'claude'`) falls through to `claude`, so `query dispatch-isolation` answers
 * `harness-worktree` with `harnessFlag: isolation="worktree"` — a flag Qoder's
 * Agent tool does not accept, because Qoder takes worktree isolation as
 * per-agent-definition frontmatter, not as a dispatch argument. With the marker
 * the unknown runtime fails closed to `none`, i.e. sequential wave execution.
 */
const RUNTIME_MARKER_RELATIVE_PATH = 'gsd-core/.gsd-runtime';
const RUNTIME_MARKER_VALUE = 'qoder';

/** The marker as a single artifact, for both install modes. */
function buildRuntimeMarkerArtifact() {
  return {
    relativePath: RUNTIME_MARKER_RELATIVE_PATH,
    content: `${RUNTIME_MARKER_VALUE}\n`,
  };
}

/** Extensions treated as text when bundling the engine; binaries are skipped. */
const GSD_CORE_TEXT_EXTENSIONS = new Set([
  '.md', '.cjs', '.js', '.json', '.sh', '.txt', '.yaml', '.yml',
]);

/** Extensionless engine files that are text and belong in the bundle. */
const GSD_CORE_BARE_TEXT_FILES = new Set(['bin/gsd_run']);

/**
 * Extract relative require() specifiers from a CommonJS source file.
 * Covers the literal form via relativeRequires() and the
 * `require(path.join/resolve(__dirname, '..', ...))` form the engine uses to
 * reach the package root (see undo-commit-selection.cjs).
 * @returns {string[]} specifiers that start with `./` or `../`
 */
function extractRelativeRequires(file) {
  const source = fs.readFileSync(file, 'utf8');
  const refs = relativeRequires(source).map((call) => call.request);
  // Match on comment-stripped single lines so prose mentions of require()
  // (or commented-out calls) cannot hijack the dynamic pattern.
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const m of stripped.matchAll(/require\(([^;\n]*?__dirname[^;\n]*?)\)/g)) {
    const parts = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((part) => part[1]);
    if (parts.length > 0) refs.push(path.join(...parts));
  }
  return refs;
}

/**
 * Discover package-root scripts/ files the engine reaches at runtime.
 *
 * gsd-core/ is not self-contained: several engine modules require() files at
 * the package root — e.g. command-roster.cjs → scripts/fix-slash-commands.cjs
 * (loaded by every gsd-tools invocation) and undo-commit-selection.cjs →
 * scripts/release-notes/conventional-title.cjs. Bundling only gsd-core/ leaves
 * those requires dangling with MODULE_NOT_FOUND after projection.
 *
 * Seeds are every require() call site inside gsd-core/ that resolves under
 * <coreRoot>/scripts/, plus scripts/changeset/cli.cjs (referenced by
 * workflows/update.md as $GSD_DIR/scripts/changeset/cli.cjs). Seeds are
 * expanded through their relative require closure so nested helpers
 * (scripts/lib/*, scripts/release-notes/*) travel with them.
 *
 * @returns {string[]} scripts/-relative paths, sorted
 */
function discoverPackageScripts({ coreRoot }) {
  const coreDir = path.join(coreRoot, 'gsd-core');
  const scriptsDir = path.join(coreRoot, 'scripts');
  if (!fs.existsSync(coreDir) || !fs.existsSync(scriptsDir)) return [];

  const seen = new Set();
  const result = new Set();
  const queue = [];
  const enqueue = (abs) => {
    if (!isInside(abs, scriptsDir) || seen.has(abs)) return;
    seen.add(abs);
    queue.push(abs);
    result.add(path.relative(scriptsDir, abs).split(path.sep).join('/'));
  };

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(c?js|mjs)$/.test(entry.name)) continue;
      for (const ref of extractRelativeRequires(full)) {
        const target = resolveRequire(full, ref);
        if (target) enqueue(target);
      }
    }
  };
  walk(coreDir);

  const changesetCli = path.join(scriptsDir, 'changeset', 'cli.cjs');
  if (fs.existsSync(changesetCli)) enqueue(changesetCli);

  while (queue.length > 0) {
    const file = queue.shift();
    for (const ref of extractRelativeRequires(file)) {
      const target = resolveRequire(file, ref);
      if (target) enqueue(target);
    }
  }
  return [...result].sort();
}

/**
 * gsd-core ships no `qoder` runtime descriptor. Appending the local descriptor
 * to the bundled registry keeps every runtime accessor honest — `getDirName`,
 * `getGlobalConfigDir`, `getProjectInstructionFile`, command-style lookups and
 * the rewrite engine's `hostBehaviors` — instead of throwing UnknownRuntimeError
 * or falling back to Claude. Appended at load time so a gsd-core upgrade that
 * reshapes the registry still degrades to its unknown-runtime path.
 */
function qoderRuntimeRegistration() {
  return `\n// gsd-qoder: local runtime registration (gsd-core ships no qoder descriptor).\n`
    + 'try {\n'
    + `  if (module.exports && module.exports.runtimes && !module.exports.runtimes[${JSON.stringify(RUNTIME)}]) {\n`
    + `    module.exports.runtimes[${JSON.stringify(RUNTIME)}] = ${JSON.stringify(QODER_RUNTIME_DESCRIPTOR)};\n`
    + '  }\n'
    + '} catch (err) {}\n';
}

/** Patch the two engine modules whose static lookup tables predate the local registration. */
function patchEngineRuntime(content, relativePath) {
  if (relativePath === 'bin/lib/model-catalog.cjs') {
    return `${content}\ntry { exports.KNOWN_RUNTIMES.add(${JSON.stringify(RUNTIME)}); } catch (err) {}\n`;
  }
  if (relativePath !== 'bin/lib/runtime-name-policy.cjs') return content;
  let out = content;
  out = out.replace("const RUNTIME_LABELS = {\n", `const RUNTIME_LABELS = {\n    ${RUNTIME}: 'Qoder',\n`);
  out = out.replace(
    'const GLOBAL_CONFIG_HOME_FRAGMENTS = {\n',
    `const GLOBAL_CONFIG_HOME_FRAGMENTS = {\n    ${RUNTIME}: "'${DIR_NAME}'",\n`,
  );
  return out;
}

/**
 * Recursively bundle the gsd-core/ runtime directory (bin, references,
 * workflows, contexts, templates) into artifacts. The engine has to travel with
 * the projection: every projected skill opens with a `gsd_run` shim that
 * resolves `<configDir>/gsd-core/bin/gsd-tools.cjs` first, so shipping agents
 * and skills without the engine leaves every workflow unable to reach it.
 *
 * The bundle also carries the package-root scripts/ files the engine requires
 * at runtime (see discoverPackageScripts) — they sit outside gsd-core/ and
 * would otherwise dangle.
 *
 * Markdown gets the engine's Qoder conversion; engine code ships verbatim
 * (with the local runtime descriptor appended to capability-registry.cjs and
 * the static runtime tables patched) — rewriting engine code would corrupt the
 * converters and descriptors it holds for other runtimes.
 *
 * @param {{ coreRoot: string, pathPrefix?: string, isGlobal?: boolean, transform?: (content: string) => string }} opts
 *   `transform` post-processes each file (the plugin builder rewrites config-dir
 *   paths to `${QODER_PLUGIN_ROOT}`).
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildGsdCoreArtifacts({ coreRoot, pathPrefix = DEFAULT_PATH_PREFIX, isGlobal = true, transform }) {
  const gsdCoreDir = path.join(coreRoot, 'gsd-core');
  if (!fs.existsSync(gsdCoreDir)) return [];
  const ctx = { coreRoot, pathPrefix, isGlobal };
  const artifacts = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = path.relative(gsdCoreDir, full).split(path.sep).join('/');
      if (!GSD_CORE_TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
        && !GSD_CORE_BARE_TEXT_FILES.has(rel)) continue;
      let content = fs.readFileSync(full, 'utf8');
      if (entry.name.endsWith('.md')) {
        content = convertClaudeToQoderMarkdown(content, ctx);
      } else if (rel === 'bin/lib/capability-registry.cjs') {
        content = `${content}${qoderRuntimeRegistration()}`;
      } else {
        content = patchEngineRuntime(content, rel);
      }
      if (typeof transform === 'function') content = transform(content);
      artifacts.push({
        relativePath: path.join('gsd-core', rel).split(path.sep).join('/'),
        content,
      });
    }
  };
  walk(gsdCoreDir);

  // The official installer writes gsd-core/VERSION (the gsd-core package
  // version). The engine reads it to detect an install and to gate capability
  // compatibility; without it update-context reports 0.0.0 and /gsd-update
  // treats the install as missing.
  const pkgPath = path.join(coreRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version) {
      artifacts.push({ relativePath: 'gsd-core/VERSION', content: pkg.version });
    }
  }

  // Package-root scripts ship verbatim: the engine resolves the qoder runtime
  // through its registry, so its code must not be rewritten.
  const scriptsDir = path.join(coreRoot, 'scripts');
  for (const rel of discoverPackageScripts({ coreRoot })) {
    let content = fs.readFileSync(path.join(scriptsDir, rel), 'utf8');
    if (typeof transform === 'function') content = transform(content);
    artifacts.push({ relativePath: `scripts/${rel}`, content });
  }
  return artifacts;
}

/**
 * Build the hooks config object for settings.json.
 * Reads gsd-core's hooks.json, keeps only entries whose script the projection
 * actually ships (see discoverHookScripts), and replaces ${CLAUDE_PLUGIN_ROOT}
 * with the actual target root path.
 * @returns {object} e.g. { PreToolUse: [...], PostToolUse: [...], ... }
 */
function buildHooksConfig({ coreRoot, targetRoot }) {
  const hooksJsonPath = path.join(coreRoot, 'hooks', 'hooks.json');
  if (!fs.existsSync(hooksJsonPath)) return {};
  const { scripts } = discoverHookScripts({ coreRoot });
  const shipped = new Set(scripts);
  const raw = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
  const sourceHooks = raw.hooks || {};
  const config = {};

  for (const [event, groups] of Object.entries(sourceHooks)) {
    const filtered = [];
    for (const group of groups) {
      const hooks = (group.hooks || []).filter((h) => {
        const match = /hooks\/([A-Za-z0-9._-]+\.(?:c?js|mjs|sh))/.exec(h.command || '');
        // Drop entries whose script the projection skipped, so settings.json can
        // never point at a file we never write.
        return !match || shipped.has(match[1]);
      });
      if (hooks.length === 0) continue;
      const entry = { hooks: hooks.map((h) => ({ ...h, command: h.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, targetRoot) })) };
      if (group.matcher) entry.matcher = group.matcher;
      filtered.push(entry);
    }
    if (filtered.length > 0) config[event] = filtered;
  }
  return config;
}

module.exports = Object.freeze({
  RUNTIME,
  DIR_NAME,
  QODER_RUNTIME_DESCRIPTOR,
  loadEngine,
  computePathPrefix,
  convertClaudeToQoderMarkdown,
  splitFrontmatter,
  extractField,
  projectAgent,
  projectSkill,
  projectCommand,
  buildProjectedArtifacts,
  buildCommandArtifacts,
  buildGsdCoreArtifacts,
  buildRuntimeMarkerArtifact,
  discoverHookScripts,
  discoverPackageScripts,
  buildHookArtifacts,
  buildHooksConfig,
  RUNTIME_MARKER_RELATIVE_PATH,
  RUNTIME_MARKER_VALUE,
  UNSUPPORTED_HOOKS,
});
