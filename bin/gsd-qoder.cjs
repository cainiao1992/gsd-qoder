#!/usr/bin/env node
'use strict';

/**
 * gsd-qoder — EoS CLI entry point.
 *
 * Projects GSD agents + skills into Qoder's config dir (~/.qoder), records
 * installed files in a manifest so uninstall is deterministic and updates are
 * hash-protected. Modelled on tchivs/gsd-omp's bin/gsd-omp.cjs.
 * Commands: install, uninstall, descriptor, doctor. No external deps.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const readline = require('node:readline/promises');

const { execFileSync } = require('node:child_process');

const eos = require('../src/eos.cjs'); // initialize, resolveCoreRoot
const projection = require('../src/projection.cjs'); // buildProjectedArtifacts
const plugin = require('../src/plugin.cjs'); // buildPluginArtifacts

/** Build the descriptor object from the EoS context. */
function descriptorOf(ctx) {
  return {
    id: 'gsd-qoder',
    protocolVersion: ctx.negotiation.protocolVersion,
    profile: ctx.profile,
    interfacePoints: ['command', 'dispatch', 'model', 'hooks', 'state', 'artifact'],
    axes: ctx.axes,
  };
}

// ── ANSI helpers ────────────────────────────────────────────────────────────
const C = { green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m', reset: '\x1b[0m' };
const OK = `${C.green}✓${C.reset}`;
const WARN = `${C.yellow}⚠${C.reset}`;
const FAIL = `${C.red}✗${C.reset}`;

const MANIFEST_NAME = '.gsd-qoder-manifest.json';

// ── Edition selection ──────────────────────────────────────────────────────

const EDITIONS = [
  { label: 'Qoder International (qoder.com)', dir: '.qoder' },
  { label: 'Qoder China (qoder.cn)',          dir: '.qoder-cn' },
];

/**
 * Prompt the user to choose a Qoder edition (International / China).
 * Returns the resolved config directory path. Falls back to the
 * International edition (~/.qoder) after 3 invalid attempts.
 * Only called when stdin is a TTY and no --root / QODER_CONFIG_DIR was given.
 */
async function promptEdition() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const home = os.homedir();
  console.log('');
  console.log(`  ${C.cyan}Select your Qoder edition:${C.reset}`);
  EDITIONS.forEach((ed, i) => {
    const num = `${C.cyan}${i + 1}${C.reset}`;
    console.log(`    ${num}) ${ed.label.padEnd(36)} → ~/${ed.dir}`);
  });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const answer = (await rl.question(`\n  ${C.cyan}Enter choice [1]:${C.reset} `)).trim();
      const idx = answer === '' ? 0 : parseInt(answer, 10) - 1;
      if (idx >= 0 && idx < EDITIONS.length) {
        return path.join(home, EDITIONS[idx].dir);
      }
      console.log(`${WARN} Invalid choice. Please enter 1 or 2.`);
    }
  } finally {
    rl.close();
  }
  return path.join(home, EDITIONS[0].dir);
}

// ── Argument parsing ────────────────────────────────────────────────────────

/** Parse argv into { command, root, force, plugin }. Unknown flags ignored. */
function parseArgs(argv) {
  let command = null;
  let root = null;
  let force = false;
  let plugin = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' || a === '-r') root = argv[++i] || null;
    else if (a.startsWith('--root=')) root = a.slice('--root='.length);
    else if (a === '--force') force = true;
    else if (a === '--plugin') plugin = true;
    else if (!a.startsWith('-') && command === null) command = a;
  }
  return { command, root, force, plugin };
}

/**
 * Resolve the target config directory.
 * Priority: --root flag > QODER_CONFIG_DIR env > interactive prompt (TTY only)
 *           > ~/.qoder (non-TTY default — International edition).
 * @param {string|null} rootFlag  - explicit --root value
 * @param {boolean} interactive   - when true and no flag/env given, prompt
 * @returns {Promise<string>} resolved absolute path
 */
