'use strict';

/**
 * plugin.cjs — Qoder Plugin artifact builder.
 *
 * Produces a self-contained plugin directory (`.qoder-plugin/plugin.json`,
 * `.qoder-plugin/marketplace.json`, commands/, agents/, skills/, hooks/,
 * scripts/, gsd-core/, bin/) plus a one-plugin local marketplace manifest, so
 * `qodercli plugins marketplace add <dir>` + `qodercli plugins install
 * gsd-qoder@gsd-qoder-local` can materialize it into Qoder's versioned plugin
 * cache.
 *
 * Everything else is projection.cjs: the only differences from a traditional
 * install are the path prefix — the host runs the plugin from its versioned
 * cache, which is none of the shim's project-root/config-dir branches, so the
 * cache root is baked into projected content — and the two manifest files.
 */
const path = require('node:path');

const projection = require('./projection.cjs');

/** Plugin id (also the directory name under a marketplace). */
const PLUGIN_NAME = 'gsd-qoder';
/** Local marketplace id; kept distinct so it never collides with a remote one. */
const MARKETPLACE_NAME = 'gsd-qoder-local';
/** Plugin source path, relative to the marketplace root. */
const PLUGIN_SOURCE_SUBDIR = `plugins/${PLUGIN_NAME}`;
/** Plugin-mode path prefix used when the cache root is unknown. */
const PLUGIN_PATH_PREFIX = '${QODER_PLUGIN_ROOT}/';

const REPO_URL = 'https://github.com/cainiao1992/gsd-qoder';
const PLUGIN_DESCRIPTION =
  'GSD spec-driven development system for Qoder — commands, agents, skills, and hooks.';

/**
 * Replace config-dir gsd-core path references with `${pathPrefix}gsd-core/`
 * so that skills/agents resolve references within the plugin directory.
 * Applied after projection.cjs has already converted .claude → .qoder.
 *
 * Longest forms first: `${QODER_CONFIG_DIR:-$HOME/.qoder}` also contains the
 * `$HOME/.qoder` substring, which a bare rewrite would corrupt.
 */
