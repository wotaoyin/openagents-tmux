'use strict';

// Files an agent produces in a thread's folder reach the thread: linked from
// the final reply (tmux runtime), or uploaded by path (workspace_write_file).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { publishResponseArtifacts } = require('../src/adapters/response-artifacts');
const { McpServer, readLocalFileForUpload } = require('../src/mcp-server');
const { createAdapter } = require('../src/adapters');

const PDF = { '.pdf': 'application/pdf' };

describe('response artifacts: folders, types and size', () => {
  it('delivers from any allowed folder, with widened types and size', async () => {
    const a = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-a-'));
    const b = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-b-'));
    fs.writeFileSync(path.join(a, 'paper.pdf'), Buffer.alloc(6 * 1024 * 1024, 1));
    fs.writeFileSync(path.join(b, 'notes.pdf'), '%PDF');
    const calls = [];
    const r = await publishResponseArtifacts({
      content: `[p](${a}/paper.pdf) and [n](notes.pdf)`,
      roots: [a, b], types: PDF, maxBytes: 10 * 1024 * 1024,
      upload: async (name, b64, type) => { calls.push([name, type, Buffer.from(b64, 'base64').length]); return { id: name }; },
    });
    assert.deepEqual(calls, [['paper.pdf', 'application/pdf', 6 * 1024 * 1024], ['notes.pdf', 'application/pdf', 4]]);
    assert.equal(r.content, '[p](/v1/files/paper.pdf) and [n](/v1/files/notes.pdf)');
  });

  it('keeps the upstream defaults: documents only, up to 5 MB', async () => {
    const a = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-d-'));
    fs.writeFileSync(path.join(a, 'paper.pdf'), '%PDF');
    const r = await publishResponseArtifacts({ content: '[p](paper.pdf)', workingDir: a, upload: async () => assert.fail('no upload') });
    assert.equal(r.content, '[p](paper.pdf)');
  });

  it('matches a folder spelled in another case on a case-insensitive disk', async (t) => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-c-'));
    const root = path.join(parent, 'OpenAgents');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'x.pdf'), '%PDF');
    const lower = path.join(parent, 'openagents', 'x.pdf');
    if (!fs.existsSync(lower)) return t.skip('case-sensitive disk');
    const calls = [];
    await publishResponseArtifacts({ content: `[x](${lower})`, roots: [root], types: PDF, upload: async (n) => { calls.push(n); return { id: 'x' }; } });
    assert.deepEqual(calls, ['x.pdf']);
  });
});

describe('tmux runtime: thread replies attach files from the thread folder', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-art-home-'));
  process.env.OPENAGENTS_HOME = path.join(home, 'oa-home');
  const make = () => {
    const a = createAdapter('codex', {
      workspaceId: 'ws-unit', channelName: 'general', token: 'secret-token', agentName: 'unit-codex',
      endpoint: 'http://127.0.0.1:9', workingDir: path.join(home, 'agent'),
      agentEnv: { OPENAGENTS_CODEX_RUNTIME: 'tmux', OPENAGENTS_WORKSPACES_ROOT: path.join(home, 'ws'), PATH: process.env.PATH },
    });
    a._tmuxRoot = path.join(home, 'tmux', a.agentName);
    a._tmuxSessionsFile = path.join(home, 'sessions.json');
    a._responseOutboxDirectory = path.join(home, 'outbox');
    const uploads = [];
    const sent = [];
    a.client = {
      uploadFile: async (ws, token, filename, b64, opts) => { uploads.push({ filename, type: opts.contentType, channel: opts.channelName }); return { id: `id-${filename}` }; },
      sendMessage: async (...args) => { sent.push(args); return {}; },
    };
    return { a, uploads, sent };
  };

  it('uploads a PDF linked from the thread folder and from shared/, not from another thread', async () => {
    const { a, uploads, sent } = make();
    const st = a._thread('channel-art');
    fs.mkdirSync(st.cwd, { recursive: true });
    fs.writeFileSync(path.join(st.cwd, 'paper.pdf'), '%PDF-1.7');
    const shared = path.join(a._workspaceDir(), 'shared');
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, 'plot.png'), 'png');
    const other = path.join(a._workspaceDir(), 'threads', 'channel-other');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'secret.pdf'), '%PDF');
    await a.sendResponse('channel-art', `See [paper](${st.cwd}/paper.pdf), [plot](${shared}/plot.png) and [x](${other}/secret.pdf).`);
    assert.deepEqual(uploads.map((u) => [u.filename, u.type, u.channel]), [
      ['paper.pdf', 'application/pdf', 'channel-art'],
      ['plot.png', 'image/png', 'channel-art'],
    ]);
    const [, , , content, opts] = sent[0];
    assert.match(content, /\[paper\]\(\/v1\/files\/id-paper\.pdf\)/);
    assert.match(content, /secret\.pdf\)/);
    assert.equal(opts.attachments.length, 2);
  });
});

describe('workspace_write_file with a path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-wf-'));
  fs.writeFileSync(path.join(dir, 'paper.pdf'), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]));
  const server = () => {
    const uploads = [];
    const ws = { uploadFile: async (w, t, filename, b64, opts) => { uploads.push({ filename, bytes: Buffer.from(b64, 'base64'), opts }); return { id: 'F1' }; } };
    const s = new McpServer({ wsClient: ws, workspaceId: 'w', channelName: 'channel-1', agentName: 'a', token: 't' });
    return { s, uploads };
  };

  it('uploads the file bytes under its own name, to the thread', async () => {
    const { s, uploads } = server();
    const r = await s._dispatch('workspace_write_file', { path: path.join(dir, 'paper.pdf') });
    assert.equal(uploads[0].filename, 'paper.pdf');
    assert.deepEqual([...uploads[0].bytes], [0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
    assert.equal(uploads[0].opts.contentType, 'application/pdf');
    assert.equal(uploads[0].opts.channelName, 'channel-1');
    assert.match(JSON.stringify(r), /\/v1\/files\/F1/);
  });

  it('resolves a relative path against the working folder and refuses what it cannot send', () => {
    assert.equal(readLocalFileForUpload('paper.pdf', { cwd: dir }).full, path.join(dir, 'paper.pdf'));
    assert.throws(() => readLocalFileForUpload('missing.pdf', { cwd: dir }), /No such file/);
    assert.throws(() => readLocalFileForUpload(dir), /Not a file/);
    assert.throws(() => readLocalFileForUpload('paper.pdf', { cwd: dir, maxBytes: 2 }), /too large/);
  });

  it('still writes inline content, and says what is missing', async () => {
    const { s, uploads } = server();
    await s._dispatch('workspace_write_file', { filename: 'a.md', content: '# hi' });
    assert.equal(uploads[0].bytes.toString(), '# hi');
    await assert.rejects(s._dispatch('workspace_write_file', { filename: 'a.md' }), /Pass `content`, or `path`/);
  });
});