async function resolveRoot(rootFlag, interactive = false) {
  if (rootFlag) return path.resolve(rootFlag.replace(/^~/, os.homedir()));
  if (process.env.QODER_CONFIG_DIR) {
    return path.resolve(process.env.QODER_CONFIG_DIR.replace(/^~/, os.homedir()));
  }
  if (interactive && process.stdin.isTTY) {
    return promptEdition();
  }
  return path.join(os.homedir(), '.qoder');
}

/**
 * Resolve the integration mode.
 * Priority: --plugin flag > interactive prompt (TTY) > 'traditional' (non-TTY default).
 */
async function resolveMode(pluginFlag) {
  if (pluginFlag) return 'plugin';
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log('');
    console.log(`  ${C.cyan}Select integration mode:${C.reset}`);
    console.log(`    ${C.cyan}1${C.reset}) traditional  — write files into Qoder config dir (default)`);
    console.log(`    ${C.cyan}2${C.reset}) plugin       — install as a Qoder Plugin`);
    const answer = (await rl.question(`\n  ${C.cyan}Enter choice [1]:${C.reset} `)).trim();
    rl.close();
    if (answer === '2' || answer.toLowerCase() === 'plugin') return 'plugin';
    return 'traditional';
  }
  return 'traditional';
}

/** Detect the Qoder CLI binary name from the resolved config root. */
function resolvePluginBinary(root) {
  const binary = root.includes('.qoder-cn') ? 'qoderclicn' : 'qodercli';
  const locator = process.platform === 'win32' ? 'where' : 'which';
  try {
    execFileSync(locator, [binary], { stdio: 'ignore' });
  } catch {
    console.error(`${FAIL} "${binary}" not found on PATH. Install it first or omit --plugin.`);
    process.exit(1);
  }
  return binary;
}

// ── Crypto + IO helpers ─────────────────────────────────────────────────────

/** SHA-256 hex of a UTF-8 string. */
function sha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Atomic write: temp sibling + rename (crash-safe on POSIX/NTFS). Makes dirs. */
function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

// ── Manifest helpers ────────────────────────────────────────────────────────

/**
 * Read manifest { files: [{ path, sha256 }] }, or null if absent.
 * A present-but-corrupted manifest throws: treating it as absent would
 * silently disable the user-modified file protection.
 */
function readManifest(root) {
  const manifestPath = path.join(root, MANIFEST_NAME);
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return { files: Array.isArray(parsed.files) ? parsed.files : [] };
  } catch (err) {
    throw new Error(`${manifestPath} is not valid JSON: ${err.message}`);
  }
}

/** Write manifest atomically. */
function writeManifest(root, entries) {
  atomicWrite(path.join(root, MANIFEST_NAME), JSON.stringify({ files: entries }, null, 2) + '\n');
}

/**
 * Remove directories left empty after deleting tracked files.
 * Collects the ancestor dirs of every path (strictly under `root`), then
 * rmdir's each bottom-up. Non-empty dirs (user files remain) are skipped.
 */
