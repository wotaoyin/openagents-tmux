#!/usr/bin/env node
'use strict';

/**
 * Fork-only: report upstream code the tmux runtime replaces, converts or
 * copies that changed since it was last reviewed (docs/claude-tmux.md,
 * "Updating from upstream").
 *
 *   node scripts/tmux-upstream-check.js           list changed / missing methods (exit 1 if any)
 *   node scripts/tmux-upstream-check.js --accept  record the current code as reviewed
 *
 * A changed method is not an error by itself: read its diff (the command is
 * printed) and decide whether the tmux runtime needs the same change. Then
 * --accept. A missing method means upstream renamed or removed it; the
 * runtime's contract (src/adapters/tmux-upstream.js) usually fails too.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PKG = path.resolve(__dirname, '..');
const BASELINE = path.join(__dirname, 'tmux-upstream-watch.json');

// file (under src/) -> [name, why it is watched]
const WATCH = {
  'adapters/base.js': [
    ['_dispatchMessage', 'wrapped: mid-turn messages are typed into a running Codex turn'],
    ['_handleMessage', 'replaced by the tmux turn'],
    ['_onControlAction', 'extended: restart / restart_terminal / stop'],
    ['_applyThreadHistory', 'replaced: a live session gets only new thread messages'],
    ['_channelsWithWork', 'replaced'],
    ['_stopChannelWork', 'replaced: Esc in the TUI'],
    ['sendResponse', 'every tmux reply goes through it'],
    ['_replyOutbox', 'reply delivery, incl. linked files'],
    ['_publishResponseArtifacts', 'fork hook: thread-folder files'],
  ],
  'adapters/claude.js': [
    ['_handleMessage', 'bypassed by the tmux turn: features added here do not reach tmux turns'],
    ['_buildClaudeCmd', 'converted to the interactive command (claude-tmux-runtime.js toInteractiveArgv)'],
    ['_composeFinalResponse', 'called for the final reply'],
    ['_prepareSession', 'called before each turn'],
    ['_onControlAction', 'restart semantics the tmux runtime mirrors'],
    ['_stopChannelWork', 'replaced: Esc in the TUI'],
    ['_loadSessions', 'replaced by the tmux session store'],
    ['_saveSessions', 'replaced by the tmux session store'],
    ['_bailOnStopDuringTurn', 'copied for Codex (codex-tmux.js)'],
    ['_buildChannelRecap', 'copied for Codex (codex-tmux.js)'],
    ['_pinnedUpdatePreamble', 'copied for Codex (codex-tmux.js)'],
    ['_queueTodoNudge', 'copied for Codex (codex-tmux.js)'],
    ['_buildTodoNudge', 'copied for Codex (codex-tmux.js)'],
  ],
  'adapters/codex.js': [
    ['_handleMessage', 'bypassed by the tmux turn'],
    ['_handleViaSubprocess', 'the headless turn the tmux turn replaces (flags, env, prompt)'],
    ['_loadSessions', 'replaced by the tmux session store'],
    ['_saveSessions', 'replaced by the tmux session store'],
    ['_buildInstalledSkillsSection', 'called for the Codex instructions'],
  ],
  'adapters/response-artifacts.js': [
    ['publishResponseArtifacts', 'copied and extended in thread-artifacts.js'],
    ['localDocumentLinks', 'copied and extended in thread-artifacts.js'],
  ],
};

/** The source of method / function `name` in `text`, or null. */
function extract(text, name) {
  const lines = text.split('\n');
  const method = new RegExp(`^  (?:static )?(?:async )?${name}\\(`);
  const fn = new RegExp(`^(?:async )?function ${name}\\(`);
  for (let i = 0; i < lines.length; i++) {
    const top = fn.test(lines[i]);
    if (!top && !method.test(lines[i])) continue;
    const end = top ? /^}/ : /^  }/;
    let j = i;
    while (j < lines.length && !end.test(lines[j])) j++;
    return { start: i + 1, end: j + 1, text: lines.slice(i, j + 1).map((l) => l.trimEnd()).join('\n') };
  }
  return null;
}

const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

function current() {
  const out = {};
  for (const [file, names] of Object.entries(WATCH)) {
    const text = fs.readFileSync(path.join(PKG, 'src', file), 'utf-8');
    for (const [name, why] of names) {
      const got = extract(text, name);
      out[`${file}#${name}`] = { file, name, why, found: !!got, hash: got ? hash(got.text) : null, start: got && got.start, end: got && got.end };
    }
  }
  return out;
}

function headCommit() {
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: PKG, encoding: 'utf-8' }).trim(); } catch { return null; }
}

function main() {
  const now = current();
  if (process.argv.includes('--accept')) {
    const methods = {};
    for (const [k, v] of Object.entries(now)) methods[k] = v.hash;
    fs.writeFileSync(BASELINE, JSON.stringify({ reviewedAt: headCommit(), methods }, null, 2) + '\n');
    console.log(`Recorded ${Object.keys(methods).length} upstream methods as reviewed (at ${headCommit() || 'this tree'}).`);
    return;
  }
  let base = { methods: {} };
  try { base = JSON.parse(fs.readFileSync(BASELINE, 'utf-8')); } catch { console.log('No baseline yet: run with --accept after reviewing.'); }
  const missing = Object.values(now).filter((v) => !v.found);
  const changed = Object.entries(now).filter(([k, v]) => v.found && base.methods[k] && base.methods[k] !== v.hash).map(([, v]) => v);
  const added = Object.entries(now).filter(([k, v]) => v.found && !base.methods[k]).map(([, v]) => v);
  for (const v of missing) console.log(`MISSING  ${v.file} ${v.name}()  — ${v.why}`);
  for (const v of changed) {
    console.log(`CHANGED  ${v.file} ${v.name}()  — ${v.why}`);
    if (base.reviewedAt) console.log(`         git log -p -L ${v.start},${v.end}:packages/agent-connector/src/${v.file} ${base.reviewedAt}..HEAD`);
  }
  for (const v of added) console.log(`NEW      ${v.file} ${v.name}()  — not yet reviewed`);
  const total = Object.keys(now).length;
  if (!missing.length && !changed.length && !added.length) {
    console.log(`All ${total} watched upstream methods are as reviewed${base.reviewedAt ? ` at ${base.reviewedAt}` : ''}.`);
    return;
  }
  console.log(`\n${missing.length} missing, ${changed.length} changed, ${added.length} not reviewed (of ${total}). Review, update the tmux runtime if needed, then: node scripts/tmux-upstream-check.js --accept`);
  process.exitCode = 1;
}

if (require.main === module) main();
module.exports = { WATCH, extract, current };
