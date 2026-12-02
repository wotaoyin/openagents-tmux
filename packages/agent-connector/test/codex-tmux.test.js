'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cx = require('../src/adapters/codex-tmux-runtime');
const rt = require('../src/adapters/claude-tmux-runtime');
const { createAdapter, wantsTmuxRuntime } = require('../src/adapters');

describe('codex tmux runtime: command line', () => {
  it('starts a new conversation with hooks, instructions and the MCP server as -c overrides', () => {
    const argv = cx.buildCodexArgv({
      bin: '/bin/codex', model: 'gpt-x', hookCommand: "'/n' '/hook.js' '/ev'",
      developerInstructions: 'Line 1\n"quoted" \\ back', mcp: { command: 'sh', args: ['/spool/mcp.sh'] },
    });
    assert.equal(argv[0], '/bin/codex');
    assert.notEqual(argv[1], 'resume');
    assert.ok(argv.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.ok(argv.includes('--dangerously-bypass-hook-trust'));
    assert.ok(argv.includes('check_for_update_on_startup=false'), 'no update menu at startup');
    assert.deepEqual(argv.slice(argv.indexOf('-m'), argv.indexOf('-m') + 2), ['-m', 'gpt-x']);
    const di = argv.find((a) => a.startsWith('developer_instructions='));
    assert.equal(JSON.parse(di.slice('developer_instructions='.length)), 'Line 1\n"quoted" \\ back');
    assert.ok(argv.includes('mcp_servers.openagents_workspace.command="sh"'));
    assert.ok(argv.includes('mcp_servers.openagents_workspace.args=["/spool/mcp.sh"]'));
    for (const ev of cx.CODEX_HOOK_EVENTS) {
      const v = argv.find((a) => a.startsWith(`hooks.${ev}=`));
      assert.ok(v, ev);
      assert.match(v, /type="command",command=".*hook\.js.*",timeout=10/);
    }
    assert.ok(!argv.join(' ').includes('tok'), 'no token on the command line');
  });

  it('resumes a known conversation with the options after the subcommand', () => {
    const argv = cx.buildCodexArgv({ bin: 'codex', resumeId: 'abc-123', hookCommand: 'h', addDirs: ['/ws'] });
    assert.deepEqual(argv.slice(0, 3), ['codex', 'resume', 'abc-123']);
    assert.deepEqual(argv.slice(-2), ['--add-dir', '/ws']);
    assert.ok(!argv.includes('-m'));
  });
});

describe('codex tmux runtime: rollout and pane', () => {
  it('maps commentary, the model and an interrupt; skips the final answer and tool code', () => {
    const rec = (type, payload) => ({ timestamp: '2026-12-02T09:00:00Z', type, payload });
    assert.deepEqual(cx.interpretCodexRecord(rec('turn_context', { model: 'gpt-6.2-astra' })), [{ kind: 'model', model: 'gpt-6.2-astra' }]);
    assert.deepEqual(cx.interpretCodexRecord(rec('response_item', {
      type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'I’ll run `pwd`.' }],
    })), [{ kind: 'text', text: 'I’ll run `pwd`.' }]);
    assert.deepEqual(cx.interpretCodexRecord(rec('response_item', {
      type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'DONE' }],
    })), []);
    assert.deepEqual(cx.interpretCodexRecord(rec('response_item', { type: 'custom_tool_call', name: 'exec', input: 'text(1)' })), []);
    assert.deepEqual(cx.interpretCodexRecord(rec('event_msg', { type: 'turn_aborted', reason: 'interrupted' })), [{ kind: 'interrupt' }]);
  });

  it('is ready once the composer footer shows, not on the update menu', () => {
    assert.equal(cx.isCodexReady('› Ask Codex to do anything\n\n  ? for shortcuts'), true);
    assert.equal(cx.isCodexReady('  Update available · 0.170.0 → 0.173.0\n› 1. Update now\n  2. Skip\n  enter continue · esc skip'), false);
  });

  it('reads what a slash command printed', () => {
    const pane = [
      '› Reply with the word PONG.',
      '■ Conversation interrupted',
      '/status',
      '',
      '  >_ OpenAI Codex (v0.173.0)',
      '',
      '  Model:               GPT-6.2-Astra (reasoning high)',
      '  Session:             01a2360e-7952',
      '',
      '› Ask Codex to do anything',
      '',
      '  GPT-6.2-Astra high · /tmp',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    assert.equal(cx.codexSlashOutput(pane, '/status'),
      '>_ OpenAI Codex (v0.173.0)\n\nModel:               GPT-6.2-Astra (reasoning high)\nSession:             01a2360e-7952');
    assert.equal(cx.codexSlashOutput('› Ask Codex', '/status'), '');
  });

  it('names Codex sessions in the thread index', () => {
    const md = rt.buildThreadIndex('cx', [{ channel: 'c1', title: 'T', cwd: '/w/threads/c1', sessionId: 's1', transcriptPath: '/r.jsonl', terminal: 'oa-c1',
      others: [{ agent: 'claude', cli: 'claude', sessionId: 's2' }] }], { cli: 'codex' });
    assert.match(md, /Codex session: `s1`/);
    assert.match(md, /agent `claude`, Claude session `s2` \(it is not yours\)/);
    assert.match(md, /~\/\.codex\/sessions/);
  });
});

