'use strict';

// Fork-only: what the tmux runtime needs from upstream OpenAgents, checked
// against the upstream code in this tree. After merging upstream, a failure
// here names the dependency that moved (src/adapters/tmux-upstream.js).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const upstream = require('../src/adapters/tmux-upstream');
const rt = require('../src/adapters/claude-tmux-runtime');
const { createAdapter } = require('../src/adapters');
const ClaudeAdapter = require('../src/adapters/claude');
const { WATCH, extract } = require('../scripts/tmux-upstream-check');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-contract-'));
process.env.OPENAGENTS_HOME = path.join(home, 'oa-home');
const opts = (type, extraEnv = {}) => ({
  workspaceId: 'ws-unit', channelName: 'general', token: 'secret-token', agentName: `unit-${type}`,
  endpoint: 'http://127.0.0.1:9', workingDir: path.join(home, type),
  agentEnv: { OPENAGENTS_CLAUDE_RUNTIME: 'tmux', OPENAGENTS_CODEX_RUNTIME: 'tmux', OPENAGENTS_WORKSPACES_ROOT: path.join(home, 'ws'), PATH: process.env.PATH, ...extraEnv },
});

describe('tmux runtime: upstream contract', () => {
  for (const type of ['claude', 'codex']) {
    it(`upstream still provides every method the ${type} runtime uses`, () => {
      assert.deepEqual(upstream.upstreamProblems(type), []);
    });

    it(`a ${type} agent asking for tmux gets the tmux adapter, with every field it reads`, () => {
      const a = createAdapter(type, opts(type));
      assert.equal(a.tmuxRuntimeProblems, undefined, String(a.tmuxRuntimeProblems));
      assert.match(a.constructor.name, /TmuxAdapter$/);
      assert.deepEqual(upstream.badFields(type, a), []);
    });
  }

  it('falls back to the upstream adapter, saying why, when upstream lost something', (t) => {
    const saved = ClaudeAdapter.prototype._buildClaudeCmd;
    delete ClaudeAdapter.prototype._buildClaudeCmd;
    t.after(() => { ClaudeAdapter.prototype._buildClaudeCmd = saved; });
    const a = createAdapter('claude', opts('claude'));
    assert.equal(a.constructor.name, 'ClaudeAdapter');
    assert.deepEqual(a.tmuxRuntimeProblems, ['method _buildClaudeCmd()']);
  });

  it('leaves agents that did not ask for tmux alone', () => {
    const a = createAdapter('claude', { ...opts('claude'), agentEnv: { PATH: process.env.PATH } });
    assert.equal(a.constructor.name, 'ClaudeAdapter');
    assert.equal(a.tmuxRuntimeProblems, undefined);
  });
});

describe('tmux runtime: upstream behavior it relies on', () => {
  const a = createAdapter('claude', opts('claude'));

  it("upstream's Claude command has only flags the TUI runtime has classified", () => {
    const seen = new Set();
    for (const mode of ['execute', 'plan']) {
      for (const resume of [null, 'S-1']) {
        a._mode = mode;
        a._channelSessions['channel-1'] = resume;
        a.workspaceModel = 'claude-sonnet-5-5';
        const built = a._buildClaudeCmd('', 'channel-1', { browserEnabled: true, glossary: null });
        if (built.mcpConfigFile) try { fs.unlinkSync(built.mcpConfigFile); } catch {}
        const { argv, unknownFlags } = rt.toInteractiveArgv(built.cmd, { sessionId: 'X' });
        assert.deepEqual(unknownFlags, [], `classify these in claude-tmux-runtime.js (HEADLESS_ONLY_FLAGS or TUI_FLAGS): ${unknownFlags.join(' ')}`);
        for (const f of Object.keys(rt.HEADLESS_ONLY_FLAGS)) assert.ok(!argv.includes(f), `${f} must not reach the TUI`);
        for (const x of built.cmd) if (/^-/.test(x)) seen.add(x);
      }
    }
    assert.ok(seen.has('--mcp-config'), 'workspace tools still come from --mcp-config');
  });

  it('the turn helpers return what the runtime reads', async () => {
    assert.equal(typeof a._effectiveMode('channel-1'), 'string');
    assert.equal(typeof a.modelLabel(), 'string');
    assert.equal(typeof a._redact('x secret-token y'), 'string');
    assert.ok(!a._redact('x secret-token y').includes('secret-token'), '_redact masks the workspace token');
    assert.ok(Array.isArray(a._knownSecrets()));
    a.client = { ...a.client, getGlossary: async () => { throw new Error('offline'); } };
    const g = await a._fetchGlossary('channel-1');
    assert.equal(typeof g, 'object');
    assert.equal(typeof a._composeFinalResponse({ lastResponseText: ['hi'] }), 'string');
  });

  it('every upstream method under watch still exists (scripts/tmux-upstream-check.js)', () => {
    const missing = [];
    for (const [file, names] of Object.entries(WATCH)) {
      const text = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf-8');
      for (const [name] of names) if (!extract(text, name)) missing.push(`${file} ${name}()`);
    }
    assert.deepEqual(missing, []);
  });
});
