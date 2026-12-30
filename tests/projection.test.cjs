'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const projection = require('../src/projection.cjs');
const plugin = require('../src/plugin.cjs');

const coreRoot = path.dirname(require.resolve('@opengsd/gsd-core/package.json'));

test('computePathPrefix emits the $HOME form under home and absolute otherwise', () => {
  const home = os.homedir();
  const underHome = path.join(home, '.qoder');
  assert.equal(
    projection.computePathPrefix({ coreRoot, root: underHome, homedir: () => home }),
    '$HOME/.qoder/',
  );
  assert.equal(
    projection.computePathPrefix({ coreRoot, root: '/tmp/qoder-root', homedir: () => '/Users/tester' }),
    '/tmp/qoder-root/',
  );
});

test('convertClaudeToQoderMarkdown delegates path, branding and command rules to the engine', () => {
  const input = [
    '/gsd:plan-phase',
    '@~/.claude/gsd-core/workflows/help.md',
    '~/.claude/gsd-core/x',
    './.claude',
    'CLAUDE.md',
    'Claude Code',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_PLUGIN_ROOT',
  ].join('\n');
  const out = projection.convertClaudeToQoderMarkdown(input, { coreRoot });
  assert.match(out, /^\/gsd-plan-phase/m);
  assert.match(out, /^@~\/\.qoder\/gsd-core\/workflows\/help\.md/m);
  assert.match(out, /^\$HOME\/\.qoder\/gsd-core\/x/m);
  assert.match(out, /^\.\/\.qoder$/m);
  assert.match(out, /^AGENTS\.md$/m);
  assert.match(out, /^Qoder$/m);
  assert.match(out, /^QODER_CONFIG_DIR$/m);
  assert.match(out, /^QODER_PLUGIN_ROOT$/m);
});

test('projectAgent keeps only name and description and converts the body', () => {
  const source = [
    '---',
    'name: gsd-sample',
    'description: Sample Claude Code agent',
    'tools: Read, Write',
    'color: green',
    '---',
    'Read ~/.claude/gsd-core/x',
  ].join('\n');
  const artifact = projection.projectAgent(source, { coreRoot });
  assert.equal(artifact.relativePath, 'agents/gsd-sample.md');
  assert.match(artifact.content, /^---\nname: gsd-sample\ndescription: Sample Qoder agent\n---/);
  assert.doesNotMatch(artifact.content, /^tools:|^color:/m);
  assert.match(artifact.content, /\$HOME\/\.qoder\/gsd-core\/x/);
});

test('engine bundle registers qoder without rewriting other runtimes', () => {
  const artifacts = projection.buildGsdCoreArtifacts({ coreRoot });
  const registry = artifacts.find((a) => a.relativePath === 'gsd-core/bin/lib/capability-registry.cjs');
  assert.ok(registry);
  assert.match(registry.content, /module\.exports\.runtimes\["qoder"\]/);
  assert.match(registry.content, /"claude"/);

  const policy = artifacts.find((a) => a.relativePath === 'gsd-core/bin/lib/runtime-name-policy.cjs');
  assert.ok(policy);
  assert.match(policy.content, /qoder: 'Qoder'/);
  assert.match(policy.content, /claude: 'Claude Code'/);

  const catalog = artifacts.find((a) => a.relativePath === 'gsd-core/bin/lib/model-catalog.cjs');
  assert.match(catalog.content, /KNOWN_RUNTIMES\.add\("qoder"\)/);
});

test('plugin artifacts point content paths at the resolved cache root', () => {
  const cacheRoot = '/tmp/qoder-plugin-cache';
  const artifacts = plugin.buildPluginArtifacts({ coreRoot, version: '0.0.0', cacheRoot });
  const agent = artifacts.find((a) => a.relativePath === 'agents/gsd-planner.md');
  assert.ok(agent);
  assert.match(agent.content, /@\/tmp\/qoder-plugin-cache\/gsd-core\/references\//);
});