describe('codex tmux runtime: turns from hook events', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-cx-home-'));
  // Session ids are recorded under OPENAGENTS_HOME; keep test ids out of the real one.
  process.env.OPENAGENTS_HOME = path.join(home, 'oa-home');
  const make = () => {
    const a = createAdapter('codex', {
      workspaceId: 'ws-unit', channelName: 'general', token: 'secret-token', agentName: 'unit-codex',
      endpoint: 'http://127.0.0.1:9', workingDir: path.join(home, 'agent'),
      agentEnv: { OPENAGENTS_CODEX_RUNTIME: 'tmux', OPENAGENTS_WORKSPACES_ROOT: path.join(home, 'ws'), PATH: process.env.PATH },
    });
    a._tmuxRoot = path.join(home, 'tmux', a.agentName);
    a._tmuxSessionsFile = path.join(home, 'sessions.json');
    const sent = [];
    a.sendStatus = async (ch, t) => { sent.push(['status', t]); };
    a.sendResponse = async (ch, t) => { sent.push(['response', t]); };
    a.sendThinking = async (ch, t) => { sent.push(['thinking', t]); };
    return { a, sent };
  };

  it('relays a delivered turn: lazy SessionStart, our prompt, a tool call, the reply', async () => {
    const { a, sent } = make();
    const st = a._thread('channel-1');
    assert.equal(st.cwd, path.join(home, 'ws', 'ws', 'threads', 'channel-1'));
    let result;
    st.pending = { id: 'x', text: 'hello there', submitted: false, resolve: (v) => { st.pending = null; result = v; } };
    await a._onHookEvent(st, { hook_event_name: 'SessionStart', source: 'startup', session_id: 'S1', transcript_path: '/nope.jsonl', _at: Date.now() });
    assert.equal(st.sessionId, 'S1');
    assert.equal(a._channelSessions['channel-1'], 'S1');
    await a._onHookEvent(st, { hook_event_name: 'UserPromptSubmit', session_id: 'S1', prompt: 'hello there' });
    assert.equal(st.pending.submitted, true);
    assert.equal(st.turnActive, true);
    await a._onHookEvent(st, { hook_event_name: 'PreToolUse', session_id: 'S1', tool_name: 'mcp__openagents_workspace__workspace_get_history', tool_input: { query: 'x' } });
    await a._onHookEvent(st, { hook_event_name: 'PreToolUse', session_id: 'S1', tool_name: 'Bash', tool_input: { command: 'curl -H "Authorization: Bearer secret-token" x' } });
    a.sendTodos = async (ch, todos) => { sent.push(['todos', todos]); };
    await a._onHookEvent(st, { hook_event_name: 'PreToolUse', session_id: 'S1', tool_name: 'mcp__openagents_workspace__workspace_put_todos', tool_input: { todos: [{ content: 'a', status: 'in_progress' }] } });
    assert.deepEqual(sent.pop(), ['todos', [{ content: 'a', status: 'in_progress', assignee: undefined }]]);
    await a._onHookEvent(st, { hook_event_name: 'Stop', session_id: 'S1', last_assistant_message: 'DONE' });
    assert.deepEqual(result, { reply: 'DONE' });
    assert.equal(st.turnActive, false);
    assert.deepEqual(sent[0], ['status', 'workspace_get_history › x']);
    assert.match(sent[1][1], /^Bash › /);
    assert.doesNotMatch(sent[1][1], /secret-token/);
  });

  it('ends the turn on Interrupt (Esc)', async () => {
    const { a } = make();
    const st = a._thread('channel-2');
    let result;
    st.pending = { id: 'y', text: 't', submitted: true, resolve: (v) => { st.pending = null; result = v; } };
    st.turnActive = true;
    await a._onHookEvent(st, { hook_event_name: 'Interrupt', session_id: 'S1' });
    assert.deepEqual(result, { interrupted: true });
    assert.equal(st.turnActive, false);
  });

  it('follows /clear: the old session ending later is not the thread ending', async () => {
    const { a, sent } = make();
    const st = a._thread('channel-3');
    st.sessionId = 'OLD'; st.ready = true;
    await a._onHookEvent(st, { hook_event_name: 'SessionStart', source: 'clear', session_id: 'NEW', _at: Date.now() });
    assert.equal(st.sessionId, 'NEW');
    assert.equal(st.introLevel, 'full');
    await a._onHookEvent(st, { hook_event_name: 'SessionEnd', session_id: 'OLD', reason: 'other' });
    assert.equal(st.ready, true);
    assert.equal(sent.filter(([, t]) => /ended/.test(t)).length, 0);
  });

  it('quotes a prompt typed in the terminal above its reply', async () => {
    const { a, sent } = make();
    const st = a._thread('channel-4');
    await a._onHookEvent(st, { hook_event_name: 'UserPromptSubmit', session_id: 'S', prompt: 'what is 2+2?' });
    await a._onHookEvent(st, { hook_event_name: 'Stop', session_id: 'S', last_assistant_message: '4' });
    const reply = sent.find(([k]) => k === 'response');
    assert.match(reply[1], /what is 2\+2\?/);
    assert.match(reply[1], /\n\n4$/);
  });

  it('writes the MCP launcher with the token outside the shared folder and outside argv', () => {
    const { a } = make();
    const st = a._thread('channel-5');
    a._useCliMode = true;
    a._codexBin = process.execPath;   // any existing file
    const built = a._buildLaunch(st, { browserEnabled: false, glossary: null });
    assert.equal(built.ok, true);
    assert.ok(!built.argv.join('\n').includes('secret-token'));
    assert.equal(built.env.OA_WORKSPACE_TOKEN, undefined);
    const mcp = fs.readFileSync(path.join(st.spool, 'mcp.sh'), 'utf-8');
    assert.match(mcp, /export OA_WORKSPACE_TOKEN='secret-token'/);
    assert.match(mcp, /mcp-server/);
    assert.equal(fs.statSync(path.join(st.spool, 'mcp.sh')).mode & 0o777, 0o700);
    assert.ok(!path.join(st.spool, 'mcp.sh').startsWith(st.cwd));
    const di = built.argv.find((x) => x.startsWith('developer_instructions='));
    assert.match(di, /workspace_get_history/);
    assert.match(di, /Workspace instructions/);
  });
});

