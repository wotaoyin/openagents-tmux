#!/usr/bin/env node
'use strict';

/**
 * Claude Code hook for the tmux runtime (see docs/claude-tmux.md).
 *
 * Claude runs this for every hook event configured in the thread's
 * settings.json, with the event JSON on stdin. It drops that JSON as one file
 * in $OA_TMUX_EVENTS for the adapter to pick up, and always exits 0 with no
 * output: it must never block, slow down or change what Claude does.
 *
 * File names sort in event order: the monotonic clock is system-wide, and
 * Claude runs one session's hooks one after another.
 */

const fs = require('fs');
const path = require('path');

const dir = process.env.OA_TMUX_EVENTS;
if (!dir) process.exit(0);

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('error', () => process.exit(0));
process.stdin.on('end', () => {
  try {
    const name = `${String(process.hrtime.bigint()).padStart(20, '0')}-${process.pid}.json`;
    const tmp = path.join(dir, `.${name}.tmp`);
    fs.writeFileSync(tmp, Buffer.concat(chunks), { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, name));
  } catch {}
  process.exit(0);
});
// Never hang Claude on a stdin that does not close.
setTimeout(() => process.exit(0), 5000).unref();
