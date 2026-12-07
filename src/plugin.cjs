'use strict';

/**
 * plugin.cjs — Qoder Plugin artifact builder.
 *
 * Produces the artifact set for a self-contained Qoder Plugin directory
 * (.qoder-plugin/plugin.json, agents/, skills/, commands/, hooks/, gsd-core/).
 * Reuses the text conversion and hook-script projection from projection.cjs;
 * adds the plugin manifest, wrapped hooks.json with ${QODER_PLUGIN_ROOT} paths,
 * and bundles the gsd-core runtime directory so skill/agent references resolve
 * within the plugin root.
 */
const fs = require('node:fs');
const path = require('node:path');

const projection = require('./projection.cjs');


/**
 * Replace config-dir gsd-core path references with ${QODER_PLUGIN_ROOT}/gsd-core/
 * so that skills/agents resolve references within the plugin directory.
 * Applied after projection.cjs has already converted .claude → .qoder.
 */
function convertToPluginPaths(content) {
  return content
    .replace(/~\/\.qoder(?:-cn)?\/gsd-core\//g, '${QODER_PLUGIN_ROOT}/gsd-core/')
    .replace(/\.\/\.qoder(?:-cn)?\/gsd-core\//g, '${QODER_PLUGIN_ROOT}/gsd-core/')
    .replace(/\.qoder(?:-cn)?\/gsd-core\//g, '${QODER_PLUGIN_ROOT}/gsd-core/');
}

/**
 * Build the .qoder-plugin/plugin.json manifest artifact.
 * @param {{ version: string }} opts
 * @returns {{ relativePath: string, content: string }}
 */
function buildPluginJson({ version }) {
  const manifest = {
    name: 'gsd-qoder',
    version,
    description: 'GSD spec-driven development system for Qoder — agents, skills, and hooks.',
    author: { name: 'Xiangfang Chen' },
    homepage: 'https://github.com/cainiao1992/gsd-qoder',
    repository: 'https://github.com/cainiao1992/gsd-qoder',
    license: 'Apache-2.0',
    keywords: ['gsd', 'spec-driven-development', 'planning', 'workflow'],
  };
  return {
    relativePath: '.qoder-plugin/plugin.json',
    content: JSON.stringify(manifest, null, 2) + '\n',
  };
}

/**
 * Build the wrapped hooks/hooks.json artifact for plugin consumption.
 * Keeps the { "hooks": {...} } wrapper required by the plugin spec and
 * replaces ${CLAUDE_PLUGIN_ROOT} with ${QODER_PLUGIN_ROOT}.
 * @param {{ coreRoot: string }} opts
 * @returns {{ relativePath: string, content: string }}
 */
function buildPluginHooksJson({ coreRoot }) {
  const hooksJsonPath = path.join(coreRoot, 'hooks', 'hooks.json');
  if (!fs.existsSync(hooksJsonPath)) {
    return { relativePath: 'hooks/hooks.json', content: '{ "hooks": {} }\n' };
  }
  const raw = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
  const sourceHooks = raw.hooks || {};
  const result = {};

  // Same source of truth as the projection: keep only entries whose script is
  // actually bundled, so the plugin's hooks.json cannot point at a missing file.
  const shipped = new Set(projection.discoverHookScripts({ coreRoot }).scripts);

  for (const [event, groups] of Object.entries(sourceHooks)) {
    const filtered = [];
    for (const group of groups) {
      const hooks = (group.hooks || []).filter((h) => {
        const match = /hooks\/([A-Za-z0-9._-]+\.(?:c?js|mjs|sh))/.exec(h.command || '');
        return !match || shipped.has(match[1]);
      });
      if (hooks.length === 0) continue;
      const entry = {
        hooks: hooks.map((h) => ({
          ...h,
          command: h.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, '${QODER_PLUGIN_ROOT}'),
        })),
      };
      if (group.matcher) entry.matcher = group.matcher;
      filtered.push(entry);
    }
    if (filtered.length > 0) result[event] = filtered;
  }

  const output = { ...raw, hooks: result };
  return {
    relativePath: 'hooks/hooks.json',
    content: JSON.stringify(output, null, 2) + '\n',
  };
}

/**
 * Bundle the gsd-core/ runtime directory for the plugin, rewriting config-dir
 * paths to ${QODER_PLUGIN_ROOT} so the engine resolves inside the plugin root.
 * The walk itself lives in projection.cjs, shared with the traditional install.
 * @param {{ coreRoot: string }} opts
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildGsdCoreArtifacts({ coreRoot }) {
  return projection.buildGsdCoreArtifacts({ coreRoot, transform: convertToPluginPaths });
}

/**
 * Build the complete artifact list for a Qoder Plugin directory.
 * @param {{ coreRoot: string, version: string }} opts
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildPluginArtifacts({ coreRoot, version }) {
  const projected = [
    ...projection.buildProjectedArtifacts({ coreRoot }),
    ...projection.buildCommandArtifacts({ coreRoot }),
  ];
  const withPluginPaths = projected.map((art) => ({
    relativePath: art.relativePath,
    content: convertToPluginPaths(art.content),
  }));
  return [
    buildPluginJson({ version }),
    ...withPluginPaths,
    ...projection.buildHookArtifacts({ coreRoot }),
    buildPluginHooksJson({ coreRoot }),
    ...buildGsdCoreArtifacts({ coreRoot }),
    // Last so it wins any collision: the plugin must self-identify as `qoder`,
    // otherwise the bundled engine resolves its runtime to `claude` and reports
    // harness-worktree isolation the host cannot honour.
    projection.buildRuntimeMarkerArtifact(),
  ];
}

module.exports = Object.freeze({
  buildPluginJson,
  buildPluginHooksJson,
  buildGsdCoreArtifacts,
  buildPluginArtifacts,
  convertToPluginPaths,
});
