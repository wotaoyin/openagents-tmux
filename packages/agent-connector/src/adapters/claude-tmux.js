'use strict';

/**
 * ClaudeTmuxAdapter — one long-lived, interactive Claude Code TUI per thread,
 * running in tmux, instead of a headless `claude -p` process.
 * Selected for type `claude` by OPENAGENTS_CLAUDE_RUNTIME=tmux in the agent's
 * env. Design and lifecycle: docs/claude-tmux.md.
 *
 * Reuses ClaudeAdapter for everything that does not depend on how the CLI
 * runs: binary lookup, system prompt, tool mode (skills / MCP) and
 * permission flags, session seeding, guest turns (still headless), control
 * actions. What changes is delivery (paste into the TUI) and output (hook
 * events + the session transcript instead of stdout).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ClaudeAdapter = require('./claude');
const { formatAttachmentsForPrompt } = require('./utils');
const { pinnedFingerprint } = require('./decision-log');
const { whereBinary, whichBinary } = require('../paths');
const rt = require('./claude-tmux-runtime');

const PUMP_INTERVAL_MS = 500;
const READY_TIMEOUT_MS = 60_000;
const SUBMIT_TIMEOUT_MS = 8_000;
const TYPING_GRACE_S = 3;
const TYPING_MAX_WAIT_MS = 30_000;
const REAP_INTERVAL_MS = 5 * 60_000;
const INDEX_DEBOUNCE_MS = 3000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ClaudeTmuxAdapter extends ClaudeAdapter {
  constructor(opts) {
    super(opts);
    const safe = (v) => String(v || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
    // Own session store: these conversations live in the thread folders, not
    // in the agent folder the headless adapter's sessions are filed under.
    this._channelSessions = {};
    this._sessionsFile = path.join(os.homedir(), '.openagents', 'sessions',
      `${this.workspaceId}_${this.agentName}_tmux.json`);
    this._loadSessions();
    // Threads share one folder among all the agents working in them, so
    // nothing agent-specific may be written there. Skills mode puts the
    // agent's token and identity in .claude/skills/ of the working folder,
    // where another agent's Claude could pick it up; MCP mode passes them in
    // through --mcp-config from outside the folder.
    if (this.toolMode !== 'mcp') this._log(`tmux: using MCP tool mode (configured: ${this.toolMode}) so the shared thread folder holds no agent credentials`);
    this.toolMode = 'mcp';
    this._tmuxRoot = path.join(os.homedir(), '.openagents', 'tmux', `${safe(this.workspaceId)}_${safe(this.agentName)}`);
    this._threads = {};        // channel → thread state (see _thread)
    this._tmux = null;
    this._pumpTimer = null;
    this._pumping = false;
    this._adopted = false;
    this._reapTimer = null;
    this._indexTimer = null;
  }

  // ------------------------------------------------------------------
  // Setup
  // ------------------------------------------------------------------

  _findTmuxBinary() {
    return whereBinary('tmux') || whichBinary('tmux', { allowWsl: false })
      || ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find((p) => fs.existsSync(p)) || null;
  }

  preflight() {
    if (process.platform === 'win32') {
      return { ok: false, reason: 'runtime_missing', message: 'The Claude tmux runtime needs macOS or Linux (tmux). Remove OPENAGENTS_CLAUDE_RUNTIME=tmux to use the standard runtime.' };
    }
    const bin = this._findTmuxBinary();
    if (!bin) {
      return { ok: false, reason: 'runtime_missing', message: 'tmux not found. Install it (e.g. `brew install tmux`) or remove OPENAGENTS_CLAUDE_RUNTIME=tmux.' };
    }
    this._tmux = new rt.Tmux(bin);
    return super.preflight();
  }

  async run() {
    if (!this._tmux) {
      const pf = this.preflight();
      if (!pf.ok) throw new Error(pf.message);
    }
    this._adoptThreads();
    await this._closeLegacySessions();
    this._pumpTimer = setInterval(() => { void this._pump(); }, PUMP_INTERVAL_MS);
    this._reapTimer = setInterval(() => { void this._reapIdle(); }, REAP_INTERVAL_MS);
    this._writeThreadIndex();
    try {
      return await super.run();
    } finally {
      clearInterval(this._reapTimer);
      this._reapTimer = null;
      clearInterval(this._pumpTimer);
      this._pumpTimer = null;
    }
  }

  /**
   * Daemon shutdown. The TUIs keep running in tmux on purpose; the next
   * adapter adopts them and posts whatever they did in between.
   */
  stop() {
    if (this._pumpTimer) { clearInterval(this._pumpTimer); this._pumpTimer = null; }
    super.stop();
  }

  // ------------------------------------------------------------------
  // Thread state
  // ------------------------------------------------------------------

  /**
   * The workspace's folder on this machine: <root>/<workspace>, the root
   * being OPENAGENTS_WORKSPACES_ROOT (default ~/OpenAgents/workspaces). It
   * holds a CLAUDE.md every thread session inherits, shared/ for files all
   * threads use, and threads/<thread>/ for each thread.
   */
  _workspaceDir() {
    const env = this.agentEnv || process.env;
    const root = String(env.OPENAGENTS_WORKSPACES_ROOT || '').trim() || path.join(os.homedir(), 'OpenAgents', 'workspaces');
    const ws = String(this.workspaceId || 'workspace').split('-')[0].replace(/[^A-Za-z0-9_-]/g, '_') || 'workspace';
    return path.join(root, ws);
  }

  /** The agent's own folder (~/.openagents/agents/<name>, or its configured path). */
  _agentDir() {
    return this.workingDir || require('../paths').defaultAgentWorkdir(this.agentName);
  }

  /** A DM with the agent is its main session, run in the agent's own folder. */
  _isMain(channel) {
    return String(channel || '').startsWith('dm:');
  }

  /**
   * Where a channel's TUI runs: a thread's folder, shared by every agent on
   * this machine working in the thread (<workspace>/threads/<thread>), or for
   * the main session the agent's own folder.
   */
  _threadCwd(slug, channel) {
    if (this._isMain(channel)) return this._agentDir();
    return path.join(this._workspaceDir(), 'threads', slug);
  }

  /** Create the workspace folder's skeleton once: CLAUDE.md and shared/. */
  _ensureWorkspaceDir() {
    const dir = this._workspaceDir();
    try {
      fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'threads'), { recursive: true });
      const md = path.join(dir, 'CLAUDE.md');
      if (!fs.existsSync(md)) fs.writeFileSync(md, rt.workspaceClaudeMd(this.workspaceId), { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') this._log(`tmux: could not set up the workspace folder ${dir}: ${e.message}`, 'warn');
    }
    // A credential skill above the workspace folder (e.g. an agent once ran
    // in a parent folder in skills mode) reaches every thread session here.
    this._warnedSkills = this._warnedSkills || new Set();
    for (const s of rt.credentialSkillsAbove(dir, os.homedir())) {
      if (this._warnedSkills.has(s)) continue;
      this._warnedSkills.add(s);
      this._log(`tmux: WARNING ${s} holds an agent's workspace credentials in a parent of the workspace folder; every thread session can load it. Remove it.`, 'warn');
    }
    return dir;
  }

  /** The thread's state, created (and its folders made) on first use. */
  _thread(channel) {
    let st = this._threads[channel];
    if (st) return st;
    const slug = rt.channelSlug(channel);
    const spool = path.join(this._tmuxRoot, slug);
    st = {
      channel, slug, spool,
      eventsDir: path.join(spool, 'events'),
      cwd: this._threadCwd(slug, channel),
      main: this._isMain(channel),
      // The thread's tmux session (a pane per agent; main sessions share
      // oa-main) and the tag that finds this agent's pane in it.
      sessionName: rt.threadGroupName(slug, this._isMain(channel)),
      group: rt.threadGroupName(slug, this._isMain(channel)),
      paneKey: rt.paneKey(this.workspaceId, this.agentName, channel),
      paneId: null,
      legacySession: rt.tmuxSessionName(this.agentName, slug),
      // persisted (state.json)
      sessionId: null, transcriptPath: null, transcriptOffset: 0,
      lastDeliveredAt: null, spawnMode: null, spawnModel: null, pinnedHash: null, mcpConfigFile: null,
      // What the next pasted message must re-state: 'full' (who/where + the
      // thread excerpt: a new conversation, or after /clear), 'brief' (after a
      // compaction), or null. And who spoke last, so a sender is named only
      // when it changes.
      introLevel: null, lastSender: null,
      // A one-time note for the next pasted message (e.g. the thread's
      // folder moved), cleared once delivered.
      notice: null,
      // in memory
      ready: false, turnActive: false, pending: null, userStopped: false, expectEnd: false,
      externalPrompt: null, partial: '', responseModel: null, title: null,
      endTimer: null, endedAt: 0, transcriptSince: 0,
      // Last sign of life (hook event, transcript line, delivery), for
      // idle reaping and the thread index; background tasks the last Stop
      // reported (a session with work still running is never reaped).
      lastActivity: 0, backgroundTasks: 0,
    };
    this._threads[channel] = st;
    fs.mkdirSync(st.eventsDir, { recursive: true, mode: 0o700 });
    this._loadThreadState(st);
    if (!st.main) this._ensureWorkspaceDir();
    fs.mkdirSync(st.cwd, { recursive: true });
    return st;
  }

  _loadThreadState(st) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(st.spool, 'state.json'), 'utf-8'));
      for (const k of ['sessionId', 'transcriptPath', 'transcriptOffset', 'lastDeliveredAt', 'spawnMode', 'spawnModel', 'pinnedHash', 'mcpConfigFile', 'introLevel', 'lastSender', 'title', 'lastActivity', 'notice']) {
        if (saved[k] !== undefined) st[k] = saved[k];
      }
      // A conversation stays in the folder it started in: Claude Code
      // resumes only sessions filed under the folder it runs in.
      if (saved.cwd && saved.sessionId) st.cwd = saved.cwd;
    } catch {}
  }

  _saveThreadState(st) {
    const data = {
      channel: st.channel, sessionName: st.sessionName, group: st.group, paneKey: st.paneKey, slug: st.slug, cwd: st.cwd,
      sessionId: st.sessionId, transcriptPath: st.transcriptPath, transcriptOffset: st.transcriptOffset,
      lastDeliveredAt: st.lastDeliveredAt, spawnMode: st.spawnMode, spawnModel: st.spawnModel,
      pinnedHash: st.pinnedHash, mcpConfigFile: st.mcpConfigFile,
      introLevel: st.introLevel, lastSender: st.lastSender, title: st.title,
      lastActivity: st.lastActivity, main: st.main, notice: st.notice,
      // For `agn attach` listings.
      busy: !!(st.pending || st.turnActive),
      queued: (this._channelQueues && this._channelQueues[st.channel] ? this._channelQueues[st.channel].length : 0),
      agent: this.agentName,
    };
    try {
      const tmp = path.join(st.spool, `.state.${process.pid}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
      fs.renameSync(tmp, path.join(st.spool, 'state.json'));
    } catch (e) {
      this._log(`tmux: could not save state for ${st.channel}: ${e.message}`, 'warn');
    }
    this._scheduleThreadIndex();
  }

  _scheduleThreadIndex() {
    if (this._indexTimer) return;
    this._indexTimer = setTimeout(() => { this._indexTimer = null; this._writeThreadIndex(); }, INDEX_DEBOUNCE_MS);
    if (this._indexTimer.unref) this._indexTimer.unref();
  }

  /**
   * THREADS.md in the agent's folder: every thread session of this agent
   * (folder, session, transcript, last activity), for its main session to
   * read when it does workspace-level work.
   */
  _writeThreadIndex() {
    try {
      const file = path.join(this._agentDir(), 'THREADS.md');
      const rows = Object.values(this._threads).filter((st) => st.sessionId || st.lastActivity);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, rt.buildThreadIndex(this.agentName, rows.map((st) => ({
        channel: st.channel, title: st.title, main: st.main, cwd: st.cwd, sessionId: st.sessionId,
        transcriptPath: st.transcriptPath, lastActivity: st.lastActivity, busy: !!(st.pending || st.turnActive),
        terminal: st.group,
        others: st.main ? [] : this._othersInThread(st),
      }))));
      fs.renameSync(tmp, file);
    } catch (e) {
      this._log(`tmux: could not write the thread index: ${e.message}`, 'warn');
    }
  }

  /**
   * The other agents on this machine with a session in the same thread
   * folder. Their transcripts sit in the same Claude project folder, so the
   * index says whose is whose.
   */
  _othersInThread(st) {
    const safe = (v) => String(v || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
    const root = path.dirname(this._tmuxRoot);
    const prefix = `${safe(this.workspaceId)}_`;
    const out = [];
    let dirs = [];
    try { dirs = fs.readdirSync(root); } catch { return out; }
    for (const d of dirs) {
      if (!d.startsWith(prefix) || path.join(root, d) === this._tmuxRoot) continue;
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(root, d, st.slug, 'state.json'), 'utf-8'));
        if (saved.channel !== st.channel || !saved.sessionId) continue;
        if (path.resolve(saved.cwd || '') !== path.resolve(st.cwd)) continue;
        out.push({ agent: saved.agent || d.slice(prefix.length), sessionId: saved.sessionId, transcriptPath: saved.transcriptPath || null });
      } catch {}
    }
    return out;
  }

  /**
   * Close TUIs idle longer than OPENAGENTS_TMUX_IDLE_HOURS (default 1), and
   * the least recently active idle ones beyond OPENAGENTS_TMUX_MAX_LIVE
   * (default 0: no cap). Never one mid-turn, with background tasks running,
   * or with a person attached. The next message resumes it.
   */
  async _reapIdle() {
    if (!this._tmux) return;
    const env = this.agentEnv || process.env;
    const idleHours = Number(env.OPENAGENTS_TMUX_IDLE_HOURS ?? 1);
    const maxLive = Number(env.OPENAGENTS_TMUX_MAX_LIVE || 0);
    const live = [];
    for (const st of Object.values(this._threads)) {
      if (await this._alive(st)) live.push(st);
    }
    const reapable = [];
    for (const st of live) {
      if (st.pending || st.turnActive || st.backgroundTasks > 0) continue;
      if ((await this._clientIdleSeconds(st)) !== null) continue;   // someone attached
      reapable.push(st);
    }
    reapable.sort((a, b) => (a.lastActivity || 0) - (b.lastActivity || 0));
    const now = Date.now();
    const chosen = new Set(reapable.filter((st) => idleHours > 0 && now - (st.lastActivity || 0) > idleHours * 3600_000));
    if (maxLive > 0) {
      for (const st of reapable) {
        if (live.length - chosen.size <= maxLive) break;
        chosen.add(st);
      }
    }
    for (const st of chosen) await this._closeSession(st, 'idle');
  }

  /**
   * The previous layout ran each (agent, thread) in its own tmux session.
   * Close idle ones (/exit) so the next message resumes the conversation in
   * the thread's shared tmux session; a busy one is left to finish and is
   * closed by the reaper later.
   */
  async _closeLegacySessions() {
    for (const st of this._legacyToClose || []) {
      const name = st.legacySession;
      if (name === st.group || !(await this._tmux.hasSession(name))) continue;
      const pane = await this._tmux.capture(`=${name}:`);
      if (/esc to interrupt/i.test(pane)) { this._log(`tmux: legacy session ${name} is busy; leaving it`); continue; }
      this._log(`tmux: closing legacy session ${name}; the next message resumes it in ${st.group}`);
      st.expectEnd = true;
      await this._tmux.sendKeys(`=${name}:`, 'Escape');
      await this._tmux.sendKeys(`=${name}:`, '-l', '/exit');
      await sleep(300);
      await this._tmux.sendKeys(`=${name}:`, 'Enter');
      for (let i = 0; i < 20 && await this._tmux.hasSession(name); i++) await sleep(250);
      if (await this._tmux.hasSession(name)) await this._tmux.killSession(name);
    }
    this._legacyToClose = [];
  }

  /** End a TUI the way a person would (/exit), then make sure tmux is gone. */
  async _closeSession(st, why) {
    this._log(`tmux: closing ${this.agentName} in ${st.group} (${why}); the next message resumes it`);
    st.expectEnd = true;
    await this._keys(st, 'Escape');
    await this._keys(st, '-l', '/exit');
    await sleep(300);
    await this._keys(st, 'Enter');
    for (let i = 0; i < 20 && await this._alive(st); i++) await sleep(250);
    if (await this._alive(st)) await this._kill(st);
    st.ready = false;
  }

  /** Pick up every thread a previous daemon left behind (live or not). */
  _adoptThreads() {
    if (this._adopted) return;
    this._adopted = true;
    let dirs = [];
    try { dirs = fs.readdirSync(this._tmuxRoot, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return; }
    for (const d of dirs) {
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(this._tmuxRoot, d.name, 'state.json'), 'utf-8'));
        if (!saved.channel) continue;
        const st = this._thread(saved.channel);
        // Assume a surviving session is ready; _ensureSession re-checks tmux.
        st.ready = true;
        // Bring older hook settings up to date; Claude Code re-reads them.
        if (fs.existsSync(path.join(st.spool, 'settings.json'))) this._writeHookSettings(st);
        this._legacyToClose = this._legacyToClose || [];
        this._legacyToClose.push(st);
        this._log(`tmux: adopted thread ${saved.channel} (${st.sessionName})`);
      } catch {}
    }
  }

  // ------------------------------------------------------------------
  // Event pump: hook events + transcript → thread messages
  // ------------------------------------------------------------------

  async _pump() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      for (const st of Object.values(this._threads)) {
        try {
          // Events first: a prompt's note (UserPromptSubmit) and a new
          // transcript path (SessionStart) must precede the lines they explain.
          // A Stop drains the transcript itself before posting the reply.
          await this._drainEvents(st);
          await this._drainTranscript(st);
        } catch (e) {
          this._log(`tmux: pump error for ${st.channel}: ${e.message}`, 'warn');
        }
      }
    } finally {
      this._pumping = false;
    }
  }

  async _drainEvents(st) {
    let names;
    try { names = fs.readdirSync(st.eventsDir).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort(); } catch { return; }
    for (const name of names) {
      const file = path.join(st.eventsDir, name);
      let ev = null;
      let at = Date.now();
      try { at = fs.statSync(file).mtimeMs; } catch {}
      try { ev = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch {}
      if (ev && typeof ev === 'object') { ev._at = at; st.lastActivity = Math.max(st.lastActivity || 0, at); }   // when the hook fired
      try { fs.unlinkSync(file); } catch {}
      if (!ev || typeof ev !== 'object') continue;
      this._followSession(st, ev);
      const turnEdge = ev.hook_event_name === 'UserPromptSubmit' || ev.hook_event_name === 'Stop';
      // The transcript is written before the hook fires; read it first so
      // thinking/tool lines land before the reply.
      if (ev.hook_event_name === 'Stop') await this._drainTranscript(st);
      await this._onHookEvent(st, ev);
      if (turnEdge) this._saveThreadState(st);   // busy/idle for listings and THREADS.md
    }
  }

  async _onHookEvent(st, ev) {
    switch (ev.hook_event_name) {
      case 'SessionStart': {
        const justEnded = st.endedAt && Date.now() - st.endedAt < 15_000;
        if (ev.source === 'fork' && (st.ready || justEnded) && st.sessionId && ev.session_id && ev.session_id !== st.sessionId) {
          if (st.endTimer) { clearTimeout(st.endTimer); st.endTimer = null; }
          // /background: Claude Code forks the live conversation into its own
          // background session host and closes this terminal.
          this._log(`tmux: ${st.channel} sent to the background as ${ev.session_id}`);
          if (!(st.pending && st.pending.slash)) {
            await this.sendStatus(st.channel, "Claude's session was sent to the background (/background). It keeps running; the next message here brings it back into this thread's terminal.");
          }
          st.expectEnd = true;   // the old session's SessionEnd follows
        }
        if (ev.session_id && ev.session_id !== st.sessionId) {
          st.sessionId = ev.session_id;
          this._channelSessions[st.channel] = ev.session_id;
          this._saveSessions();
        }
        if (ev.transcript_path && ev.transcript_path !== st.transcriptPath) {
          st.transcriptPath = ev.transcript_path;
          // Everything already in the file (a forked or resumed history) has
          // been seen; post only what happens from here on. The copy may still
          // be being written, so also skip records older than now.
          try { st.transcriptOffset = fs.statSync(ev.transcript_path).size; } catch { st.transcriptOffset = 0; }
          st.partial = '';
          st.transcriptSince = ev._at || Date.now();
        }
        st.ready = true;
        st.turnActive = false;
        if (ev.source === 'clear') {
          // A fresh conversation in the same terminal: the next message
          // re-states the thread and carries its recent excerpt again.
          st.introLevel = 'full';
          st.lastSender = null;
          if (!(st.pending && st.pending.slash)) {
            await this.sendStatus(st.channel, 'Context cleared in the terminal (/clear). The next message re-introduces this thread.');
          }
        } else if (ev.source === 'compact' && !st.introLevel) {
          st.introLevel = 'brief';
        }
        this._saveThreadState(st);
        this._log(`tmux: session ${ev.source || 'start'} for ${st.channel} (${st.sessionId})`);
        break;
      }
      case 'UserPromptSubmit': {
        st.turnActive = true;
        st.lastReplyText = null;
        const prompt = String(ev.prompt || '');
        if (st.pending && !st.pending.submitted && (st.pending.slash || rt.samePrompt(prompt, st.pending.text))) {
          // Ours. A slash command that expands into a prompt (a custom
          // command or skill) submits text we did not type, so any prompt
          // while one is pending counts.
          st.pending.submitted = true;
        } else if (prompt.startsWith('<task-notification>')) {
          st.externalPrompt = null;
          await this.sendStatus(st.channel, 'Background task finished — Claude is continuing in the terminal.');
        } else {
          // Typed by a person attached to the terminal. Quoted above the
          // reply when the turn ends, so the thread shows both.
          st.externalPrompt = prompt;
          st.lastSender = 'terminal';
          await this.sendStatus(st.channel, rt.redactQuoted(`Typed in the terminal: ${rt.oneLine(rt.unwrapPasted(prompt), 300)}`, this._knownSecrets()));
        }
        break;
      }
      case 'Stop': {
        st.turnActive = false;
        st.backgroundTasks = Array.isArray(ev.background_tasks) ? ev.background_tasks.length : 0;
        const reply = String(ev.last_assistant_message || '').trim();
        // Its transcript line can land just after this hook; don't post it
        // again as thinking below the reply.
        st.lastReplyText = reply || null;
        if (st.pending && st.pending.submitted) {
          st.pending.resolve({ reply });
        } else if (reply || st.externalPrompt) {
          // A turn we did not start (typed in the terminal, or a background
          // task reporting back): its answer belongs in the thread too, under
          // the prompt that was typed.
          const quote = st.externalPrompt ? rt.redactQuoted(rt.terminalQuote(st.externalPrompt), this._knownSecrets()) : '';
          st.externalPrompt = null;
          const body = [quote, reply || '(no text reply)'].filter(Boolean).join('\n\n');
          try { await this.sendResponse(st.channel, body, { model: st.responseModel || undefined }); } catch {}
        }
        break;
      }
      case 'SessionEnd': {
        st.ready = false;
        st.turnActive = false;
        st.externalPrompt = null;
        if (ev.reason === 'clear') break;          // /clear: a SessionStart follows
        if (ev.session_id && st.sessionId && ev.session_id !== st.sessionId) {
          // The session this thread has moved on from (forked to the
          // background): nothing ended for the thread.
          st.expectEnd = false;
          break;
        }
        const ours = st.expectEnd || (st.pending && st.pending.slash);
        st.expectEnd = false;
        if (st.pending && !st.pending.slash) st.pending.resolve({ ended: true });
        this._log(`tmux: session ended for ${st.channel} (${ev.reason || 'unknown'})`);
        st.endedAt = Date.now();
        if (!ours) {
          // /background also ends this session, then forks it: wait a moment
          // for that SessionStart before saying the session ended.
          const how = ev.reason === 'prompt_input_exit' ? '/exit' : ev.reason || 'exited';
          if (st.endTimer) clearTimeout(st.endTimer);
          st.endTimer = setTimeout(() => {
            st.endTimer = null;
            this.sendStatus(st.channel, `Claude's terminal session ended (${how}). The next message in this thread resumes it.`).catch(() => {});
          }, 3000);
        }
        break;
      }
      case 'Notification': {
        const text = String(ev.message || '');
        if (ev.notification_type === 'permission_prompt' || /permission/i.test(text)) {
          await this.sendStatus(st.channel,
            `Claude is waiting for input in the terminal: ${rt.oneLine(text, 200)} — attach with \`agn attach ${this.agentName} ${st.slug}\``);
        }
        break;
      }
      default:
        break;
    }
  }

  async _drainTranscript(st) {
    if (!st.transcriptPath) return;
    let fd;
    try {
      const size = fs.statSync(st.transcriptPath).size;
      if (size < st.transcriptOffset) { st.transcriptOffset = 0; st.partial = ''; }   // rewritten
      if (size === st.transcriptOffset) return;
      fd = fs.openSync(st.transcriptPath, 'r');
      const len = Math.min(size - st.transcriptOffset, 4 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.transcriptOffset);
      st.transcriptOffset += len;
      const text = st.partial + buf.toString('utf-8');
      const lines = text.split('\n');
      st.partial = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (st.transcriptSince && rec.timestamp && Date.parse(rec.timestamp) < st.transcriptSince) continue;
        for (const item of rt.interpretTranscriptRecord(rec)) await this._onTranscriptItem(st, item);
      }
      this._saveThreadState(st);
    } catch (e) {
      if (e.code !== 'ENOENT') this._log(`tmux: transcript read failed for ${st.channel}: ${e.message}`, 'warn');
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    }
  }

  async _onTranscriptItem(st, item) {
    switch (item.kind) {
      case 'model': st.responseModel = item.model; break;
      case 'text':
        if (st.lastReplyText && item.text === st.lastReplyText) { st.lastReplyText = null; break; }
        try { await this.sendThinking(st.channel, item.text); } catch {}
        break;
      case 'todos': try { await this.sendTodos(st.channel, item.todos); } catch {} break;
      case 'tool':
        // Tool input is quoted CLI text: skills-mode curl calls carry the token.
        try { await this.sendStatus(st.channel, `${item.name} › ${rt.redactQuoted(item.preview, this._knownSecrets())}`); } catch {}
        break;
      case 'interrupt':
        st.turnActive = false;
        if (st.pending) st.pending.resolve({ interrupted: true });
        break;
      default: break;
    }
  }

  // ------------------------------------------------------------------
  // Session lifecycle
  // ------------------------------------------------------------------

  _writeHookSettings(st) {
    const settings = rt.buildHookSettings(this._findNodeBin(), path.join(__dirname, 'claude-tmux-hook.js'), st.eventsDir);
    const file = path.join(st.spool, 'settings.json');
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /**
   * Follow the conversation when Claude Code continues it under a new
   * session id without a SessionStart we saw (it moved to a background
   * session host): later turns, resume and transcript reads use the new one.
   */
  _followSession(st, ev) {
    if (!ev.session_id || ev.session_id === st.sessionId) return;
    // SessionStart sets the id itself; a SessionEnd may be the old session's.
    if (!['UserPromptSubmit', 'Stop', 'Notification'].includes(ev.hook_event_name)) return;
    this._log(`tmux: ${st.channel} continued as session ${ev.session_id} (was ${st.sessionId})`);
    st.sessionId = ev.session_id;
    this._channelSessions[st.channel] = ev.session_id;
    this._saveSessions();
    if (ev.transcript_path && ev.transcript_path !== st.transcriptPath) {
      st.transcriptPath = ev.transcript_path;
      // The new file starts with a copy of the old history.
      try { st.transcriptOffset = fs.statSync(ev.transcript_path).size; } catch { st.transcriptOffset = 0; }
      st.partial = '';
      st.transcriptSince = ev._at || Date.now();
    }
    this._saveThreadState(st);
  }

  // ------------------------------------------------------------------
  // The agent's pane in the thread's tmux session
  // ------------------------------------------------------------------

  /** Whether the agent's pane for this thread is running (caches its id). */
  async _alive(st) {
    st.paneId = await this._tmux.findPane(st.paneKey);
    return !!st.paneId;
  }

  async _target(st) {
    if (!st.paneId) await this._alive(st);
    return st.paneId;
  }

  async _capture(st) {
    const t = await this._target(st);
    return t ? this._tmux.capture(t) : '';
  }

  async _keys(st, ...keys) {
    const t = await this._target(st);
    return t ? this._tmux.sendKeys(t, ...keys) : { ok: false, stderr: 'no pane' };
  }

  async _paste(st, text) {
    const t = await this._target(st);
    return t ? this._tmux.paste(t, text) : { ok: false, stderr: 'no pane' };
  }

  async _kill(st) {
    const t = await this._target(st);
    st.paneId = null;
    return t ? this._tmux.killPane(t) : { ok: true };
  }

  /** Someone typing in a client attached to the thread's tmux session. */
  _clientIdleSeconds(st) {
    return this._tmux.secondsSinceClientInput(st.group);
  }

  async _open(st, command) {
    const r = await this._tmux.openPane(st.group, st.cwd, command, {
      key: st.paneKey,
      label: st.main ? `${this.agentName} (main)` : this.agentName,
      title: st.main ? 'Main sessions' : (st.title || st.channel),
    });
    st.paneId = r.ok ? r.pane : null;
    return r;
  }

  _attachHint(st) {
    return `agn attach ${this.agentName} ${st.slug}`;
  }

  /** Make sure the thread has a live, ready TUI. Returns { ok, launched, error }. */
  async _ensureSession(st, { browserEnabled, glossary, pinnedHash, freshContentRef }) {
    const alive = await this._alive(st);
    if (alive) {
      const modeStale = st.spawnMode && st.spawnMode !== this._effectiveMode(st.channel);
      const modelStale = (st.spawnModel || null) !== (this.workspaceModel || null) && st.spawnMode !== null;
      if ((modeStale || modelStale) && !st.turnActive) {
        this._log(`tmux: ${modeStale ? 'mode' : 'model'} changed for ${st.channel} — relaunching with resume`);
        st.expectEnd = true;
        await this._kill(st);
        st.ready = false;
      } else {
        st.ready = true;
        return { ok: true, launched: false };
      }
    }

    // The conversation may be running in a Claude Code background session
    // (/background): bring that into the terminal rather than resume a copy.
    const bg = this._channelSessions[st.channel] ? await this._findBackgroundSession(this._channelSessions[st.channel]) : null;
    if (bg) {
      const r = await this._launchAttach(st, bg);
      if (r.ok) return { ok: true, launched: true, resumed: true, attached: true };
      return r;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const resuming = !!this._channelSessions[st.channel];
      const r = await this._launch(st, { browserEnabled, glossary, pinnedHash });
      if (r.ok) {
        if (!resuming) { st.introLevel = 'full'; st.lastSender = null; }
        return { ok: true, launched: true, resumed: resuming };
      }
      if (attempt === 0 && resuming && r.diedEarly) {
        // The conversation could not be resumed: start over with a recap.
        this._log(`tmux: resume failed for ${st.channel}; starting fresh`);
        this._channelSessions[st.channel] = null;
        this._saveSessions();
        st.sessionId = null;
        try {
          await this.sendStatus(st.channel, 'Claude session could not be resumed. Starting a fresh one from the thread recap.');
          const recap = await this._buildChannelRecap(st.channel, freshContentRef.trigger, freshContentRef.msg);
          if (recap) freshContentRef.prefix = recap;
        } catch {}
        continue;
      }
      return r;
    }
    return { ok: false, error: 'Claude did not start.' };
  }

  async _launch(st, { browserEnabled, glossary, pinnedHash }) {
    const channel = st.channel;
    st.ready = false;
    st.turnActive = false;

    // Build exactly what the headless adapter would run, in the thread folder.
    let built;
    const savedWorkdir = this.workingDir;
    try {
      this.workingDir = st.cwd;
      built = this._buildClaudeCmd('', channel, { browserEnabled, glossary });
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      this.workingDir = savedWorkdir;
    }

    const newId = crypto.randomUUID();
    const settingsFile = path.join(st.spool, 'settings.json');
    const systemPromptFile = path.join(st.spool, 'system-prompt.md');
    const launchFile = path.join(st.spool, 'launch.sh');
    const { argv, systemPrompt } = rt.toInteractiveArgv(built.cmd, {
      systemPromptFile, settingsFile, sessionId: newId,
      displayName: (st.main ? `${this.agentName} · main` : `${this.agentName} · ${st.title || channel}`).slice(0, 80),
      // The main session reaches the workspace folder (its threads' folders) too.
      addDirs: st.main ? [this._ensureWorkspaceDir()] : [],
    });
    const role = rt.readRoleFile(this._agentDir());
    const env = rt.withUtf8Locale({ ...ClaudeAdapter._buildChildEnv(this.agentEnv || process.env), OA_TMUX_EVENTS: st.eventsDir });
    try {
      fs.writeFileSync(systemPromptFile, rt.withRole(systemPrompt, role, this.agentName), { mode: 0o600 });
      this._writeHookSettings(st);
      fs.writeFileSync(launchFile, rt.buildLaunchScript({ env, cwd: st.cwd, argv }), { mode: 0o700 });
      fs.chmodSync(launchFile, 0o700);
    } catch (e) {
      return { ok: false, error: `Could not write the launch files: ${e.message}` };
    }
    if (st.mcpConfigFile && st.mcpConfigFile !== built.mcpConfigFile) { try { fs.unlinkSync(st.mcpConfigFile); } catch {} }
    st.mcpConfigFile = built.mcpConfigFile || null;
    st.spawnMode = this._effectiveMode(channel);
    st.spawnModel = this.workspaceModel || null;
    st.pinnedHash = pinnedHash;
    this._saveThreadState(st);

    const started = await this._open(st, `sh ${rt.shQuote(launchFile)}`);
    if (!started.ok) return { ok: false, error: `tmux could not start the session: ${this._redact(started.stderr.trim())}` };
    this._log(`tmux: launched ${this.agentName} in ${st.group} (${st.paneId}) in ${st.cwd}`);

    // Wait for SessionStart; answer the trust screen for our own folder.
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let trusted = false;
    let reportedScreen = false;
    const startedAt = Date.now();
    while (Date.now() < deadline) {
      await this._pump();
      if (st.ready) return { ok: true };
      if (!(await this._alive(st))) {
        return { ok: false, diedEarly: true, error: 'Claude exited during startup.' };
      }
      const pane = await this._capture(st);
      // st.cwd is a thread folder this adapter created, or (main session)
      // the agent's own folder, where its standard runtime already works.
      if (!trusted && rt.isTrustPrompt(pane)) {
        // Enter on the default answer ("No, exit") quits Claude, so move to
        // "Yes" and confirm the cursor is there before pressing Enter.
        await sleep(500);
        for (let i = 0; i < 6 && !trusted; i++) {
          if (rt.trustCursorOnYes(await this._capture(st))) {
            this._log(`tmux: trusting connector-created folder ${st.cwd}`);
            await this._keys(st, 'Enter');
            trusted = true;
          } else {
            await this._keys(st, 'Down');
            await sleep(400);
          }
        }
      } else if (!reportedScreen && Date.now() - startedAt > 15_000) {
        reportedScreen = true;
        await this.sendStatus(channel, `Claude is waiting at a startup screen. Attach to answer it: \`${this._attachHint(st)}\``);
      }
      await sleep(500);
    }
    return { ok: false, error: `Claude did not become ready within ${READY_TIMEOUT_MS / 1000}s. Attach to look: ${this._attachHint(st)}` };
  }

  /** The Claude Code background session holding `sessionId`, or null. */
  async _findBackgroundSession(sessionId) {
    const bin = this._findClaudeBinary();
    if (!bin || !sessionId) return null;
    const out = await new Promise((resolve) => {
      require('child_process').execFile(bin, ['agents', '--json'], {
        timeout: 8000, encoding: 'utf-8', env: rt.withUtf8Locale(ClaudeAdapter._buildChildEnv(this.agentEnv || process.env)),
      }, (err, stdout) => resolve(err ? '' : stdout));
    });
    try {
      const list = JSON.parse(out || '[]');
      return (Array.isArray(list) ? list : []).find((s) => s && s.kind === 'background' && s.sessionId === sessionId && s.id) || null;
    } catch {
      return null;
    }
  }

  /** Open a background session in the thread's tmux session (`claude attach`). */
  async _launchAttach(st, bg) {
    const bin = this._findClaudeBinary();
    const launchFile = path.join(st.spool, 'launch.sh');
    const env = rt.withUtf8Locale({ ...ClaudeAdapter._buildChildEnv(this.agentEnv || process.env), OA_TMUX_EVENTS: st.eventsDir });
    try {
      fs.writeFileSync(launchFile, rt.buildLaunchScript({ env, cwd: st.cwd, argv: [bin, 'attach', bg.id] }), { mode: 0o700 });
    } catch (e) {
      return { ok: false, error: `Could not write the launch files: ${e.message}` };
    }
    // Its flags were fixed when it started; don't relaunch it over a mode or
    // model change.
    st.spawnMode = this._effectiveMode(st.channel);
    st.spawnModel = this.workspaceModel || null;
    st.ready = false;
    const started = await this._open(st, `sh ${rt.shQuote(launchFile)}`);
    if (!started.ok) return { ok: false, error: `tmux could not start the session: ${this._redact(started.stderr.trim())}` };
    this._log(`tmux: attached background session ${bg.id} in ${st.group} (${st.paneId})`);
    // No SessionStart: the session is already running. Ready once the input box shows.
    const until = Date.now() + 20_000;
    while (Date.now() < until) {
      if (!(await this._alive(st))) return { ok: false, error: 'Could not open the background session.' };
      if (/^\s*❯/m.test(await this._capture(st))) { await sleep(500); st.ready = true; this._saveThreadState(st); return { ok: true }; }
      await sleep(500);
    }
    return { ok: false, error: `The background session did not open within 20s. Attach to look: ${this._attachHint(st)}` };
  }

  /** Wait until no turn is running in the TUI and nobody is typing in it. */
  async _waitForIdle(st) {
    let busySince = Date.now();
    let notedBusy = false;
    while (st.turnActive) {
      if (!notedBusy && Date.now() - busySince > 2000) {
        notedBusy = true;
        await this.sendStatus(st.channel, 'Waiting for the turn running in the terminal to finish.');
      }
      if (!(await this._alive(st))) { st.turnActive = false; break; }
      // Safety net for a missed Stop: the TUI shows "esc to interrupt" only while busy.
      const pane = await this._capture(st);
      if (!/esc to interrupt/i.test(pane)) {
        if (Date.now() - busySince > 10_000) { st.turnActive = false; break; }
      } else {
        busySince = Date.now();
      }
      await sleep(1000);
    }
    const until = Date.now() + TYPING_MAX_WAIT_MS;
    while (Date.now() < until) {
      const idle = await this._clientIdleSeconds(st);
      if (idle === null || idle >= TYPING_GRACE_S) break;
      await sleep(1000);
    }
  }

  /** Paste the prompt and press Enter until Claude reports it submitted. */
  async _deliver(st, text) {
    const pasted = await this._paste(st, text);
    if (!pasted.ok) return false;
    await sleep(300);
    for (let i = 0; i < 3; i++) {
      await this._keys(st, 'Enter');
      const until = Date.now() + SUBMIT_TIMEOUT_MS;
      while (Date.now() < until) {
        await this._pump();
        if (st.pending && st.pending.submitted) return true;
        await sleep(250);
      }
    }
    return false;
  }

  // ------------------------------------------------------------------
  // Turns
  // ------------------------------------------------------------------

  /** Live sessions get only what they have not seen; fresh ones the usual excerpt. */
  async _applyThreadHistory(channel, msg) {
    if (!channel || channel.startsWith('dm:') || !msg.messageId || msg._threadHistoryApplied) return;
    const st = this._thread(channel);
    if (!this._channelSessions[channel] || st.introLevel === 'full' || this._effectiveMode(channel) === 'guest') {
      return super._applyThreadHistory(channel, msg);
    }
    if (typeof this.client?.getRecentMessages !== 'function') return;
    try {
      const messages = await this.client.getRecentMessages(this.workspaceId, channel, this.token, 100, {
        before: msg.messageId, timeout: 5000, throwOnError: true,
      });
      const block = rt.buildNewMessagesBlock(messages, channel, msg, {
        sinceMs: st.lastDeliveredAt ? Number(st.lastDeliveredAt) : NaN, selfName: this.agentName,
      });
      msg._threadHistoryApplied = true;
      if (!block) return;
      if (msg.originalContent === undefined) msg.originalContent = msg.content;
      msg.content = block + (msg.content || '');
    } catch (e) {
      this._log(`Recent thread history unavailable for ${channel}: ${e.message}`);
    }
  }

  async _handleMessage(msg) {
    const msgChannel = msg.sessionId || this.channelName;
    // A guest never types into the owner's live session: headless, read-only.
    if (this._effectiveMode(msgChannel) === 'guest') return super._handleMessage(msg);

    let content = (msg.content || '').trim();
    const attText = formatAttachmentsForPrompt(msg.attachments || [], this.toolMode);
    if (attText) content = content ? content + attText : attText.trim();
    if (!content) return;

    this._stoppingChannels.delete(msgChannel);
    const st = this._thread(msgChannel);
    st.userStopped = false;
    const sender = msg.senderDisplayName || msg.senderName || msg.senderType || 'user';
    this._log(`tmux: message from ${sender} in ${msgChannel}: ${content.slice(0, 80)}...`);

    const [glossary, browserEnabled] = await Promise.all([
      this._fetchGlossary(msgChannel),
      this.getBrowserEnabled(),
      this._prepareSession(msgChannel, content),
      this.sendStatus(msgChannel, 'thinking...'),
    ]);
    if (!st.title) {
      try { st.title = (await this.client.getSession(this.workspaceId, msgChannel, this.token)).title || null; } catch {}
    }
    const pinnedHash = glossary.error ? null
      : pinnedFingerprint([{ entryId: glossary.entryId, content: glossary.content }]);
    const glossaryOpt = (glossary.available && glossary.state === 'found' && glossary.content)
      ? { enabled: true, entryId: glossary.entryId, content: glossary.content, scope: glossary.scope || 'channel' }
      : null;

    if (await this._bailOnStopDuringTurn(msgChannel)) return;

    const freshRef = { msg, trigger: String(msg.originalContent ?? msg.content ?? '').trim(), prefix: null };
    const ensured = await this._ensureSession(st, { browserEnabled, glossary: glossaryOpt, pinnedHash, freshContentRef: freshRef });
    if (!ensured.ok) {
      await this.sendError(msgChannel, ensured.error || 'Claude did not start.');
      return;
    }
    if (ensured.launched) {
      await this.sendStatus(msgChannel, ensured.attached
        ? `Brought Claude's background session back into this thread's terminal. Attach: \`${this._attachHint(st)}\``
        : ensured.resumed
        ? `Resumed Claude's session in a live terminal for this thread. Attach: \`${this._attachHint(st)}\``
        : `Claude is running in a live terminal for this thread. Attach: \`${this._attachHint(st)}\``);
    }

    // "/clear", "/compact focus on X", "@claude /context": a command for the
    // TUI itself, typed as it is.
    const slash = rt.slashCommandIn(msg.originalContent ?? msg.content, this.agentName);
    if (slash) return this._runSlashCommand(st, msg, slash);

    let turnContent = freshRef.prefix ? `${freshRef.prefix}\n\n---\n\n${content}` : content;
    if (!ensured.launched && pinnedHash !== null && st.pinnedHash !== pinnedHash) {
      const update = this._pinnedUpdatePreamble(msgChannel, glossaryOpt);
      if (update) turnContent = `${update}\n\n---\n\n${turnContent}`;
      st.pinnedHash = pinnedHash;
    }

    await this._waitForIdle(st);
    if (await this._bailOnStopDuringTurn(msgChannel)) return;

    const id = crypto.randomBytes(4).toString('hex');
    const text = rt.buildPastedPrompt({
      intro: st.introLevel, agentName: this.agentName, title: st.title, channel: msgChannel,
      main: st.main,
      sharedFolder: !st.main && path.resolve(st.cwd) !== path.resolve(this._agentDir()),
      sender: sender !== st.lastSender && !/CURRENT REQUEST from /.test(turnContent) ? sender : null,
      content: turnContent,
      notice: st.notice,
    });
    let resolveTurn;
    const outcome = new Promise((r) => { resolveTurn = r; });
    st.pending = { id, text, submitted: false, resolve: (v) => { if (st.pending && st.pending.id === id) st.pending = null; resolveTurn(v); } };

    const delivered = await this._deliver(st, text);
    if (!delivered) {
      st.pending = null;
      // It was typed in; only the confirmation is missing. Don't resend it
      // as "new" context next time.
      st.lastDeliveredAt = Date.parse(msg.createdAt || '') || Date.now();
      this._saveThreadState(st);
      await this.sendError(msgChannel, `The message was typed into Claude's terminal, but the terminal never confirmed it, so its reply can't be relayed here. Attach to check it: \`${this._attachHint(st)}\``);
      return;
    }
    st.lastDeliveredAt = Date.parse(msg.createdAt || '') || Date.now();
    st.lastActivity = Date.now();
    st.introLevel = null;
    st.notice = null;
    st.lastSender = sender;
    this._saveThreadState(st);

    // Wait for the turn to end, watching for the session going away.
    const watch = setInterval(async () => {
      if (st.pending && !(await this._alive(st))) st.pending.resolve({ ended: true });
    }, 3000);
    let result;
    try { result = await outcome; } finally { clearInterval(watch); }

    if (result.interrupted) {
      if (st.userStopped || this._stoppingChannels.has(msgChannel)) {
        await this._finishUserStop(msgChannel);
      } else {
        try { await this.sendResponse(msgChannel, 'Interrupted in the terminal.', { statusKind: 'error' }); } catch {}
      }
      return;
    }
    if (result.ended) {
      st.ready = false;
      await this.sendError(msgChannel, 'The Claude session ended before replying. Send another message to start it again.');
      return;
    }

    const savedWorkdir = this.workingDir;
    let finalResponse;
    try {
      this.workingDir = st.cwd;   // plan mode reads the plan from the thread folder
      finalResponse = this._composeFinalResponse({ lastResponseText: result.reply ? [result.reply] : [] });
    } finally {
      this.workingDir = savedWorkdir;
    }
    try {
      await this.sendResponse(msgChannel, finalResponse || 'Done (no text reply).', { model: st.responseModel || undefined });
    } catch {}
    await this._queueTodoNudge(msgChannel, msg);
  }

  /**
   * Type a slash command into the TUI as a person would. Most commands
   * (/clear, /context, /compact) fire no prompt hook and no Stop, so the
   * thread gets what the command printed once the TUI settles. One that
   * expands into a prompt (a custom command or skill) runs as a normal turn.
   */
  async _runSlashCommand(st, msg, cmd) {
    const channel = st.channel;
    await this._waitForIdle(st);
    if (await this._bailOnStopDuringTurn(channel)) return;
    const id = crypto.randomBytes(4).toString('hex');
    let resolveTurn;
    const outcome = new Promise((r) => { resolveTurn = r; });
    st.pending = { id, text: cmd, slash: true, submitted: false, resolve: (v) => { if (st.pending && st.pending.id === id) st.pending = null; resolveTurn(v); } };
    this._log(`tmux: running ${cmd.split(/\s/)[0]} for ${this.agentName} in ${st.group}`);
    await this._keys(st, '-l', cmd);
    await sleep(400);
    await this._keys(st, 'Enter');
    st.lastDeliveredAt = Date.parse(msg.createdAt || '') || Date.now();
    this._saveThreadState(st);

    // Became a model turn?
    const until = Date.now() + 2500;
    while (Date.now() < until && !st.pending?.submitted) { await this._pump(); await sleep(250); }
    if (st.pending && st.pending.submitted) {
      const result = await outcome;
      if (result.interrupted) { await this._finishUserStop(channel); return; }
      if (result.ended) { await this.sendError(channel, 'The Claude session ended before replying.'); return; }
      try { await this.sendResponse(channel, result.reply || 'Done (no text reply).', { model: st.responseModel || undefined }); } catch {}
      return;
    }

    // A local command: wait for the TUI to settle, then report its output.
    let quiet = 0;
    const settleBy = Date.now() + 20_000;
    while (Date.now() < settleBy && quiet < 2) {
      await this._pump();
      if (!(await this._alive(st))) break;
      quiet = /esc to interrupt/i.test(await this._capture(st)) ? 0 : quiet + 1;
      await sleep(700);
    }
    await this._pump();
    const alive = await this._alive(st);
    const output = alive ? rt.slashOutput(await this._capture(st), cmd) : '';
    if (st.pending && st.pending.id === id) st.pending = null;
    const name = cmd.split(/\s/)[0];
    const inBackground = !alive && await this._findBackgroundSession(st.sessionId);
    const body = inBackground
      ? `Ran \`${name}\`: Claude's session is now in the background and keeps running. The next message here brings it back into this thread's terminal.`
      : !alive
      ? `Ran \`${name}\` in the terminal; the session ended. The next message resumes it.`
      : output
        ? `Ran \`${name}\` in the terminal:\n\n\`\`\`\n${this._redact(output)}\n\`\`\``
        : `Ran \`${name}\` in the terminal.`;
    try { await this.sendResponse(channel, body); } catch {}
  }

  // ------------------------------------------------------------------
  // Controls
  // ------------------------------------------------------------------

  _channelsWithWork() {
    const live = Object.values(this._threads).filter((st) => st.pending || st.turnActive).map((st) => st.channel);
    return [...new Set([...super._channelsWithWork(), ...live])];
  }

  /** Stop = Esc in the TUI. The session stays; only the turn ends. */
  async _stopChannelWork(channel) {
    const st = this._threads[channel];
    if (!st || !(st.pending || st.turnActive)) return super._stopChannelWork(channel);
    st.userStopped = true;
    this._log(`tmux: interrupting ${this.agentName} in ${st.group}`);
    await this._keys(st, 'Escape');
    const until = Date.now() + 5000;
    while (Date.now() < until && (st.pending || st.turnActive)) {
      await this._pump();
      await sleep(250);
    }
    if (st.pending) st.pending.resolve({ interrupted: true });
    st.turnActive = false;
    return 'stopped';
  }

  async _onControlAction(action, payload) {
    if (action === 'restart') {
      const channel = payload && typeof payload === 'object' ? payload.channel : null;
      const targets = channel ? [this._threads[channel]].filter(Boolean) : Object.values(this._threads);
      for (const st of targets) {
        st.expectEnd = true;
        await this._kill(st);
        st.ready = false; st.turnActive = false; st.sessionId = null; st.transcriptPath = null;
        st.transcriptOffset = 0; st.lastDeliveredAt = null; st.introLevel = 'full'; st.lastSender = null;
        this._saveThreadState(st);
        this._log(`tmux: restart closed ${this.agentName} in ${st.group}`);
      }
    }
    return super._onControlAction(action, payload);
  }
}

module.exports = ClaudeTmuxAdapter;
