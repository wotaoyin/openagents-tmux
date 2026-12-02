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

describe('claude tmux runtime: thread sessions with a pane per agent', () => {
  it('names a thread session and tags panes', () => {
    assert.equal(rt.threadGroupName('channel-1', false), 'oa-channel-1');
    assert.equal(rt.threadGroupName('dm-abc', true), 'oa-main');
    assert.equal(rt.paneKey('ws', 'claude-planner', 'channel-1'), 'ws/claude-planner/channel-1');
  });

  const tmuxBin = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find((p) => fs.existsSync(p));
  it('opens agent panes in one session, finds them by tag, closes one', { skip: !tmuxBin }, async () => {
    const t = new rt.Tmux(tmuxBin, `oa-test-${process.pid}`);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-pane-'));
    try {
      const a = await t.openPane('oa-channel-x', cwd, 'sleep 30', { key: 'w/a/x', label: 'agent-a', title: 'Thread X' });
      const b = await t.openPane('oa-channel-x', cwd, 'sleep 30', { key: 'w/b/x', label: 'agent-b', title: 'Thread X' });
      const c = await t.openPane('oa-channel-x', cwd, 'sleep 30', { key: 'w/c/x', label: 'agent-c', title: 'Thread X' });
      assert.ok(a.ok && b.ok && c.ok);
      assert.deepEqual(await t.listSessions(), ['oa-channel-x']);
      assert.equal(await t.findPane('w/b/x'), b.pane);
      assert.equal(await t.findPane('w/zzz/x'), null);
      const labels = await t.run(['list-panes', '-t', '=oa-channel-x:', '-F', '#{@oa_label}']);
      assert.deepEqual(labels.stdout.trim().split('\n').sort(), ['agent-a', 'agent-b', 'agent-c']);
      await t.killPane(b.pane);
      assert.equal(await t.findPane('w/b/x'), null);
      assert.equal(await t.findPane('w/a/x'), a.pane);
    } finally {
      await t.run(['kill-server']);
    }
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
    const s = rt.buildHookSettings('/n o/node', '/h.js', '/ev dir');
    assert.deepEqual(Object.keys(s.hooks).sort(), [...rt.HOOK_EVENTS].sort());
    assert.equal(s.hooks.Stop[0].hooks[0].command, `'/n o/node' '/h.js' '/ev dir'`);
  });
});

