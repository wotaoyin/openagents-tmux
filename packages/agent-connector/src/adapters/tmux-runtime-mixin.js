'use strict';

/**
 * The tmux runtime shared by the CLI agents that run as one long-lived,
 * interactive TUI per thread (docs/claude-tmux.md): Claude Code
 * (claude-tmux.js) and Codex (codex-tmux.js).
 *
 * `withTmuxRuntime(Base)` returns a subclass of the CLI's headless adapter
 * that delivers thread messages by pasting them into the TUI and reports
 * back from the CLI's hook events and its session transcript. Everything
 * here is the same for every CLI: thread state and folders, the event pump,
 * the agent's pane in the thread's tmux session, idle reaping, the turn
 * lifecycle, slash commands, Stop and Restart.
 *
 * The CLI subclass supplies the parts that differ:
 *   _cliName, _runtimeEnvVar, _sessionKind   names for messages, logs, the session store
 *   _buildLaunch(st, opts)        argv + env that start (or resume) the TUI
 *   _interpretTranscriptRecord()  transcript line → [{ kind: text|tool|todos|model|interrupt }]
 *   _prepareTurn(channel, text)   title the channel and post "thinking..."
 * and may override:
 *   _paneReady(pane)              the TUI is ready before any hook fires (Codex)
 *   _handleStartupScreen()        answer a known startup screen (Claude's trust prompt)
 *   _findBackgroundSession(), _launchAttach()   Claude Code background sessions
 *   _transcriptStartOffset(file)  where to start reading a new transcript
 *   _finalReply(st, reply)        Claude's plan mode appends the plan file
 *   _slashOutput(pane, cmd)       what a slash command printed
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { formatAttachmentsForPrompt } = require('./utils');
const { pinnedFingerprint } = require('./decision-log');
const { whereBinary, whichBinary } = require('../paths');
const rt = require('./claude-tmux-runtime');
const threadArtifacts = require('./thread-artifacts');

const PUMP_INTERVAL_MS = 500;

// What a thread reply's local links may deliver (response-artifacts.js).
const RESPONSE_ARTIFACT_TYPES = {
  ...threadArtifacts.DOCUMENT_TYPES,
  '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.csv': 'text/csv', '.txt': 'text/plain', '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const RESPONSE_ARTIFACT_MAX_BYTES = 25 * 1024 * 1024;
const READY_TIMEOUT_MS = 60_000;
const SUBMIT_TIMEOUT_MS = 8_000;
const TYPING_GRACE_S = 3;
const TYPING_MAX_WAIT_MS = 30_000;
const REAP_INTERVAL_MS = 5 * 60_000;
const INDEX_DEBOUNCE_MS = 3000;
// A turn is running while the TUI shows this (Claude Code and Codex alike).
const BUSY_RE = /esc to interrupt/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeName = (v) => String(v || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);

function withTmuxRuntime(Base) {
  return class TmuxRuntimeAdapter extends Base {
    constructor(opts) {
      super(opts);
      // Own session store: these conversations live in the thread folders, not
      // in the agent folder the headless adapter's sessions are filed under.
      this._channelSessions = {};
      this._tmuxSessionsFile = path.join(os.homedir(), '.openagents', 'sessions',
        `${this.workspaceId}_${this.agentName}_tmux.json`);
      this._loadSessions();
      this._tmuxRoot = path.join(os.homedir(), '.openagents', 'tmux', `${safeName(this.workspaceId)}_${safeName(this.agentName)}`);
      this._threads = {};        // channel → thread state (see _thread)
      this._tmux = null;
      this._pumpTimer = null;
      this._pumping = false;
      this._adopted = false;
      this._reapTimer = null;
      this._indexTimer = null;
    }

    // ------------------------------------------------------------------
    // What the CLI subclass names
    // ------------------------------------------------------------------

    get _cliName() { return 'The agent'; }
    get _runtimeEnvVar() { return 'OPENAGENTS_<CLI>_RUNTIME'; }
    get _sessionKind() { return 'claude'; }
    /** The TUI takes a message typed while a turn runs into that turn (Codex). */
    get _steersMidTurn() { return false; }

    // ------------------------------------------------------------------
    // Session store (channel → CLI session id)
    // ------------------------------------------------------------------

    // The base adapter's constructor loads its own store before ours exists.
    _loadSessions() {
      if (!this._tmuxSessionsFile) return super._loadSessions();
      try {
        if (!fs.existsSync(this._tmuxSessionsFile)) return;
        const data = JSON.parse(fs.readFileSync(this._tmuxSessionsFile, 'utf-8'));
        if (data && typeof data === 'object') {
          Object.assign(this._channelSessions, data);
          require('../session-origins').rememberWorkspaceSessions(this._sessionKind, Object.values(data).filter(Boolean));
        }
      } catch {
        this._log('tmux: could not load the session store, starting fresh');
      }
    }

    _saveSessions() {
      if (!this._tmuxSessionsFile) return super._saveSessions();
      try {
        require('../session-origins').rememberWorkspaceSessions(this._sessionKind, Object.values(this._channelSessions).filter(Boolean));
        fs.mkdirSync(path.dirname(this._tmuxSessionsFile), { recursive: true });
        fs.writeFileSync(this._tmuxSessionsFile, JSON.stringify(this._channelSessions));
      } catch {}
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
        return { ok: false, reason: 'runtime_missing', message: `The tmux runtime needs macOS or Linux (tmux). Remove ${this._runtimeEnvVar}=tmux to use the standard runtime.` };
      }
      const bin = this._findTmuxBinary();
      if (!bin) {
        return { ok: false, reason: 'runtime_missing', message: `tmux not found. Install it (e.g. \`brew install tmux\`) or remove ${this._runtimeEnvVar}=tmux.` };
      }
      this._tmux = new rt.Tmux(bin);
      return typeof super.preflight === 'function' ? super.preflight() : { ok: true };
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
     * holds a CLAUDE.md every Claude thread session inherits, shared/ for files
     * all threads use, and threads/<thread>/ for each thread.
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

    /**
     * A reply in a thread may deliver files linked from the thread's folder
     * (where the TUI works) or the workspace's shared/ folder, as a Markdown
     * link or a full path in inline code: documents as upstream, plus PDFs,
     * images and office files, up to 25 MB. Nothing is delivered from
     * another thread's folder.
     */
    _responseArtifactOptions(channel) {
      const st = this._threads && this._threads[channel];
      const cwd = (st && st.cwd) || this._threadCwd(rt.channelSlug(channel), channel);
      return {
        roots: [cwd, path.join(this._workspaceDir(), 'shared')],
        types: RESPONSE_ARTIFACT_TYPES,
        maxBytes: RESPONSE_ARTIFACT_MAX_BYTES,
        // Agents cite a saved file as `/full/path` more often than as a link.
        codePaths: true,
      };
    }

    /** Thread replies deliver linked files from the thread's folders (above); DMs as upstream. */
    _publishResponseArtifacts(args) {
      if (!args.channel || this._isMain(args.channel)) return super._publishResponseArtifacts(args);
      return threadArtifacts.publishResponseArtifacts({
        content: args.content, upload: args.upload, onError: args.onError,
        ...this._responseArtifactOptions(args.channel),
      });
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
        // Messages typed into a running turn (mid-turn delivery), until the
        // CLI reports them submitted; and the lock that keeps two from
        // being typed at once.
        steered: [], steerLock: null,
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
        // A conversation stays in the folder it started in: the CLIs resume
        // only sessions filed under (or started in) the folder they run in.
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
        cli: this._sessionKind,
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
        })), { cli: this._sessionKind }));
        fs.renameSync(tmp, file);
      } catch (e) {
        this._log(`tmux: could not write the thread index: ${e.message}`, 'warn');
      }
    }

    /**
     * The other agents on this machine with a session in the same thread
     * folder. Claude Code files their transcripts in the same project folder,
     * so the index says whose is whose.
     */
    _othersInThread(st) {
      const root = path.dirname(this._tmuxRoot);
      const prefix = `${safeName(this.workspaceId)}_`;
      const out = [];
      let dirs = [];
      try { dirs = fs.readdirSync(root); } catch { return out; }
      for (const d of dirs) {
        if (!d.startsWith(prefix) || path.join(root, d) === this._tmuxRoot) continue;
        try {
          const saved = JSON.parse(fs.readFileSync(path.join(root, d, st.slug, 'state.json'), 'utf-8'));
          if (saved.channel !== st.channel || !saved.sessionId) continue;
          if (path.resolve(saved.cwd || '') !== path.resolve(st.cwd)) continue;
          out.push({ agent: saved.agent || d.slice(prefix.length), cli: saved.cli || 'claude', sessionId: saved.sessionId, transcriptPath: saved.transcriptPath || null });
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
        if (BUSY_RE.test(pane)) { this._log(`tmux: legacy session ${name} is busy; leaving it`); continue; }
        this._log(`tmux: closing legacy session ${name}; the next message resumes it in ${st.group}`);
        st.expectEnd = true;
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
      // Esc only to cancel a running turn: at an idle Codex prompt it starts
      // "edit the previous message" instead.
      if (BUSY_RE.test(await this._capture(st))) { await this._keys(st, 'Escape'); await sleep(300); }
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
          this._onAdoptThread(st);
          this._legacyToClose = this._legacyToClose || [];
          this._legacyToClose.push(st);
          this._log(`tmux: adopted thread ${saved.channel} (${st.sessionName})`);
        } catch {}
      }
    }

    /** A thread from a previous daemon was adopted (Claude refreshes its hook settings). */
    _onAdoptThread(_st) {}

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

    /** Start reading a newly named transcript here (default: its end). */
    _transcriptStartOffset(file) {
      try { return fs.statSync(file).size; } catch { return 0; }
    }

    _useTranscript(st, file, at) {
      st.transcriptPath = file;
      // Everything already in the file (a forked or resumed history) has been
      // seen; post only what happens from here on. The copy may still be being
      // written, so also skip records older than the hook.
      st.transcriptOffset = this._transcriptStartOffset(file);
      st.partial = '';
      st.transcriptSince = at || Date.now();
    }

    async _onHookEvent(st, ev) {
      const cli = this._cliName;
      switch (ev.hook_event_name) {
        case 'SessionStart': {
          const justEnded = st.endedAt && Date.now() - st.endedAt < 15_000;
          if (ev.source === 'fork' && (st.ready || justEnded) && st.sessionId && ev.session_id && ev.session_id !== st.sessionId) {
            if (st.endTimer) { clearTimeout(st.endTimer); st.endTimer = null; }
            // /background: Claude Code forks the live conversation into its own
            // background session host and closes this terminal.
            this._log(`tmux: ${st.channel} sent to the background as ${ev.session_id}`);
            if (!(st.pending && st.pending.slash)) {
              await this.sendStatus(st.channel, `${cli}'s session was sent to the background (/background). It keeps running; the next message here brings it back into this thread's terminal.`);
            }
            st.expectEnd = true;   // the old session's SessionEnd follows
          }
          if (ev.session_id && ev.session_id !== st.sessionId) {
            st.sessionId = ev.session_id;
            this._channelSessions[st.channel] = ev.session_id;
            this._saveSessions();
          }
          if (ev.transcript_path && ev.transcript_path !== st.transcriptPath) this._useTranscript(st, ev.transcript_path, ev._at);
          st.ready = true;
          // Codex starts a session with its first prompt, inside that turn.
          if (!(st.pending && st.pending.submitted)) st.turnActive = false;
          if (ev.source === 'clear') {
            // A fresh conversation in the same terminal: the next message
            // re-states the thread and carries its recent excerpt again.
            st.introLevel = 'full';
            st.lastSender = null;
            // Not when it is ours: a /clear we ran was reported already, and a
            // Codex session cleared in the terminal starts only with the next
            // prompt, which may be the one we are delivering.
            if (!st.pending) {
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
          const steeredAt = (st.steered || []).findIndex((s) => rt.samePrompt(prompt, s.text));
          if (steeredAt !== -1) {
            // A message we typed into a running turn. Codex submits it after
            // its next tool call, as part of that turn; if the turn ended
            // first, it starts the next one, whose reply is posted as usual.
            st.steered.splice(steeredAt, 1);
            if (!st.pending) st.externalPrompt = null;
            break;
          }
          if (st.pending && !st.pending.submitted && (st.pending.slash || rt.samePrompt(prompt, st.pending.text))) {
            // Ours. A slash command that expands into a prompt (a custom
            // command or skill) submits text we did not type, so any prompt
            // while one is pending counts.
            st.pending.submitted = true;
          } else if (prompt.startsWith('<task-notification>')) {
            st.externalPrompt = null;
            await this.sendStatus(st.channel, `Background task finished — ${cli} is continuing in the terminal.`);
          } else {
            // Typed by a person attached to the terminal. Quoted above the
            // reply when the turn ends, so the thread shows both.
            st.externalPrompt = prompt;
            st.lastSender = 'terminal';
            await this.sendStatus(st.channel, rt.redactQuoted(`Typed in the terminal: ${rt.oneLine(rt.unwrapPasted(prompt), 300)}`, this._knownSecrets()));
          }
          break;
        }
        case 'PreToolUse': {
          // Codex reports tool calls here; Claude's come from its transcript.
          const name = String(ev.tool_name || 'tool').replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
          const input = ev.tool_input || {};
          if (name === 'workspace_put_todos' && Array.isArray(input.todos)) {
            // The plan itself, shown as the thread's todo list.
            try { await this.sendTodos(st.channel, input.todos.map((t) => ({ content: t.content, status: t.status || 'pending', assignee: t.assignee }))); } catch {}
            break;
          }
          try { await this.sendStatus(st.channel, `${name} › ${rt.redactQuoted(rt.toolPreview(ev.tool_input), this._knownSecrets())}`); } catch {}
          break;
        }
        case 'Interrupt': {
          // Esc in Codex. (Claude Code's shows up in its transcript.)
          st.turnActive = false;
          st.externalPrompt = null;
          if (st.pending) st.pending.resolve({ interrupted: true });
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
          if (ev.reason === 'clear') { st.ready = false; st.turnActive = false; break; }   // /clear: a SessionStart follows
          if (ev.session_id && st.sessionId && ev.session_id !== st.sessionId) {
            // The session this thread has moved on from (forked to the
            // background, or cleared in Codex): nothing ended for the thread.
            st.expectEnd = false;
            break;
          }
          st.ready = false;
          st.turnActive = false;
          st.externalPrompt = null;
          const ours = st.expectEnd || (st.pending && st.pending.slash);
          st.expectEnd = false;
          if (st.pending && !st.pending.slash) st.pending.resolve({ ended: true });
          this._log(`tmux: session ended for ${st.channel} (${ev.reason || 'unknown'})`);
          st.endedAt = Date.now();
          if (!ours) {
            // /background also ends this session, then forks it: wait a moment
            // for that SessionStart before saying the session ended.
            const how = ev.reason === 'prompt_input_exit' ? '/exit'
              : (ev.reason && ev.reason !== 'other') ? ev.reason : 'exited';
            if (st.endTimer) clearTimeout(st.endTimer);
            st.endTimer = setTimeout(() => {
              st.endTimer = null;
              this.sendStatus(st.channel, `${cli}'s terminal session ended (${how}). The next message in this thread resumes it.`).catch(() => {});
            }, 3000);
          }
          break;
        }
        case 'Notification': {
          const text = String(ev.message || '');
          if (ev.notification_type === 'permission_prompt' || /permission/i.test(text)) {
            await this.sendStatus(st.channel,
              `${cli} is waiting for input in the terminal: ${rt.oneLine(text, 200)} — attach with \`${this._attachHint(st)}\``);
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
          for (const item of this._interpretTranscriptRecord(rec)) await this._onTranscriptItem(st, item);
        }
        this._saveThreadState(st);
      } catch (e) {
        if (e.code !== 'ENOENT') this._log(`tmux: transcript read failed for ${st.channel}: ${e.message}`, 'warn');
      } finally {
        if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      }
    }

    _interpretTranscriptRecord(_rec) { return []; }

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

    /**
     * Follow the conversation when the CLI continues it under a new session
     * id without a SessionStart we saw (Claude Code moved it to a background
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
      // The new file starts with a copy of the old history.
      if (ev.transcript_path && ev.transcript_path !== st.transcriptPath) this._useTranscript(st, ev.transcript_path, ev._at);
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
      // A restart in place: relaunch in the pane the TUI just left, so the
      // thread's tmux session (and anyone attached to it) stays.
      const reuse = st.respawnPane;
      st.respawnPane = null;
      if (reuse && await this._tmux.paneExists(reuse)) {
        const rr = await this._tmux.respawnPane(reuse, st.cwd, command);
        if (rr.ok) { st.paneId = reuse; return rr; }
        this._log(`tmux: could not relaunch in pane ${reuse} (${rr.stderr || 'unknown error'}); opening a new one`, 'warn');
        try { await this._tmux.killPane(reuse); } catch {}
      }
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

    _launchFile(st) { return path.join(st.spool, 'launch.sh'); }

    _writeLaunchScript(st, env, argv) {
      const file = this._launchFile(st);
      fs.writeFileSync(file, rt.buildLaunchScript({ env, cwd: st.cwd, argv }), { mode: 0o700 });
      fs.chmodSync(file, 0o700);
      return file;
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
          st.transcriptPath = null;
          try {
            await this.sendStatus(st.channel, `${this._cliName} session could not be resumed. Starting a fresh one from the thread recap.`);
            const recap = await this._buildChannelRecap(st.channel, freshContentRef.trigger, freshContentRef.msg);
            if (recap) freshContentRef.prefix = recap;
          } catch {}
          continue;
        }
        return r;
      }
      return { ok: false, error: `${this._cliName} did not start.` };
    }

    /**
     * What starts the TUI: { ok: true, argv, env } (the subclass writes any
     * files it needs, in st.spool), or { ok: false, error }.
     */
    _buildLaunch(_st, _opts) { return { ok: false, error: 'No CLI launcher.' }; }

    /** The TUI is ready to take a prompt, judged from the pane (no hook yet). */
    _paneReady(_pane) { return false; }

    /**
     * A known startup screen in `pane`: answer it and return true. `seen` is
     * a per-launch scratch object.
     */
    async _handleStartupScreen(_st, _pane, _seen) { return false; }

    async _launch(st, { browserEnabled, glossary, pinnedHash }) {
      const channel = st.channel;
      const cli = this._cliName;
      st.ready = false;
      st.turnActive = false;

      let built;
      try {
        built = await this._buildLaunch(st, { browserEnabled, glossary });
      } catch (e) {
        built = { ok: false, error: e.message };
      }
      if (!built.ok) return built;
      let launchFile;
      try {
        launchFile = this._writeLaunchScript(st, built.env, built.argv);
      } catch (e) {
        return { ok: false, error: `Could not write the launch files: ${e.message}` };
      }
      st.spawnMode = this._effectiveMode(channel);
      st.spawnModel = this.workspaceModel || null;
      st.pinnedHash = pinnedHash;
      this._saveThreadState(st);

      const started = await this._open(st, `sh ${rt.shQuote(launchFile)}`);
      if (!started.ok) return { ok: false, error: `tmux could not start the session: ${this._redact(started.stderr.trim())}` };
      this._log(`tmux: launched ${this.agentName} in ${st.group} (${st.paneId}) in ${st.cwd}`);

      // Ready on SessionStart (Claude) or once the input box shows (Codex,
      // whose SessionStart fires with the first prompt).
      const deadline = Date.now() + READY_TIMEOUT_MS;
      const seen = {};
      let reportedScreen = false;
      const startedAt = Date.now();
      while (Date.now() < deadline) {
        await this._pump();
        if (st.ready) return { ok: true };
        if (!(await this._alive(st))) {
          return { ok: false, diedEarly: true, error: `${cli} exited during startup.` };
        }
        const pane = await this._capture(st);
        if (this._paneReady(pane)) {
          await sleep(300);
          st.ready = true;
          return { ok: true };
        }
        if (await this._handleStartupScreen(st, pane, seen)) {
          // answered
        } else if (!reportedScreen && Date.now() - startedAt > 15_000) {
          reportedScreen = true;
          await this.sendStatus(channel, `${cli} is waiting at a startup screen. Attach to answer it: \`${this._attachHint(st)}\``);
        }
        await sleep(500);
      }
      return { ok: false, error: `${cli} did not become ready within ${READY_TIMEOUT_MS / 1000}s. Attach to look: ${this._attachHint(st)}` };
    }

    /** A background session holding `sessionId` (Claude Code only), or null. */
    async _findBackgroundSession(_sessionId) { return null; }

    async _launchAttach(_st, _bg) { return { ok: false, error: 'No background sessions for this CLI.' }; }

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
        if (!BUSY_RE.test(pane)) {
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

    /** Paste the prompt and press Enter until the CLI reports it submitted. */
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

    /**
     * A message for a channel whose turn is still running normally waits in
     * BaseAdapter's queue. A CLI that takes input mid-turn gets it typed into
     * that turn instead (see _trySteer).
     */
    async _dispatchMessage(msg) {
      let channel = this.channelName || 'general';
      if (msg.sessionId && !msg.sessionId.startsWith('openagents:') && !msg.sessionId.startsWith('agent:')) channel = msg.sessionId;
      if (this._steersMidTurn && this._channelBusy.has(channel)) {
        let steered = false;
        try { steered = await this._trySteer(channel, msg); } catch (e) { this._log(`tmux: mid-turn delivery failed for ${channel}: ${e.message}`, 'warn'); }
        if (steered) return;
      }
      return super._dispatchMessage(msg);
    }

    /**
     * Type a message into the turn running in the thread's TUI, as a person
     * would. Codex submits it after its next tool call, into the same turn,
     * and the turn's one reply answers both. Only a turn we delivered (not
     * one typed in the terminal or a slash command), never a routine fire, a
     * slash command, a guest's message or one sent while a stop is under way.
     * Returns false to leave the message to the usual queue.
     */
    async _trySteer(channel, msg) {
      const env = this.agentEnv || process.env;
      if (String(env.OPENAGENTS_TMUX_STEER || '1') === '0') return false;
      const st = this._threads[channel];
      if (!st || !st.pending || !st.pending.submitted || st.pending.slash || !st.turnActive) return false;
      if (msg.senderName === 'system:routine' || msg._todoNudge || msg.senderType === 'system') return false;
      if (this._stoppingChannels.has(channel) || this._effectiveMode(channel) === 'guest') return false;
      if (rt.slashCommandIn(msg.content, this.agentName)) return false;
      let content = String(msg.content || '').trim();
      const attText = formatAttachmentsForPrompt(msg.attachments || [], this.toolMode);
      if (attText) content = content ? content + attText : attText.trim();
      if (!content) return false;

      const prev = st.steerLock || Promise.resolve();
      let release;
      st.steerLock = new Promise((r) => { release = r; });
      await prev;
      try {
        // Re-check: the turn may have ended while we waited.
        if (!st.pending || !st.pending.submitted || !st.turnActive) return false;
        if (!BUSY_RE.test(await this._capture(st))) return false;
        const sender = msg.senderDisplayName || msg.senderName || msg.senderType || 'user';
        const text = sender !== st.lastSender ? `From ${sender}:\n${content}` : content;
        st.steered.push({ text, at: Date.now() });
        if (!(await this._paste(st, text)).ok) { st.steered.pop(); return false; }
        await sleep(300);
        await this._keys(st, 'Enter');
        st.lastDeliveredAt = Date.parse(msg.createdAt || '') || Date.now();
        st.lastActivity = Date.now();
        st.lastSender = sender;
        this._saveThreadState(st);
        this._log(`tmux: typed a message from ${sender} into the running turn in ${st.group}`);
        try { await this.sendStatus(channel, `Added to the running turn: ${this._cliName} reads it after its current step and answers both in one reply.`); } catch {}
        return true;
      } finally {
        release();
      }
    }

    /** Title the channel on first use and post "thinking...". */
    async _prepareTurn(channel, _content) {
      await this.sendStatus(channel, 'thinking...');
    }

    /** The reply posted for a finished turn. */
    _finalReply(_st, reply) { return reply; }

    _slashOutput(pane, cmd) { return rt.slashOutput(pane, cmd); }

    async _handleMessage(msg) {
      const msgChannel = msg.sessionId || this.channelName;
      const cli = this._cliName;
      // A guest never types into the owner's live session: headless, read-only.
      if (this._effectiveMode(msgChannel) === 'guest') return super._handleMessage(msg);

      let content = (msg.content || '').trim();
      const attText = formatAttachmentsForPrompt(msg.attachments || [], this.toolMode);
      if (attText) content = content ? content + attText : attText.trim();
      if (!content) return;

      this._stoppingChannels.delete(msgChannel);
      const st = this._thread(msgChannel);
      // A terminal restart in progress finishes first (it relaunches the TUI).
      for (let i = 0; i < 240 && st.restarting; i++) await sleep(250);
      st.userStopped = false;
      const sender = msg.senderDisplayName || msg.senderName || msg.senderType || 'user';
      this._log(`tmux: message from ${sender} in ${msgChannel}: ${content.slice(0, 80)}...`);

      const [glossary, browserEnabled] = await Promise.all([
        this._fetchGlossary(msgChannel),
        this.getBrowserEnabled(),
        this._prepareTurn(msgChannel, content),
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
        await this.sendError(msgChannel, ensured.error || `${cli} did not start.`);
        return;
      }
      if (ensured.launched) {
        await this.sendStatus(msgChannel, ensured.attached
          ? `Brought ${cli}'s background session back into this thread's terminal. Attach: \`${this._attachHint(st)}\``
          : ensured.resumed
          ? `Resumed ${cli}'s session in a live terminal for this thread. Attach: \`${this._attachHint(st)}\``
          : `${cli} is running in a live terminal for this thread. Attach: \`${this._attachHint(st)}\``);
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
        await this.sendError(msgChannel, `The message was typed into ${cli}'s terminal, but the terminal never confirmed it, so its reply can't be relayed here. Attach to check it: \`${this._attachHint(st)}\``);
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
        await this.sendError(msgChannel, `The ${cli} session ended before replying. Send another message to start it again.`);
        return;
      }

      const finalResponse = this._finalReply(st, result.reply);
      try {
        await this.sendResponse(msgChannel, finalResponse || 'Done (no text reply).', { model: st.responseModel || undefined });
      } catch {}
      await this._queueTodoNudge(msgChannel, msg);
    }

    /**
     * Type a slash command into the TUI as a person would. Most commands
     * (/clear, /context, /status) fire no prompt hook and no Stop, so the
     * thread gets what the command printed once the TUI settles. One that
     * expands into a prompt (a custom command or skill) runs as a normal turn.
     */
    async _runSlashCommand(st, msg, cmd) {
      const channel = st.channel;
      const cli = this._cliName;
      await this._waitForIdle(st);
      if (await this._bailOnStopDuringTurn(channel)) return;
      const id = crypto.randomBytes(4).toString('hex');
      let resolveTurn;
      const outcome = new Promise((r) => { resolveTurn = r; });
      st.pending = { id, text: cmd, slash: true, submitted: false, resolve: (v) => { if (st.pending && st.pending.id === id) st.pending = null; resolveTurn(v); } };
      const name = cmd.split(/\s/)[0];
      this._log(`tmux: running ${name} for ${this.agentName} in ${st.group}`);
      await this._keys(st, '-l', cmd);
      await sleep(400);
      await this._keys(st, 'Enter');
      st.lastDeliveredAt = Date.parse(msg.createdAt || '') || Date.now();
      // A new conversation in the same terminal. Claude Code also says so
      // with SessionStart; Codex only once its next prompt starts.
      if (/^\/(clear|new)$/.test(name)) { st.introLevel = 'full'; st.lastSender = null; }
      this._saveThreadState(st);

      // Became a model turn?
      const until = Date.now() + 2500;
      while (Date.now() < until && !st.pending?.submitted) { await this._pump(); await sleep(250); }
      if (st.pending && st.pending.submitted) {
        const result = await outcome;
        if (result.interrupted) { await this._finishUserStop(channel); return; }
        if (result.ended) { await this.sendError(channel, `The ${cli} session ended before replying.`); return; }
        try { await this.sendResponse(channel, result.reply || 'Done (no text reply).', { model: st.responseModel || undefined }); } catch {}
        return;
      }

      // A local command: wait for the TUI to settle, then report its output.
      let quiet = 0;
      const settleBy = Date.now() + 20_000;
      while (Date.now() < settleBy && quiet < 2) {
        await this._pump();
        if (!(await this._alive(st))) break;
        quiet = BUSY_RE.test(await this._capture(st)) ? 0 : quiet + 1;
        await sleep(700);
      }
      await this._pump();
      const alive = await this._alive(st);
      let output = '';
      if (alive) {
        const pane = await this._capture(st);
        const panel = rt.slashPanel(pane);
        if (panel !== null) {
          // A panel (Claude's /status, Codex's /model picker) stays open over
          // the input box and would swallow the next pasted message: report
          // what it shows, then close it.
          output = panel;
          await this._keys(st, 'Escape');
          await sleep(400);
        } else {
          output = this._slashOutput(pane, cmd);
        }
      }
      if (st.pending && st.pending.id === id) st.pending = null;
      const inBackground = !alive && await this._findBackgroundSession(st.sessionId);
      const body = inBackground
        ? `Ran \`${name}\`: ${cli}'s session is now in the background and keeps running. The next message here brings it back into this thread's terminal.`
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

    /**
     * Restart one thread's terminal, keeping its conversation: close the TUI
     * if it is still open, then resume the session it began for this thread.
     * A thread whose TUI was never started is left alone, and a running turn
     * is not cut off.
     */
    async _restartTerminal(channel) {
      if (!channel || this._isMain(channel)) return;
      const st = this._thread(channel);
      const cli = this._cliName;
      if (!this._channelSessions[channel] && !st.sessionId) {
        this._log(`tmux: restart_terminal: no ${cli} session yet for ${channel}`);
        try { await this.sendStatus(channel, `No ${cli} terminal has been started for this thread yet; the next message starts one.`); } catch {}
        return;
      }
      if (st.pending || st.turnActive || st.restarting) {
        try { await this.sendStatus(channel, `${cli} is working in this thread; its terminal was not restarted. Stop it first, or try again when it is done.`); } catch {}
        return;
      }
      st.restarting = true;
      try {
        if (await this._alive(st)) await this._exitInPlace(st);
        const [glossary, browserEnabled] = await Promise.all([
          this._fetchGlossary(channel),
          this.getBrowserEnabled(),
        ]);
        const pinnedHash = glossary.error ? null
          : pinnedFingerprint([{ entryId: glossary.entryId, content: glossary.content }]);
        const glossaryOpt = (glossary.available && glossary.state === 'found' && glossary.content)
          ? { enabled: true, entryId: glossary.entryId, content: glossary.content, scope: glossary.scope || 'channel' }
          : null;
        if (!st.title) {
          try { st.title = (await this.client.getSession(this.workspaceId, channel, this.token)).title || null; } catch {}
        }
        const ensured = await this._ensureSession(st, {
          browserEnabled, glossary: glossaryOpt, pinnedHash,
          freshContentRef: { msg: null, trigger: '', prefix: null },
        });
        if (!ensured.ok) {
          await this.sendError(channel, ensured.error || `${cli} did not start.`);
          return;
        }
        if (pinnedHash !== null) st.pinnedHash = pinnedHash;
        this._saveThreadState(st);
        this._log(`tmux: restart_terminal: ${ensured.resumed ? 'resumed' : 'started'} ${cli} for ${channel}`);
        await this.sendStatus(channel, ensured.resumed
          ? `Restarted ${cli}'s terminal for this thread; it resumed its conversation. Attach: \`${this._attachHint(st)}\``
          : `${cli}'s session could not be resumed, so a fresh terminal was started for this thread. Attach: \`${this._attachHint(st)}\``);
      } catch (e) {
        this._log(`tmux: restart_terminal failed for ${channel}: ${e.message}`, 'warn');
        try { await this.sendError(channel, `Could not restart ${cli}'s terminal: ${this._redact ? this._redact(e.message) : e.message}`); } catch {}
      } finally {
        st.restarting = false;
        // A pane kept for the relaunch that was not used.
        if (st.respawnPane) {
          const pane = st.respawnPane;
          st.respawnPane = null;
          try { if (await this._tmux.paneExists(pane)) await this._tmux.killPane(pane); } catch {}
        }
      }
    }

    /**
     * Exit the TUI (/exit, as if typed) but keep its pane, which the
     * relaunch then reuses: the thread's tmux session never empties, so a
     * terminal attached to it stays and watches the restart.
     */
    async _exitInPlace(st) {
      const pane = st.paneId || await this._target(st);
      if (!pane) return;
      this._log(`tmux: restarting ${this.agentName} in ${st.group} (${pane}) in place`);
      st.expectEnd = true;
      await this._tmux.setRemainOnExit(pane, true);
      await this._keys(st, '-l', '/exit');
      await sleep(300);
      await this._keys(st, 'Enter');
      for (let i = 0; i < 40 && !(await this._tmux.paneDead(pane)); i++) await sleep(250);
      if (!(await this._tmux.paneDead(pane))) this._log(`tmux: ${this.agentName} did not exit within 10s; the relaunch replaces it`, 'warn');
      else await sleep(PUMP_INTERVAL_MS + 200);   // let the pump take the exit's SessionEnd first
      st.ready = false;
      st.paneId = null;
      st.respawnPane = pane;
    }

    async _onControlAction(action, payload) {
      if (action === 'restart_terminal') {
        const channel = payload && typeof payload === 'object' ? payload.channel : null;
        return this._restartTerminal(channel);
      }
      if (action === 'restart') {
        const channel = payload && typeof payload === 'object' ? payload.channel : null;
        const targets = channel ? [this._threads[channel]].filter(Boolean) : Object.values(this._threads);
        for (const st of targets) {
          st.expectEnd = true;
          await this._kill(st);
          st.ready = false; st.turnActive = false; st.sessionId = null; st.transcriptPath = null;
          st.transcriptOffset = 0; st.lastDeliveredAt = null; st.introLevel = 'full'; st.lastSender = null;
          this._channelSessions[st.channel] = null;
          this._saveSessions();
          this._saveThreadState(st);
          this._log(`tmux: restart closed ${this.agentName} in ${st.group}`);
        }
      }
      return super._onControlAction(action, payload);
    }
  };
}

module.exports = { withTmuxRuntime, BUSY_RE };
