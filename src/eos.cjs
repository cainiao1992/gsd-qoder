'use strict';

/**
 * gsd-qoder — EoS core module.
 *
 * Declares Qoder's host-integration axes (sourced from docs.qoder.com/cli/),
 * runs the GSD host-integration handshake against the installed @opengsd/gsd-core, and
 * exposes the declarative adapter that install/uninstall consume.
 *
 * Every axis value traces to a cited Qoder CLI doc — see README § Axis provenance.
 * Qoder moved these docs from /en/cli/* to /cli/*; cite the current paths only.
 */

const path = require('node:path');

// Qoder's nine negotiated axes — verbatim from the round-17 descriptor
// (capabilities/qoder/capability.json), each value documented at docs.qoder.com.
const QODER_AXES = Object.freeze({
  embeddingMode: 'declarative',
  commandSurface: 'slash-file',
  dispatch: Object.freeze({
    namedDispatch: true,
    nested: true,
    // ADR-1239 fail-closes an `undocumented` sub-field to its safe default:
    // maxDepth 0 means GSD flattens (no nested dispatch), maxConcurrency 1 means
    // one worker. Qoder documents that parallel and nested Subagents are possible
    // but states no numeric ceiling, so guessing one would be unsourced.
    maxDepth: 'undocumented',
    background: true,
    subagentToolkit: 'full',
    backgroundDispatch: true,
    // ADR-1239 #2584 closed vocabulary: harness-worktree | orchestrator-worktree |
    // none | undocumented.
    //
    // `harness-worktree` is the documented value, structurally identical to the
    // ADR's cursor row: the host's own CLI creates and binds the worktree per
    // session, and GSD never runs git itself. Qoder documents `--worktree [name]`
    // as "start a session in an isolated git worktree ... ideal for handling
    // multiple tasks in parallel", placed at `<repo>/.qoder/worktrees/<name>`
    // with its own temporary branch, and composable with headless `-p`. Together
    // with native parallel Subagents and the per-agent `isolation: worktree`
    // frontmatter, both requirements of the harness-worktree row are met.
    //
    // Note the split between declaration and execution: the engine resolves the
    // isolation it actually applies from its OWN registry
    // (`registry.runtimes[runtimeId]`), which ships 19 runtimes and has no
    // `qoder` entry, so `query dispatch-isolation` still fails closed to `none`
    // until gsd-core adds one carrying `harnessIsolationFlag`. The install marker
    // exists so that lookup degrades to `none` rather than misresolving to
    // `claude`/`harness-worktree` with claude's `isolation="worktree"` flag.
    isolation: 'harness-worktree',
    maxConcurrency: 'undocumented',
  }),
  modelMode: 'passive',
  hookBus: 'host',
  stateIO: 'filesystem',
  transport: 'mcp',
  runtime: 'node',
  effortSurface: 'argv',
});

let cached;

/** Resolve the installed @opengsd/gsd-core root directory. */
function resolveCoreRoot() {
  return path.dirname(require.resolve('@opengsd/gsd-core/package.json'));
}

/** Load the Host-Integration SDK from gsd-core's compiled lib. */
function loadSdk(coreRoot = resolveCoreRoot()) {
  return require(path.join(coreRoot, 'gsd-core', 'bin', 'lib', 'host-integration-sdk.cjs'));
}

/** Initialise the EoS: handshake, negotiate, freeze adapters. Cached. */
function initialize() {
  if (cached) return cached;
  const coreRoot = resolveCoreRoot();
  const SDK = loadSdk(coreRoot);
  const request = SDK.buildHandshakeRequest({
    protocolVersion: SDK.PROTOCOL_VERSION,
    axes: QODER_AXES,
  });
  const negotiation = SDK.handleHandshakeRequest(request);
  const profile = SDK.profileOf(negotiation.effective);
  if (profile !== 'declarative-cli') {
    throw new Error(`gsd-qoder: expected declarative-cli profile, got ${JSON.stringify(profile)}`);
  }
  if (negotiation.protocolVersion < 1) {
    throw new Error(`gsd-qoder: unsupported protocol version ${JSON.stringify(negotiation.protocolVersion)}`);
  }

  cached = Object.freeze({
    SDK,
    coreRoot,
    cliPath: path.join(coreRoot, 'gsd-core', 'bin', 'gsd-tools.cjs'),
    axes: QODER_AXES,
    request,
    negotiation,
    profile,
    adapter: SDK.createDeclarativeAdapter({ runtime: 'qoder' }),
  });
  return cached;
}

module.exports = Object.freeze({ QODER_AXES, resolveCoreRoot, loadSdk, initialize });