describe('claude tmux runtime: prompts', () => {
  it('introduces the thread only when asked, and names a sender only when given', () => {
    const full = rt.buildPastedPrompt({ intro: 'full', agentName: 'claude', title: 'My\nthread', channel: 'channel-1', sender: 'Wotao', content: 'line1\r\nline2' });
    assert.match(full, /^\[OpenAgents\] You are the agent "claude" in the OpenAgents thread "My thread" \(channel-1\)\./);
    assert.match(full, /\n\nFrom Wotao:\nline1\nline2$/);
    assert.match(rt.buildPastedPrompt({ intro: 'brief', title: 'T', content: 'x' }), /^\[OpenAgents\] Reminder: .*\n\nx$/);
    assert.equal(rt.buildPastedPrompt({ intro: null, sender: null, content: ' /clear ' }), '/clear');
    assert.equal(rt.buildPastedPrompt({ notice: 'Folder moved to /x.', content: 'hi' }), '[OpenAgents] Folder moved to /x.\n\nhi');
  });

  it('matches a submitted prompt to the pasted text', () => {
    const pasted = 'From Wotao:\nplease look at the build log and tell me what failed';
    assert.equal(rt.samePrompt(pasted.replace('\n', '  \n '), pasted), true);
    assert.equal(rt.samePrompt('something I typed by hand in the terminal', pasted), false);
    assert.equal(rt.samePrompt('', pasted), false);
    // Claude Code wraps pasted text in the submitted prompt.
    assert.equal(rt.samePrompt(`\n\n<pasted_content id="0f86">\n${pasted}\n</pasted_content id="0f86">\n`, pasted), true);
  });

  it('recognises slash commands, with or without a mention', () => {
    assert.equal(rt.slashCommandIn('/clear'), '/clear');
    assert.equal(rt.slashCommandIn('@claude  /compact keep the API notes', 'claude'), '/compact keep the API notes');
    assert.equal(rt.slashCommandIn('/Users/me/file.txt explain this', 'claude'), null);
    assert.equal(rt.slashCommandIn('/clear\nand more', 'claude'), null);
    assert.equal(rt.slashCommandIn('please /clear', 'claude'), null);
  });

  it('extracts what a slash command printed', () => {
    const pane = [
      '❯ earlier prompt', '⏺ answer',
      '❯ /context', '  ⎿  Context Usage', '     47.9k/1m tokens (5%)', '',
      '────────────', '❯ ', '────────────', '  ⏵⏵ bypass permissions on',
    ].join('\n');
    assert.equal(rt.slashOutput(pane, '/context'), 'Context Usage\n47.9k/1m tokens (5%)');
    assert.equal(rt.slashOutput('❯ /clear\n' + ' '.repeat(60) + '0 tokens\n──────────\n❯ ', '/clear'), '');
  });

  it('redacts secrets in quoted lines without eating tool names or paths', () => {
    const secret = 'nDD5iJ2jPispVmvGuaE0BtmTnnlFUJFmRPwMrPrP0pE';
    assert.equal(rt.redactQuoted(`curl -H "X-Workspace-Token: ${secret}" https://h/v1`, [secret]), 'curl -H "X-Workspace-Token: [REDACTED]" https://h/v1');
    assert.equal(rt.redactQuoted('curl -H "X-Workspace-Token: otherTokenValue123456" x', []), 'curl -H "X-Workspace-Token: [REDACTED]" x');
    assert.equal(rt.redactQuoted('select:mcp__openagents-workspace__workspace_get_agents', []), 'select:mcp__openagents-workspace__workspace_get_agents');
    assert.equal(rt.redactQuoted('ls /x/-Users-wotaoyin-dev-OpenAgents-Workspace-Project/y', []), 'ls /x/-Users-wotaoyin-dev-OpenAgents-Workspace-Project/y');
  });

  it('quotes a terminal prompt and sets a UTF-8 locale', () => {
    assert.equal(rt.terminalQuote('a\nb'), '> **Typed in the terminal:**\n> a\n> b');
    assert.equal(rt.withUtf8Locale({}).LANG, 'en_US.UTF-8');
    assert.equal(rt.withUtf8Locale({ LANG: 'zh_CN.UTF-8' }).LANG, 'zh_CN.UTF-8');
    assert.equal(rt.withUtf8Locale({ LC_ALL: 'C' }).LC_ALL, 'en_US.UTF-8');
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

describe('claude tmux runtime: agent, workspace and main session', () => {
  it('appends the role file to the system prompt', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-role-'));
    assert.equal(rt.readRoleFile(dir), '');
    fs.writeFileSync(path.join(dir, 'ROLE.md'), '  You plan; you never write code.  ');
    const role = rt.readRoleFile(dir);
    assert.equal(role, 'You plan; you never write code.');
    assert.match(rt.withRole('SYS', role, 'claude-planner'), /^SYS\n\n# Your role \(from ROLE\.md in the folder of agent "claude-planner"\)\n\nYou plan; you never write code\.\n$/);
    assert.equal(rt.withRole('SYS', '', 'x'), 'SYS');
  });

  it('gives the main session its own intro and the workspace folder', () => {
    const p = rt.buildPastedPrompt({ intro: 'full', main: true, agentName: 'claude-planner', content: 'hi' });
    assert.match(p, /this terminal is your main session/);
    assert.match(p, /THREADS\.md/);
    const { argv } = rt.toInteractiveArgv(['c', '-p', ''], { sessionId: 's', addDirs: ['/ws'] });
    assert.deepEqual(argv, ['c', '--session-id', 's', '--add-dir', '/ws']);
  });

  it('finds credential skills in folders above the workspace', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-skills-'));
    const ws = path.join(root, 'a', 'workspaces', 'w');
    fs.mkdirSync(ws, { recursive: true });
    assert.deepEqual(rt.credentialSkillsAbove(ws, root), []);
    fs.mkdirSync(path.join(root, 'a', '.claude', 'skills', 'openagents-workspace-claude'), { recursive: true });
    fs.mkdirSync(path.join(root, 'a', '.claude', 'skills', 'my-own-skill'), { recursive: true });
    assert.deepEqual(rt.credentialSkillsAbove(ws, root), [path.join(root, 'a', '.claude', 'skills', 'openagents-workspace-claude')]);
  });

  it('writes a thread index, newest first', () => {
    const md = rt.buildThreadIndex('claude', [
      { channel: 'channel-1', title: 'Old', cwd: '/w/threads/channel-1', sessionId: 'a', lastActivity: 1000, terminal: 'oa-claude-channel-1' },
      { channel: 'dm:human:x', main: true, cwd: '/agent', sessionId: 'b', lastActivity: 2000, busy: true, terminal: 'oa-claude-dm-1' },
    ]);
    assert.ok(md.indexOf('Main session (this folder) — busy') < md.indexOf('## Old'));
    assert.match(md, /tmux -L openagents attach -t oa-claude-channel-1/);
    const withOthers = rt.buildThreadIndex('claude', [{ channel: 'c', cwd: '/w', sessionId: 'a', terminal: 't', others: [{ agent: 'codex', sessionId: 'zzz' }] }]);
    assert.match(withOthers, /also in this folder: agent `codex`, Claude session `zzz`/);
    assert.match(rt.workspaceClaudeMd('9ea52ab9-b275'), /^# OpenAgents workspace 9ea52ab9\n/);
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
    // The folder as an argument works without the env var (a background session host).
    const argDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-tmux-hook-arg-'));
    execFileSync(process.execPath, [hook, argDir], { input: '{"hook_event_name":"Stop"}', env: {} });
    assert.equal(fs.readdirSync(argDir).length, 1);
    // No events dir at all: still exits 0.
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
