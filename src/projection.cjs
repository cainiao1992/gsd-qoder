'use strict';

/**
 * gsd-qoder — artifact projection module.
 *
 * Reads GSD's source agents (<coreRoot>/agents/gsd-NAME.md) and skills
 * (<coreRoot>/skills/gsd-NAME/SKILL.md) from the installed @opengsd/gsd-core,
 * applies Qoder-specific conversions (Claude → Qoder), and returns an array of
 * { relativePath, content } artifacts ready for the declarative adapter to write
 * under ~/.qoder/.
 *
 * Conversions are ported verbatim from the round-17 reviewed descriptor — do not
 * tweak the regexes without re-running the projection golden suite.
 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * Rewrite a Claude-flavoured markdown body for Qoder.
 * Order matters: slash forms are replaced before bare forms so compound tokens
 * (e.g. `.claude/foo`) are not left half-rewritten.
 */
function convertClaudeToQoderMarkdown(content) {
  let converted = content;
  // Hyphen-normalise /gsd:<commandName> → /gsd-<commandName>
  converted = converted.replace(/\/gsd:([a-z0-9-]+)/gi, (_, commandName) => `/gsd-${commandName}`);
  // Slash forms first (most specific)
  converted = converted.replace(/\.claude\/skills\//g, '.qoder/skills/');
  converted = converted.replace(/\.\/\.claude\//g, './.qoder/');
  converted = converted.replace(/\.claude\//g, '.qoder/');
  // Bare forms (no trailing slash) — after slash forms. Negative lookahead preserves compound tokens
  converted = converted.replace(/\.\/\.claude(?![\w-])/g, './.qoder');
  converted = converted.replace(/~\/\.claude(?![\w-])/g, '~/.qoder');
  converted = converted.replace(/\$HOME\/\.claude(?![\w-])/g, '$HOME/.qoder');
  // Quoted string literal form (JS hook scripts: path.join(homeDir, '.claude'))
  converted = converted.replace(/'\.claude'/g, "'.qoder'");
  // Env var name rewrite
  converted = converted.replace(/\bCLAUDE_CONFIG_DIR\b/g, 'QODER_CONFIG_DIR');
  converted = converted.replace(/\bCLAUDE_PLUGIN_ROOT\b/g, 'QODER_PLUGIN_ROOT');
  // CLAUDE.md → AGENTS.md
  converted = converted.replace(/`\.\/CLAUDE\.md`/g, '`AGENTS.md`');
  converted = converted.replace(/\.\/CLAUDE\.md/g, 'AGENTS.md');
  converted = converted.replace(/`CLAUDE\.md`/g, '`AGENTS.md`');
  converted = converted.replace(/\bCLAUDE\.md\b/g, 'AGENTS.md');
  // Branding
  converted = converted.replace(/\bClaude Code\b/g, 'Qoder');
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
function projectAgent(content) {
  const { fmRaw, body } = splitFrontmatter(content);
  const name = extractField(fmRaw, 'name');
  const description = convertClaudeToQoderMarkdown(extractField(fmRaw, 'description'));
  const sanitizedFm = `---\nname: ${name}\ndescription: ${description}\n---`;
  const convertedBody = convertClaudeToQoderMarkdown(body.replace(/^\r?\n+/, ''));
  return { relativePath: `agents/${name}.md`, content: `${sanitizedFm}\n\n${convertedBody}` };
}

/**
 * Project a single skill: convert the entire file (frontmatter + body).
 * Existing name/description are preserved as-is.
 */
function projectSkill(name, content) {
  return { relativePath: `skills/${name}/SKILL.md`, content: convertClaudeToQoderMarkdown(content) };
}

/**
 * Iterate coreRoot's agents and skills, project each, and return a deterministic
 * array of { relativePath, content } artifacts.
 */
function buildProjectedArtifacts({ coreRoot }) {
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
      artifacts.push(projectAgent(content));
    }
  }

  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir).sort()) {
      if (!entry.startsWith('gsd-')) continue;
      const skillFile = path.join(skillsDir, entry, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      const content = fs.readFileSync(skillFile, 'utf8');
      artifacts.push(projectSkill(entry, content));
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
function buildHookArtifacts({ coreRoot }) {
  const hooksDir = path.join(coreRoot, 'hooks');
  const { scripts } = discoverHookScripts({ coreRoot });
  return scripts.map((rel) => ({
    relativePath: `hooks/${rel}`,
    content: convertClaudeToQoderMarkdown(fs.readFileSync(path.join(hooksDir, rel), 'utf8')),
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
function projectCommand(stem, content) {
  const { fmRaw, body } = splitFrontmatter(content);
  const name = `gsd-${stem}`;
  const description = convertClaudeToQoderMarkdown(extractField(fmRaw, 'description'));
  const sanitizedFm = `---\nname: ${name}\ndescription: ${description}\n---`;
  const convertedBody = convertClaudeToQoderMarkdown(body.replace(/^\r?\n+/, ''));
  return { relativePath: `commands/${name}.md`, content: `${sanitizedFm}\n\n${convertedBody}` };
}

/** Iterate <coreRoot>/commands/gsd and project every .md into a Qoder command. */
function buildCommandArtifacts({ coreRoot }) {
  const commandsDir = path.join(coreRoot, 'commands', 'gsd');
  if (!fs.existsSync(commandsDir)) return [];
  const artifacts = [];
  for (const entry of fs.readdirSync(commandsDir).sort()) {
    if (!entry.endsWith('.md')) continue;
    const content = fs.readFileSync(path.join(commandsDir, entry), 'utf8');
    artifacts.push(projectCommand(entry.slice(0, -'.md'.length), content));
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

/**
 * Recursively bundle the gsd-core/ runtime directory (bin, references,
 * workflows, contexts, templates) into artifacts. The engine has to travel with
 * the projection: every projected skill opens with a `gsd_run` shim that
 * resolves `<configDir>/gsd-core/bin/gsd-tools.cjs` first, so shipping agents
 * and skills without the engine leaves every workflow unable to reach it.
 *
 * All text files get the full Claude → Qoder conversion: sources contain
 * runtime-read references like `${CLAUDE_CONFIG_DIR:-$HOME/.claude}` that must
 * become `QODER_CONFIG_DIR` / `.qoder` for the installed tree to resolve.
 *
 * @param {{ coreRoot: string, transform?: (content: string) => string }} opts
 *   `transform` post-processes each file (the plugin builder rewrites config-dir
 *   paths to `${QODER_PLUGIN_ROOT}`).
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildGsdCoreArtifacts({ coreRoot, transform }) {
  const gsdCoreDir = path.join(coreRoot, 'gsd-core');
  if (!fs.existsSync(gsdCoreDir)) return [];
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
      if (!GSD_CORE_TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      let content = convertClaudeToQoderMarkdown(fs.readFileSync(full, 'utf8'));
      if (typeof transform === 'function') content = transform(content);
      artifacts.push({
        relativePath: path.join('gsd-core', path.relative(gsdCoreDir, full)).split(path.sep).join('/'),
        content,
      });
    }
  };
  walk(gsdCoreDir);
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
  buildHookArtifacts,
  buildHooksConfig,
  RUNTIME_MARKER_RELATIVE_PATH,
  RUNTIME_MARKER_VALUE,
  UNSUPPORTED_HOOKS,
});