describe('codex tmux runtime: messages typed into a running turn', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-cx-steer-'));
  process.env.OPENAGENTS_HOME = path.join(home, 'oa-home');
  const make = () => {
    const a = createAdapter('codex', {
      workspaceId: 'ws-unit', channelName: 'general', token: 't', agentName: 'unit-steer',
      endpoint: 'http://127.0.0.1:9', workingDir: path.join(home, 'agent'),
      agentEnv: { OPENAGENTS_CODEX_RUNTIME: 'tmux', OPENAGENTS_WORKSPACES_ROOT: path.join(home, 'ws'), PATH: process.env.PATH },
    });
    a._tmuxRoot = path.join(home, 'tmux', a.agentName);
    a._tmuxSessionsFile = path.join(home, 'sessions.json');
    const typed = [];
    const sent = [];
    a._capture = async () => '• Working (12s • esc to interrupt)';
    a._paste = async (st, text) => { typed.push(text); return { ok: true }; };
    a._keys = async (st, ...k) => { typed.push(k.join(' ')); return { ok: true }; };
    a.sendStatus = async (ch, t) => { sent.push(['status', t]); };
    a.sendResponse = async (ch, t) => { sent.push(['response', t]); };
    a._channelBusy.add('channel-s');
    const st = a._thread('channel-s');
    let result;
    st.pending = { id: 'p', text: 'first', submitted: true, resolve: (v) => { st.pending = null; result = v; } };
    st.turnActive = true;
    st.lastSender = 'alice';
    return { a, st, typed, sent, result: () => result };
  };
  const msg = (content, extra = {}) => ({ content, sessionId: 'channel-s', senderName: 'bob', createdAt: '2026-12-02T10:00:00Z', ...extra });

  it('types a message into our running turn instead of queueing it', async () => {
    const { a, st, typed, sent } = make();
    await a._dispatchMessage(msg('also do X'));
    assert.deepEqual(typed, ['From bob:\nalso do X', 'Enter']);
    assert.equal((a._channelQueues['channel-s'] || []).length, 0);
    assert.equal(st.lastSender, 'bob');
    assert.equal(st.lastDeliveredAt, Date.parse('2026-12-02T10:00:00Z'));
    assert.match(sent[0][1], /Added to the running turn/);
    // Its submission is recognised, not taken for terminal typing.
    await a._onHookEvent(st, { hook_event_name: 'UserPromptSubmit', session_id: 'S', prompt: 'From bob:\nalso do X' });
    assert.equal(st.steered.length, 0);
    assert.equal(st.externalPrompt, null);
    assert.equal(sent.filter(([, t]) => /Typed in the terminal/.test(t)).length, 0);
  });

  it('posts the reply of a typed message that started its own turn', async () => {
    const { a, st, sent } = make();
    await a._dispatchMessage(msg('later'));
    await a._onHookEvent(st, { hook_event_name: 'Stop', session_id: 'S', last_assistant_message: 'first done' });
    await a._onHookEvent(st, { hook_event_name: 'UserPromptSubmit', session_id: 'S', prompt: 'From bob:\nlater' });
    await a._onHookEvent(st, { hook_event_name: 'Stop', session_id: 'S', last_assistant_message: 'later done' });
    assert.deepEqual(sent.filter(([k]) => k === 'response').map(([, t]) => t), ['later done']);
  });

  it('queues routine fires, slash commands, and messages when no turn of ours runs', async () => {
    for (const [m, setup] of [
      [msg('/status'), null],
      [msg('tick', { senderName: 'system:routine' }), null],
      [msg('x'), (st) => { st.pending.slash = true; }],
      [msg('x'), (st) => { st.pending = null; }],
    ]) {
      const { a, st, typed } = make();
      if (setup) setup(st);
      a.sendStatus = async () => {};
      await a._dispatchMessage(m);
      assert.deepEqual(typed, [], JSON.stringify(m));
    }
    const { a, typed } = make();
    a._capture = async () => '› Ask Codex to do anything';   // the turn just ended
    a.sendStatus = async () => {};
    await a._dispatchMessage(msg('x'));
    assert.deepEqual(typed, []);
    assert.equal(a._channelQueues['channel-s'].length, 1);
  });

  it('can be turned off', async () => {
    const { a, typed } = make();
    a.agentEnv.OPENAGENTS_TMUX_STEER = '0';
    a.sendStatus = async () => {};
    await a._dispatchMessage(msg('x'));
    assert.deepEqual(typed, []);
  });
});

