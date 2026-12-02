'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const rt = require('../src/adapters/claude-tmux-runtime');
const { createAdapter, wantsTmuxRuntime } = require('../src/adapters');

describe('claude tmux runtime: names', () => {
  it('keeps plain channel names and hashes DMs and odd names', () => {
    assert.equal(rt.channelSlug('channel-67a9bbfc'), 'channel-67a9bbfc');
    assert.match(rt.channelSlug('dm:human:a@b.com'), /^dm-[0-9a-f]{10}$/);
    assert.notEqual(rt.channelSlug('dm:human:a@b.com'), rt.channelSlug('dm:human:c@b.com'));
    const odd = rt.channelSlug('weird name/with:stuff');
    assert.match(odd, /^weird-name-with-stuff-[0-9a-f]{8}$/);
    assert.ok(rt.channelSlug('x'.repeat(200)).length <= 41);
  });

  it('makes tmux-safe session names', () => {
    assert.equal(rt.tmuxSessionName('claude', 'channel-1'), 'oa-claude-channel-1');
    assert.doesNotMatch(rt.tmuxSessionName('my.agent:1', 's'), /[.:]/);
  });
});

describe('claude tmux runtime: launch', () => {
  it('converts the headless command to an interactive one', () => {
    const cmd = ['/bin/claude', '-p', 'hello', '--output-format', 'stream-json', '--verbose',
      '--append-system-prompt', 'SYS', '--model', 'opus', '--disallowedTools', 'AskUserQuestion',
      '--dangerously-skip-permissions', '--allowedTools', 'Read', 'Bash'];
    const r = rt.toInteractiveArgv(cmd, { systemPromptFile: '/s.md', settingsFile: '/h.json', sessionId: 'abc', displayName: 'n' });
    assert.equal(r.systemPrompt, 'SYS');
    assert.deepEqual(r.argv, ['/bin/claude', '--model', 'opus', '--disallowedTools', 'AskUserQuestion',
      '--dangerously-skip-permissions', '--allowedTools', 'Read', 'Bash',
      '--append-system-prompt-file', '/s.md', '--settings', '/h.json', '--session-id', 'abc', '--name', 'n']);
  });

  it('keeps --resume and adds no session id when resuming or forking', () => {
    const resumed = rt.toInteractiveArgv(['c', '-p', '', '--resume', 'S1'], { sessionId: 'new' });
    assert.deepEqual(resumed.argv, ['c', '--resume', 'S1']);
    assert.equal(resumed.resumeId, 'S1');
    const forked = rt.toInteractiveArgv(['c', '-p', '', '--resume', 'SEED', '--fork-session'], { sessionId: 'new' });
    assert.deepEqual(forked.argv, ['c', '--resume', 'SEED', '--fork-session']);
    assert.equal(forked.resumeId, null);
  });

  it('writes a launch script sh can run, without pane-owned env', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-tmux-test-'));
    const script = rt.buildLaunchScript({
      env: { A: "it's", TERM: 'sentinel-term', TMUX: '/x', 'BAD-NAME': '1', PATH: process.env.PATH },
      cwd: dir,
      argv: ['/bin/sh', '-c', 'printf "%s|%s|%s" "$A" "${TERM-unset}" "$(pwd -P)"'],
    });
    assert.doesNotMatch(script, /TERM=|TMUX=|BAD-NAME/);
    const file = path.join(dir, 'launch.sh');
    fs.writeFileSync(file, script);
    const out = execFileSync('/bin/sh', [file], { env: { PATH: process.env.PATH }, encoding: 'utf-8' });
    const [a, term, cwd] = out.split('|');
    assert.equal(a, "it's");
    assert.notEqual(term, 'sentinel-term');
    assert.equal(cwd, fs.realpathSync(dir));
  });

  it('builds hook settings for every event it needs', () => {
    const s = rt.buildHookSettings('/n o/node', '/h.js');
    assert.deepEqual(Object.keys(s.hooks).sort(), [...rt.HOOK_EVENTS].sort());
    assert.equal(s.hooks.Stop[0].hooks[0].command, `'/n o/node' '/h.js'`);
  });
});