function pruneEmptyDirs(root, filePaths) {
  const candidates = new Set();
  const rootPrefix = root + path.sep;
  for (const file of filePaths) {
    let dir = path.dirname(file);
    while (dir !== root && dir.startsWith(rootPrefix)) {
      candidates.add(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break; // fs root guard
      dir = parent;
    }
  }
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  let pruned = 0;
  for (const dir of sorted) {
    try {
      fs.rmdirSync(dir);
      pruned++;
    } catch (err) {
      if (err.code !== 'ENOTEMPTY' && err.code !== 'ENOENT') throw err;
    }
  }
  return pruned;
}

// ── Settings.json helpers ───────────────────────────────────────────────────

const SETTINGS_NAME = 'settings.json';

/**
 * Read and parse settings.json, or return {} if absent.
 * A present-but-corrupted file throws: callers must never clobber a
 * settings.json they could not parse.
 */
function readSettings(root) {
  const settingsPath = path.join(root, SETTINGS_NAME);
  let raw;
  try {
    raw = fs.readFileSync(settingsPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${settingsPath} is not valid JSON: ${err.message}`);
  }
}

/**
 * Merge GSD hooks into settings, preserving existing user hooks.
 * Deduplicates by command string within each event+matcher group.
 */
function mergeHooksIntoSettings(settings, gsdHooks) {
  const hooks = settings.hooks || {};
  for (const [event, groups] of Object.entries(gsdHooks)) {
    if (!hooks[event]) hooks[event] = [];
    for (const group of groups) {
      const existing = hooks[event].find(
        (g) => (g.matcher || '') === (group.matcher || '')
      );
      if (existing) {
        existing.hooks = existing.hooks || [];
        const existingCmds = new Set(existing.hooks.map((h) => h.command));
        for (const h of group.hooks) {
          if (!existingCmds.has(h.command)) existing.hooks.push(h);
        }
      } else {
        hooks[event].push(group);
      }
    }
  }
  settings.hooks = hooks;
  return settings;
}

/**
 * Remove hook entries whose commands reference one of the given script paths.
 * Matching the exact installed paths (not a substring of the config root)
 * keeps user-owned hooks under the same root untouched.
 */
function removeGsdHooksFromSettings(settings, scriptPaths) {
  const hooks = settings.hooks;
  if (!hooks) return settings;
  for (const event of Object.keys(hooks)) {
    hooks[event] = (hooks[event] || [])
      .map((group) => {
        const remaining = (group.hooks || []).filter(
          (h) => !scriptPaths.some((p) => (h.command || '').includes(p))
        );
        return remaining.length > 0 ? { ...group, hooks: remaining } : null;
      })
      .filter(Boolean);
    if (hooks[event].length === 0) delete hooks[event];
  }
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  return settings;
}

// ── Commands ────────────────────────────────────────────────────────────────

/** install — handshake, project, atomic-write, manifest. Refuses user-modified files without --force. */
async function cmdInstall({ root, force }) {
  console.log(`${C.cyan}gsd-qoder install${C.reset} → ${root}`);

  const ctx = eos.initialize();
  const desc = descriptorOf(ctx);
  console.log(`${OK} Handshake: protocol v${desc.protocolVersion} (core: ${ctx.coreRoot})`);

  const artifacts = [
    ...projection.buildProjectedArtifacts({ coreRoot: ctx.coreRoot }),
    ...projection.buildCommandArtifacts({ coreRoot: ctx.coreRoot }),
    ...projection.buildHookArtifacts({ coreRoot: ctx.coreRoot }),
    // The engine must ship with the projection: every projected skill resolves
    // `gsd_run` to <configDir>/gsd-core/bin/gsd-tools.cjs before any fallback.
    ...projection.buildGsdCoreArtifacts({ coreRoot: ctx.coreRoot }),
    projection.buildRuntimeMarkerArtifact(),
  ];
  let prev = null;
  try {
    prev = readManifest(root);
  } catch (err) {
    if (!force) {
      console.error(`${FAIL} ${err.message}`);
      console.error(`    Change protection needs a readable manifest. Re-run with --force to reinstall anyway.`);
      return 1;
    }
    console.log(`${WARN} ${err.message}`);
    console.log(`${WARN} Proceeding without change protection (--force).`);
  }
  const prevHash = prev ? new Map(prev.files.map((f) => [f.path, f.sha256])) : new Map();

  const entries = [];
  for (const art of artifacts) {
    const target = path.join(root, art.relativePath);
    const newHash = sha256(art.content);
    const oldHash = prevHash.get(target);
    // User-modified = file exists on disk and its current hash differs from
    // what the manifest recorded. (Comparing projection vs. manifest would
    // never flag anything — both come from the same projection output.)
    let userModified = false;
    if (oldHash !== undefined && fs.existsSync(target)) {
      userModified = sha256(fs.readFileSync(target, 'utf8')) !== oldHash;
    }
    if (userModified) {
      if (!force) {
        console.error(`${FAIL} Modified by user, refusing to overwrite: ${art.relativePath}`);
        console.error(`    Re-run with --force to clobber.`);
        return 1;
      }
      console.log(`${WARN} Clobbering user-modified file (--force): ${art.relativePath}`);
    }
    atomicWrite(target, art.content);
    entries.push({ path: target, sha256: newHash });
  }

  const agentCount = artifacts.filter((a) => a.relativePath.startsWith('agents/')).length;
  const skillCount = artifacts.filter((a) => a.relativePath.startsWith('skills/')).length;
  const commandCount = artifacts.filter((a) => a.relativePath.startsWith('commands/')).length;
  const hookCount = artifacts.filter((a) => /^hooks\/[^/]+$/.test(a.relativePath)).length;
  const hookLibCount = artifacts.filter((a) => a.relativePath.startsWith('hooks/lib/')).length;
  const engineCount = artifacts.filter(
    (a) => a.relativePath.startsWith('gsd-core/') && a.relativePath !== projection.RUNTIME_MARKER_RELATIVE_PATH
  ).length;
  if (agentCount) console.log(`${OK} Projected ${agentCount} agent${agentCount === 1 ? '' : 's'}`);
  if (skillCount) console.log(`${OK} Projected ${skillCount} skill${skillCount === 1 ? '' : 's'}`);
  if (commandCount) console.log(`${OK} Projected ${commandCount} command${commandCount === 1 ? '' : 's'}`);
  if (hookCount) console.log(`${OK} Projected ${hookCount} hook script${hookCount === 1 ? '' : 's'} + ${hookLibCount} lib helper${hookLibCount === 1 ? '' : 's'}`);
  if (engineCount) {
    console.log(`${OK} Bundled gsd-core engine (${engineCount} files, runtime marker "${projection.RUNTIME_MARKER_VALUE}")`);
  }

  writeManifest(root, entries);
  console.log(`${OK} Manifest written (${entries.length} file${entries.length === 1 ? '' : 's'})`);

  // Wire hooks into settings.json (preserve user hooks, dedupe ours)
  const gsdHooks = projection.buildHooksConfig({ coreRoot: ctx.coreRoot, targetRoot: root });
  if (Object.keys(gsdHooks).length > 0) {
    const settings = mergeHooksIntoSettings(readSettings(root), gsdHooks);
    atomicWrite(path.join(root, SETTINGS_NAME), JSON.stringify(settings, null, 2) + '\n');
    const eventCount = Object.keys(gsdHooks).length;
    console.log(`${OK} Wired ${eventCount} hook event${eventCount === 1 ? '' : 's'} into ${SETTINGS_NAME}`);
  }

  console.log(`${OK} Done.`);
  return 0;
}

/** uninstall — delete every tracked file (missing is fine) then the manifest. */
function cmdUninstall({ root }) {
  console.log(`${C.cyan}gsd-qoder uninstall${C.reset} → ${root}`);
  let manifest;
  try {
    manifest = readManifest(root);
  } catch (err) {
    console.error(`${FAIL} ${err.message}`);
    console.error(`    Fix or delete the manifest manually, then re-run uninstall.`);
    return 1;
  }
  if (!manifest || manifest.files.length === 0) {
    console.log(`${WARN} No manifest found — nothing to uninstall.`);
    return 0;
  }
  let removed = 0;
  for (const entry of manifest.files) {
    try {
      fs.unlinkSync(entry.path);
      removed++;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  try {
    fs.unlinkSync(path.join(root, MANIFEST_NAME));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  console.log(`${OK} Removed ${removed} file${removed === 1 ? '' : 's'} + manifest.`);

  const pruned = pruneEmptyDirs(root, manifest.files.map((f) => f.path));
  if (pruned > 0) {
    console.log(`${OK} Pruned ${pruned} empty director${pruned === 1 ? 'y' : 'ies'}.`);
  }

  // Clean GSD hooks from settings.json — match the exact script paths this
  // install recorded, so user hooks living under the same root survive.
  const settingsPath = path.join(root, SETTINGS_NAME);
  if (fs.existsSync(settingsPath)) {
    let settings;
    try {
      settings = readSettings(root);
    } catch (err) {
      console.log(`${WARN} ${err.message}`);
      console.log(`    Left ${SETTINGS_NAME} untouched — remove GSD hook entries manually.`);
      return 0;
    }
    const hookScripts = manifest.files
      .map((f) => f.path)
      .filter((p) => p.startsWith(path.join(root, 'hooks') + path.sep));
    const cleaned = removeGsdHooksFromSettings(settings, hookScripts);
    atomicWrite(settingsPath, JSON.stringify(cleaned, null, 2) + '\n');
    console.log(`${OK} Cleaned hooks from ${SETTINGS_NAME}`);
  }

  return 0;
}

/** install --plugin — generate a Qoder Plugin and install it at user scope. */
async function cmdInstallPlugin({ root }) {
  console.log(`${C.cyan}gsd-qoder install --plugin${C.reset}`);

  const binary = resolvePluginBinary(root);

  const ctx = eos.initialize();
  const desc = descriptorOf(ctx);
  console.log(`${OK} Handshake: protocol v${desc.protocolVersion} (core: ${ctx.coreRoot})`);

  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const artifacts = plugin.buildPluginArtifacts({ coreRoot: ctx.coreRoot, version: pkg.version });

  const pluginDir = path.join(os.tmpdir(), `gsd-qoder-plugin-${process.pid}`);
  for (const art of artifacts) {
    atomicWrite(path.join(pluginDir, art.relativePath), art.content);
  }

  const agentCount = artifacts.filter((a) => a.relativePath.startsWith('agents/')).length;
  const skillCount = artifacts.filter((a) => a.relativePath.startsWith('skills/')).length;
  const commandCount = artifacts.filter((a) => a.relativePath.startsWith('commands/')).length;
  const hookCount = artifacts.filter((a) => a.relativePath.startsWith('hooks/')).length;
  const engineCount = artifacts.filter(
    (a) => a.relativePath.startsWith('gsd-core/') && a.relativePath !== projection.RUNTIME_MARKER_RELATIVE_PATH
  ).length;
  console.log(
    `${OK} Generated plugin: ${agentCount} agents, ${skillCount} skills, ` +
    `${commandCount} commands, ${hookCount} hook files, ${engineCount} engine files`
  );

  try {
    execFileSync(binary, ['plugins', 'uninstall', 'gsd-qoder', '--scope', 'user'], { stdio: 'ignore' });
  } catch (_) { /* not previously installed */ }
  prunePluginCache(root);

  execFileSync(binary, ['plugins', 'install', pluginDir, '--scope', 'user'], { stdio: 'inherit' });
  console.log(`${OK} Plugin installed (scope: user)`);

  fs.rmSync(pluginDir, { recursive: true, force: true });
  return 0;
}

/** Remove the gsd-qoder plugin cache directory entirely. */
function prunePluginCache(root) {
  const cacheBase = path.join(root, 'plugins', 'cache', 'local', 'gsd-qoder');
  fs.rmSync(cacheBase, { recursive: true, force: true });
}

/** uninstall --plugin — delegate to qodercli plugins uninstall. */
function cmdUninstallPlugin({ root }) {
  console.log(`${C.cyan}gsd-qoder uninstall --plugin${C.reset}`);
  const binary = resolvePluginBinary(root);
  execFileSync(binary, ['plugins', 'uninstall', 'gsd-qoder', '--scope', 'user'], { stdio: 'inherit' });
  prunePluginCache(root);
  console.log(`${OK} Plugin uninstalled.`);
  return 0;
}

/** descriptor — print the EoS descriptor as JSON. */
function cmdDescriptor() {
  const ctx = eos.initialize();
  process.stdout.write(JSON.stringify(descriptorOf(ctx), null, 2) + '\n');
  return 0;
}

/** doctor — gsd-core present + protocol >= 1. */
function cmdDoctor() {
  console.log(`${C.cyan}gsd-qoder doctor${C.reset}`);
  let coreRoot;
  try {
    coreRoot = eos.resolveCoreRoot();
  } catch (err) {
    console.error(`${FAIL} gsd-core not found: ${err.message}`);
    console.error(`    Install @opengsd/gsd-core first.`);
    return 1;
  }
  console.log(`${OK} gsd-core present: ${coreRoot}`);

  let ctx;
  try {
    ctx = eos.initialize();
  } catch (err) {
    console.error(`${FAIL} Handshake failed: ${err.message}`);
    return 1;
  }
  const proto = ctx.negotiation.protocolVersion;
  if (proto < 1) {
    console.error(`${FAIL} Protocol version ${proto} < 1 — upgrade gsd-core.`);
    return 1;
  }
  console.log(`${OK} Protocol v${proto}, profile "${ctx.profile}"`);

  // Report the negotiated dispatch values, not the declared ones: an
  // `undocumented` sub-field fail-closes, and that is what workflows will see.
  const d = ctx.negotiation.effective.dispatch || {};
  const flattened = typeof ctx.SDK.shouldFlattenDispatch === 'function'
    ? ctx.SDK.shouldFlattenDispatch(d)
    : true;
  // Labelled "negotiated" on purpose: this is the descriptor ∩ engine result.
  // The isolation the engine actually applies at dispatch time comes from its
  // own runtime registry, not from here.
  console.log(
    `${OK} Dispatch (negotiated): ${d.namedDispatch ? 'named' : 'unnamed'}, ` +
    `depth ${d.maxDepth}, background ${d.background ? 'on' : 'off'}, ` +
    `isolation ${d.isolation}, concurrency ${d.maxConcurrency}` +
    (flattened ? ' — GSD runs inline (flattened)' : ' — GSD may dispatch background agents')
  );

  // Projection integrity: every hook command that install would wire into
  // settings.json must resolve to a file the projection actually writes. Both
  // sides derive from hooks.json, so this catches ordering/regression bugs rather
  // than upstream drift — skipped scripts are reported separately below.
  const artifacts = [
    ...projection.buildProjectedArtifacts({ coreRoot }),
    ...projection.buildCommandArtifacts({ coreRoot }),
    ...projection.buildHookArtifacts({ coreRoot }),
  ];
  const produced = new Set(artifacts.map((a) => a.relativePath));
  const hooksConfig = projection.buildHooksConfig({ coreRoot, targetRoot: coreRoot });
  const dangling = [];
  for (const [event, groups] of Object.entries(hooksConfig)) {
    for (const group of groups) {
      for (const hook of group.hooks || []) {
        const match = /hooks\/([A-Za-z0-9._-]+\.(?:c?js|mjs|sh))/.exec(hook.command || '');
        if (match && !produced.has(`hooks/${match[1]}`)) dangling.push(`${event} → ${match[1]}`);
      }
    }
  }
  if (dangling.length > 0) {
    for (const item of dangling) console.error(`${FAIL} Dangling hook: ${item}`);
    console.error(`    hooks.json references scripts the projection did not emit.`);
    console.error(`    This is a bug in src/projection.cjs, not an upstream drift.`);
    return 1;
  }

  // Upstream visibility: say which hooks were discovered and which were skipped,
  // so a gsd-core update that adds an unusable hook is a warning, not a mystery.
  const { scripts, skipped } = projection.discoverHookScripts({ coreRoot });
  const entryCount = scripts.filter((rel) => !rel.includes('/')).length;
  for (const item of skipped) {
    console.log(`${WARN} Skipped hook ${item.file}: ${item.reason}`);
  }
  console.log(`${OK} Hook discovery: ${entryCount} shipped, ${skipped.length} skipped from hooks.json`);

  // The engine must be present and self-identifying: projected skills resolve
  // gsd_run into <configDir>/gsd-core/, and the marker is what keeps the engine
  // from misresolving its runtime to claude.
  const engineEntry = path.join(coreRoot, 'gsd-core', 'bin', 'gsd-tools.cjs');
  if (!fs.existsSync(engineEntry)) {
    console.error(`${FAIL} gsd-core engine missing: ${engineEntry}`);
    console.error(`    Cannot bundle the engine; every projected skill would fail to resolve gsd_run.`);
    return 1;
  }
  console.log(`${OK} Engine: gsd-tools.cjs present, runtime marker "${projection.RUNTIME_MARKER_VALUE}"`);

  const count = (prefix, flatOnly = false) =>
    artifacts.filter((a) => (flatOnly
      ? new RegExp(`^${prefix}[^/]+$`).test(a.relativePath)
      : a.relativePath.startsWith(prefix))).length;
  console.log(
    `${OK} Projection: ${count('agents/')} agents, ${count('skills/')} skills, ` +
    `${count('commands/')} commands, ${count('hooks/', true)} hooks ` +
    `(+${count('hooks/lib/')} lib helpers)`
  );
  console.log(`${OK} Healthy.`);
  return 0;
}

// ── Usage + dispatch ────────────────────────────────────────────────────────

function printUsage() {
  console.log(`gsd-qoder — GSD integration for Qoder CLI & Desktop.

Usage:
  gsd-qoder install [--plugin] [--root <dir>] [--force]
  gsd-qoder uninstall [--plugin] [--root <dir>]
  gsd-qoder descriptor
  gsd-qoder doctor

Options:
  --plugin         Install as a Qoder Plugin (user scope) instead of file projection.
  --root <dir>     Qoder config dir. Skips the edition prompt.
  --force          Overwrite files modified since the last install (traditional only).

Editions (when no --root or QODER_CONFIG_DIR is given, and stdin is a TTY):
  1) Qoder International (qoder.com)   → ~/.qoder
  2) Qoder China (qoder.cn)            → ~/.qoder-cn
  Non-interactive (CI/pipes) defaults to ~/.qoder.

Environment:
  QODER_CONFIG_DIR   Overrides the config dir (skips the edition prompt).`);
}

/** Entry point: parse argv, dispatch, exit with the command's code. */
async function main() {
  const { command, root, force, plugin } = parseArgs(process.argv.slice(2));
  switch (command) {
    case 'install': {
      const resolvedMode = await resolveMode(plugin);
      const resolvedRoot = await resolveRoot(root, true);
      if (resolvedMode === 'plugin') return cmdInstallPlugin({ root: resolvedRoot });
      return cmdInstall({ root: resolvedRoot, force });
    }
    case 'uninstall': {
      const resolvedMode = await resolveMode(plugin);
      const resolvedRoot = await resolveRoot(root, true);
      if (resolvedMode === 'plugin') return cmdUninstallPlugin({ root: resolvedRoot });
      return cmdUninstall({ root: resolvedRoot });
    }
    case 'descriptor': return cmdDescriptor();
    case 'doctor': return cmdDoctor();
    default:
      printUsage();
      return command === null ? 0 : 2;
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(typeof code === 'number' ? code : 0))
    .catch((err) => {
      console.error(`${FAIL} ${err && err.stack ? err.stack : err}`);
      process.exit(1);
    });
}

module.exports = {
  parseArgs, resolveRoot, resolveMode, resolvePluginBinary,
  sha256, atomicWrite, readManifest, writeManifest,
  pruneEmptyDirs, main,
};
