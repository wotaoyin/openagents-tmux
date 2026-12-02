'use strict';

// A thread's "restart terminal" control resumes the TUI session that thread
// began, closing the TUI first if it is still open.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createAdapter } = require('../src/adapters');

describe('tmux runtime: restart_terminal', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-rt-home-'));
  process.env.OPENAGENTS_HOME = path.join(home, 'oa-home');
  const make = ({ alive = false, resumed = true } = {}) => {
    const a = createAdapter('codex', {
      workspaceId: 'ws-unit', channelName: 'general', token: 'secret-token', agentName: 'unit-codex',
      endpoint: 'http://127.0.0.1:9', workingDir: path.join(home, 'agent'),
      agentEnv: { OPENAGENTS_CODEX_RUNTIME: 'tmux', OPENAGENTS_WORKSPACES_ROOT: path.join(home, 'ws'), PATH: process.env.PATH },
    });
    a._tmuxRoot = path.join(home, 'tmux', a.agentName);
    a._tmuxSessionsFile = path.join(home, 'sessions.json');
    const calls = [];
    const sent = [];
    let open = alive;
    a.sendStatus = async (ch, t) => { sent.push(['status', ch, t]); };
    a.sendError = async (ch, t) => { sent.push(['error', ch, t]); };
    a._fetchGlossary = async () => ({ available: false });
    a.getBrowserEnabled = async () => false;
    a.client = { getSession: async () => ({ title: 'T' }) };
    a._alive = async () => open;
    a._exitInPlace = async () => { calls.push(['exit']); open = false; };
    a._ensureSession = async (st, opts) => { calls.push(['ensure', !!opts.freshContentRef]); open = true; return { ok: true, launched: true, resumed }; };
    return { a, calls, sent };
  };

  it('leaves a thread alone whose terminal was never started', async () => {
    const { a, calls, sent } = make();
    await a._onControlAction('restart_terminal', { channel: 'channel-new' });
    assert.deepEqual(calls, []);
    assert.match(sent[0][2], /No Codex terminal has been started for this thread yet/);
  });

  it('resumes an exited terminal with its session', async () => {
    const { a, calls, sent } = make({ alive: false });
    a._channelSessions['channel-1'] = 'S1';
    await a._onControlAction('restart_terminal', { channel: 'channel-1' });
    assert.deepEqual(calls, [['ensure', true]]);
    assert.equal(a._channelSessions['channel-1'], 'S1');
    assert.match(sent.at(-1)[2], /resumed its conversation\. Attach: `agn attach unit-codex channel-1`/);
  });

  it('closes a running terminal first, then resumes it', async () => {
    const { a, calls } = make({ alive: true });
    a._channelSessions['channel-2'] = 'S2';
    await a._onControlAction('restart_terminal', { channel: 'channel-2' });
    assert.deepEqual(calls, [['exit'], ['ensure', true]]);
  });

  it('does not cut off a running turn', async () => {
    const { a, calls, sent } = make({ alive: true });
    a._channelSessions['channel-3'] = 'S3';
    a._thread('channel-3').turnActive = true;
    await a._onControlAction('restart_terminal', { channel: 'channel-3' });
    assert.deepEqual(calls, []);
    assert.match(sent[0][2], /was not restarted/);
  });

  it('says so when the conversation could not be resumed', async () => {
    const { a, sent } = make({ resumed: false });
    a._channelSessions['channel-4'] = 'S4';
    await a._onControlAction('restart_terminal', { channel: 'channel-4' });
    assert.match(sent.at(-1)[2], /could not be resumed, so a fresh terminal was started/);
  });

  it('ignores main sessions and a missing channel', async () => {
    const { a, calls, sent } = make();
    await a._onControlAction('restart_terminal', { channel: 'dm:human:x@y' });
    await a._onControlAction('restart_terminal', {});
    assert.deepEqual(calls, []);
    assert.deepEqual(sent, []);
  });
});

describe('tmux runtime: a restart keeps the pane and the thread session', () => {
  const { execFileSync } = require('child_process');
  const rt = require('../src/adapters/claude-tmux-runtime');
  const { whereBinary } = require('../src/paths');
  const bin = whereBinary('tmux') || ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find((p) => fs.existsSync(p));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-rt-live-'));

  it('exits the TUI with /exit and relaunches in the same pane', { skip: !bin && 'tmux not installed' }, async (t) => {
    const socket = `oa-test-${process.pid}`;
    const tmux = new rt.Tmux(bin, socket);
    t.after(() => { try { execFileSync(bin, ['-L', socket, 'kill-server']); } catch {} });
    const a = createAdapter('codex', {
      workspaceId: 'ws-unit', channelName: 'general', token: 'secret-token', agentName: 'unit-codex',
      endpoint: 'http://127.0.0.1:9', workingDir: path.join(home, 'agent'),
      agentEnv: { OPENAGENTS_CODEX_RUNTIME: 'tmux', OPENAGENTS_WORKSPACES_ROOT: path.join(home, 'ws'), PATH: process.env.PATH },
    });
    a._tmuxRoot = path.join(home, 'tmux', a.agentName);
    a._tmuxSessionsFile = path.join(home, 'sessions.json');
    a._tmux = tmux;
    const st = a._thread('channel-live');
    fs.mkdirSync(st.cwd, { recursive: true });
    const marker = path.join(home, 'got-exit');
    // A stand-in TUI: exits on the line "/exit", noting it got it.
    const fake = `sh -c 'while read l; do [ "$l" = "/exit" ] && { touch ${marker}; exit 0; }; done'`;
    // A second agent in the same thread session, so it is not the last pane either way.
    await tmux.openPane(st.group, st.cwd, 'sleep 60', { key: 'other', label: 'other', title: 'T' });
    const opened = await a._open(st, fake);
    assert.equal(opened.ok, true);
    const pane = st.paneId;

    await a._exitInPlace(st);
    assert.ok(fs.existsSync(marker), 'the TUI got /exit');
    assert.equal(await tmux.paneDead(pane), true);
    assert.equal(await a._alive(st), false, 'an exited pane kept for the relaunch is not live');

    const again = await a._open(st, 'sleep 60');
    assert.equal(again.ok, true);
    assert.equal(st.paneId, pane, 'relaunched in the same pane');
    assert.equal(await tmux.paneDead(pane), false);
    assert.equal(await a._alive(st), true);
    assert.equal(await tmux.hasSession(st.group), true);
    const remain = execFileSync(bin, ['-L', socket, 'show-options', '-p', '-t', pane, '-v', 'remain-on-exit'], { encoding: 'utf-8' }).trim();
    assert.equal(remain, 'off', 'later exits close the pane as usual');
  });
});