describe('claude tmux runtime: prompts', () => {
  it('marks pasted prompts and finds the marker again', () => {
    const p = rt.buildPastedPrompt({ id: 'ab12', title: 'My\nthread', sender: 'Wotao', content: 'line1\r\nline2' });
    assert.equal(p, '[OpenAgents #ab12] · thread "My thread" · from Wotao\nline1\nline2');
    assert.equal(rt.markerIn(p), 'ab12');
    assert.equal(rt.markerIn('typed by hand'), null);
    assert.equal(rt.markerIn('<task-notification>'), null);
  });

  it('passes only new messages from others to a live session', () => {
    const msgs = [
      { messageId: 'm1', sessionId: 'c', senderType: 'human', senderName: 'h', content: 'old', createdAt: '2026-01-01T00:00:00Z' },
      { messageId: 'm2', sessionId: 'c', senderType: 'agent', senderName: 'claude', content: 'my reply', createdAt: '2026-01-01T00:01:00Z' },
      { messageId: 'm3', sessionId: 'c', senderType: 'agent', senderName: 'codex', content: 'codex says', createdAt: '2026-01-01T00:02:00Z' },
      { messageId: 'm4', sessionId: 'c', senderType: 'agent', senderName: 'codex', messageType: 'status', content: 'Bash › ls', createdAt: '2026-01-01T00:02:30Z' },
      { messageId: 'm5', sessionId: 'c', senderType: 'human', senderName: 'h', content: 'now', createdAt: '2026-01-01T00:03:00Z' },
    ];
    const current = msgs[4];
    const block = rt.buildNewMessagesBlock(msgs, 'c', current, { sinceMs: Date.parse('2026-01-01T00:00:30Z'), selfName: 'claude' });
    assert.match(block, /codex says/);
    assert.doesNotMatch(block, /old|my reply|Bash|"now"/);
    assert.equal(rt.buildNewMessagesBlock(msgs.slice(0, 2), 'c', current, { sinceMs: Date.parse('2026-01-01T00:00:30Z'), selfName: 'claude' }), '');
  });
});

describe('claude tmux runtime: transcript', () => {
  it('maps assistant text, tools and todos, and skips sidechains', () => {
    const rec = { type: 'assistant', message: { model: 'claude-opus-5-5', content: [
      { type: 'text', text: ' hi ' },
      { type: 'tool_use', name: 'Bash', input: { command: 'ls' } },
      { type: 'tool_use', name: 'TodoWrite', input: { todos: [{ content: 'a', status: 'in_progress' }] } },
    ] } };
    const items = rt.interpretTranscriptRecord(rec);
    assert.deepEqual(items.map((i) => i.kind), ['model', 'text', 'tool', 'todos', 'tool']);
    assert.equal(items[2].preview, 'ls');
    assert.deepEqual(rt.interpretTranscriptRecord({ ...rec, isSidechain: true }), []);
  });

  it('recognises an Esc interrupt', () => {
    const rec = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } };
    assert.deepEqual(rt.interpretTranscriptRecord(rec), [{ kind: 'interrupt' }]);
    assert.deepEqual(rt.interpretTranscriptRecord({ type: 'user', message: { content: 'hello' } }), []);
  });

  it('recognises the trust screen', () => {
    assert.equal(rt.isTrustPrompt('Is this a project you trust?\n❯ No, exit\n  Yes, I trust this folder'), true);
    assert.equal(rt.isTrustPrompt('❯ Try "fix lint errors"'), false);
    assert.equal(rt.trustCursorOnYes('❯ No, exit\n  Yes, I trust this folder'), false);
    assert.equal(rt.trustCursorOnYes('  No, exit\n❯ Yes, I trust this folder'), true);
  });
});

describe('claude tmux runtime: hook script', () => {
  it('drops the event JSON as one file and exits 0', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-tmux-hook-'));
    const hook = path.join(__dirname, '..', 'src', 'adapters', 'claude-tmux-hook.js');
    execFileSync(process.execPath, [hook], { input: '{"hook_event_name":"Stop"}', env: { OA_TMUX_EVENTS: dir } });
    execFileSync(process.execPath, [hook], { input: '{"hook_event_name":"SessionEnd"}', env: { OA_TMUX_EVENTS: dir } });
    const files = fs.readdirSync(dir).sort();
    assert.equal(files.length, 2);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf-8')).hook_event_name, 'Stop');
    // No events dir: still exits 0.
    execFileSync(process.execPath, [hook], { input: '{}', env: {} });
  });
});

describe('claude tmux runtime: selection', () => {
  it('picks the tmux adapter only when asked', () => {
    assert.equal(wantsTmuxRuntime({ OPENAGENTS_CLAUDE_RUNTIME: 'TMUX ' }), true);
    assert.equal(wantsTmuxRuntime({}), false);
    const base = { workspaceId: 'ws-test', channelName: 'general', token: 't', agentName: 'unit-tmux', endpoint: 'http://127.0.0.1:9', workingDir: os.tmpdir() };
    assert.equal(createAdapter('claude', { ...base, agentEnv: {} }).constructor.name, 'ClaudeAdapter');
    assert.equal(createAdapter('claude', { ...base, agentEnv: { OPENAGENTS_CLAUDE_RUNTIME: 'tmux' } }).constructor.name, 'ClaudeTmuxAdapter');
  });
});