function convertToPluginPaths(content, pathPrefix = PLUGIN_PATH_PREFIX) {
  return content
    .replace(/\$\{QODER_CONFIG_DIR:-\$HOME\/\.qoder(?:-cn)?\}\/gsd-core\//g, `${pathPrefix}gsd-core/`)
    .replace(/\$HOME\/\.qoder(?:-cn)?\/gsd-core\//g, `${pathPrefix}gsd-core/`)
    .replace(/~\/\.qoder(?:-cn)?\/gsd-core\//g, `${pathPrefix}gsd-core/`)
    .replace(/\.\/\.qoder(?:-cn)?\/gsd-core\//g, `${pathPrefix}gsd-core/`)
    .replace(/\.qoder(?:-cn)?\/gsd-core\//g, `${pathPrefix}gsd-core/`);
}

/**
 * Build the .qoder-plugin/plugin.json manifest artifact.
 * @param {{ version: string }} opts
 * @returns {{ relativePath: string, content: string }}
 */
function buildPluginJson({ version }) {
  const manifest = {
    name: PLUGIN_NAME,
    version,
    description: PLUGIN_DESCRIPTION,
    author: { name: 'Xiangfang Chen' },
    homepage: REPO_URL,
    repository: REPO_URL,
    license: 'Apache-2.0',
    keywords: ['gsd', 'spec-driven-development', 'planning', 'workflow'],
  };
  return {
    relativePath: '.qoder-plugin/plugin.json',
    content: JSON.stringify(manifest, null, 2) + '\n',
  };
}

/**
 * Build the .qoder-plugin/marketplace.json artifact — a single-plugin local
 * marketplace. Qoder resolves a relative `source` against the marketplace root
 * and materializes the plugin into
 * `cache/<marketplace>/<plugin>/<version>`.
 * @param {{ version: string }} opts
 * @returns {{ relativePath: string, content: string }}
 */
function buildMarketplaceJson({ version }) {
  const manifest = {
    name: MARKETPLACE_NAME,
    owner: { name: 'Xiangfang Chen', email: '565499699@qq.com' },
    description: 'Local marketplace hosting the gsd-qoder plugin.',
    plugins: [
      {
        name: PLUGIN_NAME,
        source: `./${PLUGIN_SOURCE_SUBDIR}`,
        description: PLUGIN_DESCRIPTION,
        version,
      },
    ],
  };
  return {
    relativePath: '.qoder-plugin/marketplace.json',
    content: JSON.stringify(manifest, null, 2) + '\n',
  };
}

/**
 * Build the wrapped hooks/hooks.json artifact for plugin consumption.
 *
 * Single source of truth with the traditional install: the same descriptor-gated
 * rows, with `${QODER_PLUGIN_ROOT}` as the path prefix. Qoder injects the
 * variable into hook commands, so the versioned cache can move without
 * rewriting the file.
 * @param {{ coreRoot: string }} opts
 * @returns {{ relativePath: string, content: string }}
 */
function buildPluginHooksJson({ coreRoot }) {
  const hooks = projection.buildHooksConfig({
    coreRoot,
    targetRoot: PLUGIN_PATH_PREFIX.replace(/\/$/, ''),
  });
  return {
    relativePath: 'hooks/hooks.json',
    content: JSON.stringify({ hooks }, null, 2) + '\n',
  };
}

/**
 * `bin/gsd_run` — the launcher that makes the bundled engine reachable in
 * plugin mode.
 *
 * Every projected workflow and agent definition calls `gsd_run`, whose inline
 * shim resolves `<project-root>/gsd-core/bin/gsd-tools.cjs` first and falls back
 * to a `gsd_run` on PATH. A plugin runs from the versioned cache, so the first
 * branch misses; Qoder adds the plugin root `bin/` to PATH, which makes this
 * launcher the branch that closes the loop. It resolves the engine from its own
 * location so it works without any config-dir environment variable.
 */
function buildPluginBinArtifact() {
  const script = [
    '#!/usr/bin/env sh',
    '# gsd_run — delegate to the GSD engine bundled with this plugin.',
    '# Added to PATH by Qoder from the plugin root bin/ directory.',
    'set -e',
    'src="$0"',
    'while [ -h "$src" ]; do',
    '  dir="$(cd -P "$(dirname "$src")" && pwd)"',
    '  src="$(readlink "$src")"',
    '  case "$src" in',
    '    /*) ;;',
    '    *) src="$dir/$src" ;;',
    '  esac',
    'done',
    'dir="$(cd -P "$(dirname "$src")" && pwd)"',
    'exec node "$dir/../gsd-core/bin/gsd-tools.cjs" "$@"',
    '',
  ].join('\n');
  return { relativePath: 'bin/gsd_run', content: script };
}

/**
 * Where Qoder materializes the installed plugin.
 *
 * The host copies the marketplace source into
 * `<config>/plugins/cache/<marketplace>/<plugin>/<version>` and runs THAT copy,
 * so this path is the only stable root the projected content can point at. It is
 * predictable at install time, which is why the cache root is baked into
 * content.
 */
function pluginCacheRoot(root, version) {
  return path.join(root, 'plugins', 'cache', MARKETPLACE_NAME, PLUGIN_NAME, version)
    .split(path.sep).join('/');
}

/**
 * The engine shim's project-root line, exactly as gsd-core ships it.
 *
 * WORKFLOWS DEPEND ON THIS MEANING: `_GSD_RUNTIME_ROOT` is the project root
 * (`--cwd "$_GSD_RUNTIME_ROOT"`, `ONBOARDING_ROOT`, …). It must never be
 * repointed at the plugin cache.
 */
const SHIM_RUNTIME_ROOT_SOURCE =
  '_GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"';

/** First resolution branch of the shim, as shipped. */
const SHIM_AT_CALL_SOURCE =
  'if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"';

/**
 * Apply the plugin-mode engine-root injection to one artifact.
 *
 * Two literal patches, applied where the shim exists:
 *   1. after the project-root assignment, add `_GSD_ENGINE_ROOT="<cacheRoot>"`;
 *   2. prepend `${_GSD_ENGINE_ROOT}/gsd-core/bin/gsd-tools.cjs` to the first
 *      `_gsd_at` candidate list.
 * The project-root line and every downstream use of `_GSD_RUNTIME_ROOT` are
 * left untouched, so onboarding still creates `.planning/` in the project.
 *
 * Extension-agnostic on purpose: the shim travels in workflow/agent Markdown
 * and in `gsd-core/workflows/_runtime-launcher.snippet.sh`. Both patches are
 * exact literals, so files without the shim are untouched.
 * @param {{ relativePath: string, content: string }} artifact
 * @param {string} cacheRoot
 */
function retargetShimRuntimeRoot(artifact, cacheRoot) {
  if (!cacheRoot) return artifact;
  if (!artifact.content.includes(SHIM_RUNTIME_ROOT_SOURCE)) return artifact;
  // Only patch the real shim: some references quote a trimmed variant with a
  // plain `if [ -f "$GSD_TOOLS" ]` probe and no `_gsd_at` chain — there the
  // injection would be dead code in documentation.
  if (!artifact.content.includes(SHIM_AT_CALL_SOURCE)) return artifact;
  const engine = cacheRoot.replace(/\/$/, '');
  let content = artifact.content
    .split(SHIM_RUNTIME_ROOT_SOURCE)
    .join(`${SHIM_RUNTIME_ROOT_SOURCE}; _GSD_ENGINE_ROOT="${engine}"`);
  const patchedCall = 'if _gsd_at "${_GSD_ENGINE_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"'
    + ' "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"';
  content = content.split(SHIM_AT_CALL_SOURCE).join(patchedCall);
  return { ...artifact, content };
}

/**
 * Bundle the gsd-core/ runtime directory for the plugin, rewriting config-dir
 * paths to the plugin cache root so the engine resolves inside the plugin.
 * The walk itself lives in projection.cjs, shared with the traditional install.
 * @param {{ coreRoot: string, pathPrefix?: string }} opts
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildGsdCoreArtifacts({ coreRoot, pathPrefix = PLUGIN_PATH_PREFIX }) {
  return projection.buildGsdCoreArtifacts({
    coreRoot,
    pathPrefix,
    transform: (content) => convertToPluginPaths(content, pathPrefix),
  });
}

/**
 * Build the complete artifact list for a Qoder Plugin directory.
 *
 * `cacheRoot` is the path Qoder will run the plugin from
 * (`pluginCacheRoot(root, version)`). When given, every content path is baked to
 * it, because Qoder does not substitute `${QODER_PLUGIN_ROOT}` in
 * skill/command/agent content — it only injects the variable into hook
 * commands. Hook configs keep the variable form.
 *
 * Without `cacheRoot` (tests, ad-hoc builds) the variable form is used as-is.
 *
 * @param {{ coreRoot: string, version: string, cacheRoot?: string }} opts
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildPluginArtifacts({ coreRoot, version, cacheRoot }) {
  const pathPrefix = cacheRoot ? `${cacheRoot.replace(/\/$/, '')}/` : PLUGIN_PATH_PREFIX;
  const artifacts = [
    ...projection.buildProjectedArtifacts({ coreRoot, pathPrefix }),
    ...projection.buildCommandArtifacts({ coreRoot, pathPrefix }),
    ...projection.buildHookArtifacts({ coreRoot, pathPrefix }),
    buildPluginHooksJson({ coreRoot }),
    ...buildGsdCoreArtifacts({ coreRoot, pathPrefix: cacheRoot ? `${cacheRoot.replace(/\/$/, '')}/` : PLUGIN_PATH_PREFIX }),
    // The host puts a plugin's bin/ on PATH; the engine shim's last resolution
    // branch needs a bare `gsd_run` there (see buildPluginBinArtifact).
    buildPluginBinArtifact(),
    // Last so it wins any collision: the bundled engine must self-identify as
    // `qoder`, otherwise it misresolves its runtime to `claude`.
    projection.buildRuntimeMarkerArtifact(),
    buildPluginJson({ version }),
  ];
  // Last writer wins on any residual path collision so the manifest never
  // records the same file twice; insertion order is preserved.
  const byPath = new Map();
  for (const artifact of artifacts) {
    const patched = retargetShimRuntimeRoot(artifact, cacheRoot);
    const content = patched.relativePath.endsWith('.md')
      ? convertToPluginPaths(patched.content, pathPrefix)
      : patched.content;
    byPath.set(patched.relativePath, { ...patched, content });
  }
  return [...byPath.values()];
}

/**
 * Build the marketplace-rooted artifact list: marketplace.json plus the plugin
 * tree under `plugins/gsd-qoder/`.
 * @param {{ coreRoot: string, version: string, cacheRoot?: string }} opts
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildMarketplaceArtifacts({ coreRoot, version, cacheRoot }) {
  return [
    buildMarketplaceJson({ version }),
    ...buildPluginArtifacts({ coreRoot, version, cacheRoot }).map((artifact) => ({
      relativePath: path.posix.join(PLUGIN_SOURCE_SUBDIR, artifact.relativePath),
      content: artifact.content,
    })),
  ];
}

module.exports = Object.freeze({
  PLUGIN_NAME,
  MARKETPLACE_NAME,
  PLUGIN_SOURCE_SUBDIR,
  PLUGIN_PATH_PREFIX,
  SHIM_RUNTIME_ROOT_SOURCE,
  SHIM_AT_CALL_SOURCE,
  convertToPluginPaths,
  buildPluginJson,
  buildMarketplaceJson,
  buildPluginHooksJson,
  buildPluginBinArtifact,
  pluginCacheRoot,
  retargetShimRuntimeRoot,
  buildGsdCoreArtifacts,
  buildPluginArtifacts,
  buildMarketplaceArtifacts,
});