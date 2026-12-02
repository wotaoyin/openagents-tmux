'use strict';

/**
 * The tmux runtime's contract with upstream OpenAgents (fork-only file).
 *
 * The Claude / Codex tmux runtime (docs/claude-tmux.md) is built on the
 * upstream adapters. Everything it takes from them — methods it calls,
 * methods it replaces, fields it reads — is listed here, and checked before
 * an agent starts in tmux. When an upstream update removes or renames one,
 * the agent runs on the upstream (headless) adapter instead and the log says
 * what is missing: the feature degrades, nothing breaks mid-turn.
 *
 * After merging upstream, also run `node scripts/tmux-upstream-check.js`: it
 * reports the upstream methods this runtime replaces or copies whose code
 * changed (drift a name check cannot see).
 */

// What each CLI's tmux runtime needs: its module, the upstream adapter it
// extends, and the env var that turns it on.
const RUNTIMES = {
  claude: { envVar: 'OPENAGENTS_CLAUDE_RUNTIME', module: './claude-tmux', upstream: './claude' },
  codex: { envVar: 'OPENAGENTS_CODEX_RUNTIME', module: './codex-tmux', upstream: './codex' },
};

// BaseAdapter: what the runtime calls…
const BASE_CALLS = [
  'sendStatus', 'sendResponse', 'sendError', 'sendThinking', 'sendTodos', '_redact', '_knownSecrets',
  '_effectiveMode', '_fetchGlossary', 'getBrowserEnabled', 'modelLabel', 'requesterEmailFor',
  '_finishUserStop', '_stoppedBeforeStart', 'getRemainingTodos', '_autoTitleAndSendStatus',
];
// …and what it replaces (the framework still has to call these).
const BASE_HOOKS = [
  '_handleMessage', '_dispatchMessage', '_onControlAction', '_applyThreadHistory',
  '_channelsWithWork', '_stopChannelWork', '_replyOutbox', '_publishResponseArtifacts',
  '_loadSessions', '_saveSessions',
];
// Instance state it reads: name -> expected kind.
const BASE_FIELDS = {
  _log: 'function', client: 'object', workspaceId: 'any', token: 'any', agentName: 'string', endpoint: 'any',
  _channelSessions: 'object', _stoppingChannels: 'set', _channelQueues: 'object', _guestChannels: 'set', _channelBusy: 'set',
};

const CONTRACT = {
  claude: {
    methods: [...BASE_CALLS, ...BASE_HOOKS,
      '_buildClaudeCmd', '_prepareSession', '_composeFinalResponse', '_findClaudeBinary', '_findNodeBin',
      '_bailOnStopDuringTurn', '_buildChannelRecap', '_pinnedUpdatePreamble', '_queueTodoNudge', '_buildTodoNudge'],
    fields: { ...BASE_FIELDS, toolMode: 'any', _mode: 'any' },
    statics: ['_buildChildEnv'],
  },
  codex: {
    methods: [...BASE_CALLS, ...BASE_HOOKS,
      '_findCodexBinary', '_findNodeBin', '_buildInstalledSkillsSection', '_effectiveModel'],
    fields: { ...BASE_FIELDS, toolMode: 'any', _mode: 'any', _useCliMode: 'any', _customProvider: 'any', _directApiKey: 'any', _directBaseUrl: 'any' },
  },
};

/** OPENAGENTS_<CLI>_RUNTIME=tmux in the agent's env selects the tmux runtime (Claude by default). */
function wantsTmuxRuntime(env, type = 'claude') {
  const spec = RUNTIMES[type];
  return !!spec && String((env && env[spec.envVar]) || '').trim().toLowerCase() === 'tmux';
}

/** Methods of the upstream adapter class `Upstream` that the contract needs but it lacks. */
function missingMethods(type, Upstream) {
  const proto = Upstream && Upstream.prototype;
  return [
    ...CONTRACT[type].methods.filter((m) => !proto || typeof proto[m] !== 'function').map((m) => `method ${m}()`),
    ...(CONTRACT[type].statics || []).filter((m) => !Upstream || typeof Upstream[m] !== 'function').map((m) => `static ${m}()`),
  ];
}

function kindOk(value, kind) {
  if (kind === 'any') return true;
  if (kind === 'set') return value instanceof Set;
  if (kind === 'object') return !!value && typeof value === 'object';
  return typeof value === kind;
}

/** Fields of a constructed adapter that the contract needs but are missing or of another kind. */
function badFields(type, adapter) {
  const out = [];
  for (const [name, kind] of Object.entries(CONTRACT[type].fields)) {
    if (!(name in adapter)) out.push(`field ${name} (missing)`);
    else if (!kindOk(adapter[name], kind)) out.push(`field ${name} (not ${kind})`);
  }
  return out;
}

/**
 * Everything the contract finds wrong for `type` against the upstream code
 * loaded now, without starting an agent: [] when the runtime can run.
 */
function upstreamProblems(type) {
  const spec = RUNTIMES[type];
  if (!spec) return [`no tmux runtime for ${type}`];
  try {
    return missingMethods(type, require(spec.upstream));
  } catch (e) {
    return [`could not load ${spec.upstream}: ${e.message}`];
  }
}

/**
 * The tmux adapter for `type` when the agent's env asks for it and upstream
 * still provides what it needs; the upstream adapter (with a logged reason)
 * when it does not; null when tmux was not asked for.
 */
function createTmuxAdapter(type, opts) {
  if (!wantsTmuxRuntime(opts && opts.agentEnv, type)) return null;
  const spec = RUNTIMES[type];
  let problems = upstreamProblems(type);
  let adapter = null;
  if (!problems.length) {
    try {
      const TmuxAdapter = require(spec.module);
      adapter = new TmuxAdapter(opts);
      problems = badFields(type, adapter);
    } catch (e) {
      problems = [`the tmux adapter did not start: ${e.message}`];
    }
  }
  if (!problems.length) return adapter;

  const Upstream = require(spec.upstream);
  const fallback = new Upstream(opts);
  const why = `${spec.envVar}=tmux is set, but this OpenAgents version no longer provides what the tmux runtime needs ` +
    `(${problems.join(', ')}). Running ${type} headless; update the fork (docs/claude-tmux.md, "Updating from upstream").`;
  try { fallback._log(why, 'warn'); } catch { console.warn(why); }
  fallback.tmuxRuntimeProblems = problems;
  return fallback;
}

module.exports = { RUNTIMES, CONTRACT, wantsTmuxRuntime, upstreamProblems, badFields, missingMethods, createTmuxAdapter };