describe('codex tmux runtime: selection', () => {
  it('picks the tmux adapter only when asked', () => {
    assert.equal(wantsTmuxRuntime({ OPENAGENTS_CODEX_RUNTIME: 'tmux' }, 'codex'), true);
    assert.equal(wantsTmuxRuntime({ OPENAGENTS_CLAUDE_RUNTIME: 'tmux' }, 'codex'), false);
    assert.equal(wantsTmuxRuntime({ OPENAGENTS_CODEX_RUNTIME: 'tmux' }, 'claude'), false);
    const base = { workspaceId: 'ws-test', channelName: 'general', token: 't', agentName: 'unit-cx', endpoint: 'http://127.0.0.1:9', workingDir: os.tmpdir() };
    assert.equal(createAdapter('codex', { ...base, agentEnv: {} }).constructor.name, 'CodexAdapter');
    assert.equal(createAdapter('codex', { ...base, agentEnv: { OPENAGENTS_CODEX_RUNTIME: 'tmux' } }).constructor.name, 'CodexTmuxAdapter');
  });
});

describe('tmux runtime: slash command panels', () => {
  it('reads a panel left open over the input box, and only then', () => {
    const pane = '   Model:               opus\n   Setting sources:     User settings\n\n   Esc to cancel\n\n';
    assert.equal(rt.slashPanel(pane), 'Model:               opus\nSetting sources:     User settings');
    assert.equal(rt.slashPanel('  Select model\n  › gpt-x\n  Press enter to confirm or esc to go back'), 'Select model\n› gpt-x');
    assert.equal(rt.slashPanel('› Ask Codex to do anything\n  ? for shortcuts'), null);
    assert.equal(rt.slashPanel('• Working (3s • esc to interrupt)\n› '), null);
  });
});

