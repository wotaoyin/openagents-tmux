'use strict';

// Fork-only: `agn attach` for the Claude / Codex tmux runtime
// (docs/claude-tmux.md); src/cli.js only routes the command here.

function print(msg) { process.stdout.write(msg + '\n'); }

/**
 * `agn attach` — the live agent terminals (Claude / Codex tmux runtime,
 * docs/claude-tmux.md). Each thread has one tmux session with a pane per
 * agent; agents' main (DM) sessions share `oa-main`.
 *   agn attach                    list threads, their agents and what they're doing
 *   agn attach <thread>           open a thread's session (its whole team)
 *   agn attach <agent> <thread>   open it with that agent's pane selected
 *   agn attach <agent>            open the agent's main session
 */
async function cmdAttach(_connector, _flags, positional) {
  const { spawnSync } = require('child_process');
  const fsMod = require('fs');
  const pathMod = require('path');
  const { whereBinary } = require('./paths');
  const rt = require('./adapters/claude-tmux-runtime');
  const tmuxBin = whereBinary('tmux') || ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find((p) => fsMod.existsSync(p));
  if (!tmuxBin) { print('tmux not found.'); process.exitCode = 1; return; }
  const tmux = (...args) => spawnSync(tmuxBin, ['-u', '-L', rt.TMUX_SOCKET, ...args], { encoding: 'utf-8' });

  // Live panes, by their @oa_key tag.
  const panes = {};
  const lp = tmux('list-panes', '-a', '-F', '#{pane_id}\t#{@oa_key}\t#{session_name}\t#{session_attached}');
  for (const line of (lp.status === 0 ? lp.stdout : '').split('\n')) {
    const [id, key, session, attached] = line.split('\t');
    if (id && key) panes[key] = { id, session, attached: attached !== '0' };
  }
  // What the adapters know about each (agent, thread).
  const states = [];
  const root = pathMod.join(require('os').homedir(), '.openagents', 'tmux');
  try {
    for (const ag of fsMod.readdirSync(root)) {
      for (const th of fsMod.readdirSync(pathMod.join(root, ag))) {
        try {
          const st = JSON.parse(fsMod.readFileSync(pathMod.join(root, ag, th, 'state.json'), 'utf-8'));
          if (st.paneKey && st.group) states.push({ ...st, slug: st.slug || th, live: panes[st.paneKey] || null });
        } catch {}
      }
    }
  } catch {}
  const ago = (ms) => {
    if (!ms) return '';
    const m = Math.round((Date.now() - ms) / 60000);
    return m < 60 ? `${m}m ago` : m < 2880 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
  };

  const [a1, a2] = positional;
  if (!a1) {
    const live = states.filter((s) => s.live);
    if (!live.length) { print('No live agent terminals. A thread message starts one.'); return; }
    const groups = {};
    for (const s of live) (groups[s.group] = groups[s.group] || []).push(s);
    print('Live agent terminals (agn attach <thread> | <agent> <thread> | <agent>):');
    for (const [group, list] of Object.entries(groups)) {
      const head = list[0].main ? 'main sessions' : `"${list[0].title || list[0].channel}"`;
      print(`  ${group}  ${head}${list.some((s) => s.live.attached) ? '  (attached)' : ''}`);
      for (const s of list) {
        const state = s.busy ? `busy${s.queued ? `, ${s.queued} queued` : ''}` : 'idle';
        print(`      ${s.agent || '?'}  [${state}${s.lastActivity ? `, ${ago(s.lastActivity)}` : ''}]  ${s.cwd || ''}`);
      }
    }
    return;
  }

  const matchThread = (s, t) => s.slug === t || s.channel === t || s.group === t || s.slug === rt.channelSlug(t);
  let pick = null;
  if (a2) pick = states.find((s) => s.agent === a1 && matchThread(s, a2));
  else pick = states.find((s) => matchThread(s, a1) && s.live) || states.find((s) => s.agent === a1 && s.main);
  if (!pick) { print(`No such thread or agent: ${positional.join(' ')}. Run \`agn attach\` to list them.`); process.exitCode = 1; return; }
  if (!pick.live) { print(`${pick.agent} has no live terminal for ${pick.main ? 'its main session' : `"${pick.title || pick.channel}"`}. The next message there starts it.`); return; }
  tmux('select-window', '-t', pick.live.id);
  tmux('select-pane', '-t', pick.live.id);
  const env = { ...process.env };
  delete env.TMUX;   // allow attaching from inside another tmux
  const r = spawnSync(tmuxBin, ['-u', '-L', rt.TMUX_SOCKET, 'attach-session', '-t', `=${pick.live.session}`], { stdio: 'inherit', env });
  process.exitCode = r.status || 0;
}

module.exports = { cmdAttach };