describe('codex tmux runtime: its own turn plumbing (copied from the Claude adapter)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-cx-own-'));
  process.env.OPENAGENTS_HOME = path.join(home, 'oa-home');
  const make = () => createAdapter('codex', {
    workspaceId: 'ws-unit', channelName: 'general', token: 'secret-token', agentName: 'unit-codex',
    endpoint: 'http://127.0.0.1:9', workingDir: path.join(home, 'agent'),
    agentEnv: { OPENAGENTS_CODEX_RUNTIME: 'tmux', OPENAGENTS_WORKSPACES_ROOT: path.join(home, 'ws'), PATH: process.env.PATH },
  });

  it('does not take methods from the Claude adapter', () => {
    const ClaudeAdapter = require('../src/adapters/claude');
    const a = make();
    for (const m of ['_bailOnStopDuringTurn', '_buildChannelRecap', '_pinnedUpdatePreamble', '_queueTodoNudge', '_buildTodoNudge']) {
      assert.notEqual(a[m], ClaudeAdapter.prototype[m], m);
      assert.equal(typeof a[m], 'function', m);
    }
  });

  it('queues one nudge for in-progress todos, none after a stop', async () => {
    const a = make();
    a.getRemainingTodos = async () => [{ content: 'write proof', status: 'in_progress' }, { content: 'later', status: 'pending' }];
    await a._queueTodoNudge('channel-n', {});
    await a._queueTodoNudge('channel-n', {});
    assert.equal(a._channelQueues['channel-n'].length, 1);
    assert.match(a._channelQueues['channel-n'][0].content, /1 remaining task\(s\)[\s\S]*write proof/);
    a._stoppingChannels.add('channel-s');
    assert.equal(await a._buildTodoNudge('channel-s'), null);
  });

  it('builds a recap from the thread when a session cannot be resumed', async () => {
    const a = make();
    a.client = { getRecentMessages: async () => [{ messageId: 'm1', senderName: 'alice', content: 'the plan is X', createdAt: '2026-12-01T00:00:00Z' }] };
    const recap = await a._buildChannelRecap('channel-r', 'go on');
    assert.match(recap, /recap of the conversation/);
  });
});
