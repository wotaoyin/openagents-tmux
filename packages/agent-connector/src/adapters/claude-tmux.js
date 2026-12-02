'use strict';

/**
 * ClaudeTmuxAdapter — one long-lived, interactive Claude Code TUI per thread,
 * running in tmux, instead of a headless `claude -p` process.
 * Selected for type `claude` by OPENAGENTS_CLAUDE_RUNTIME=tmux in the agent's
 * env. Design and lifecycle: docs/claude-tmux.md.
 *
 * The runtime itself (threads, panes, pump, turns, reaping) is shared with
 * Codex in tmux-runtime-mixin.js. This file holds what is Claude's own: the
 * launch command (built by ClaudeAdapter as for a headless run, then turned
 * interactive), hook settings, the transcript format, the trust screen,
 * background sessions, and plan mode's reply.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ClaudeAdapter = require('./claude');
const { withTmuxRuntime } = require('./tmux-runtime-mixin');
const rt = require('./claude-tmux-runtime');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ClaudeTmuxAdapter extends withTmuxRuntime(ClaudeAdapter) {
  constructor(opts) {
    super(opts);
    // Threads share one folder among all the agents working in them, so
    // nothing agent-specific may be written there. Skills mode puts the
    // agent's token and identity in .claude/skills/ of the working folder,
    // where another agent's Claude could pick it up; MCP mode passes them in
    // through --mcp-config from outside the folder.
    if (this.toolMode !== 'mcp') this._log(`tmux: using MCP tool mode (configured: ${this.toolMode}) so the shared thread folder holds no agent credentials`);
    this.toolMode = 'mcp';
  }

  get _cliName() { return 'Claude'; }
  get _runtimeEnvVar() { return 'OPENAGENTS_CLAUDE_RUNTIME'; }
  get _sessionKind() { return 'claude'; }

  async _prepareTurn(channel, content) {
    await Promise.all([this._prepareSession(channel, content), this.sendStatus(channel, 'thinking...')]);
  }

  _interpretTranscriptRecord(rec) { return rt.interpretTranscriptRecord(rec); }

  /** Bring older hook settings up to date; Claude Code re-reads them. */
  _onAdoptThread(st) {
    if (fs.existsSync(path.join(st.spool, 'settings.json'))) this._writeHookSettings(st);
  }

  _writeHookSettings(st) {
    const settings = rt.buildHookSettings(this._findNodeBin(), path.join(__dirname, 'claude-tmux-hook.js'), st.eventsDir);
    const file = path.join(st.spool, 'settings.json');
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  _buildLaunch(st, { browserEnabled, glossary }) {
    const channel = st.channel;
    // Build exactly what the headless adapter would run, in the thread folder.
    let built;
    const savedWorkdir = this.workingDir;
    try {
      this.workingDir = st.cwd;
      built = this._buildClaudeCmd('', channel, { browserEnabled, glossary });
    } finally {
      this.workingDir = savedWorkdir;
    }

    const settingsFile = path.join(st.spool, 'settings.json');
    const systemPromptFile = path.join(st.spool, 'system-prompt.md');
    const { argv, systemPrompt, unknownFlags } = rt.toInteractiveArgv(built.cmd, {
      systemPromptFile, settingsFile, sessionId: crypto.randomUUID(),
      displayName: (st.main ? `${this.agentName} · main` : `${this.agentName} · ${st.title || channel}`).slice(0, 80),
      // The main session reaches the workspace folder (its threads' folders) too.
      addDirs: st.main ? [this._ensureWorkspaceDir()] : [],
    });
    if (unknownFlags.length && !this._warnedFlags) {
      this._warnedFlags = true;
      this._log(`tmux: upstream's Claude command has flags the TUI runtime does not know (${unknownFlags.join(' ')}); passing them through. Classify them in claude-tmux-runtime.js.`, 'warn');
    }
    const role = rt.readRoleFile(this._agentDir());
    const env = rt.withUtf8Locale({ ...ClaudeAdapter._buildChildEnv(this.agentEnv || process.env), OA_TMUX_EVENTS: st.eventsDir });
    fs.writeFileSync(systemPromptFile, rt.withRole(systemPrompt, role, this.agentName), { mode: 0o600 });
    this._writeHookSettings(st);
    if (st.mcpConfigFile && st.mcpConfigFile !== built.mcpConfigFile) { try { fs.unlinkSync(st.mcpConfigFile); } catch {} }
    st.mcpConfigFile = built.mcpConfigFile || null;
    return { ok: true, argv, env };
  }

  /**
   * Claude asks whether to trust a new folder. st.cwd is a thread folder this
   * adapter created, or (main session) the agent's own folder, where its
   * standard runtime already works. Enter on the default answer ("No, exit")
   * quits Claude, so move to "Yes" and confirm the cursor is there first.
   */
  async _handleStartupScreen(st, pane, seen) {
    if (seen.trusted || !rt.isTrustPrompt(pane)) return false;
    await sleep(500);
    for (let i = 0; i < 6 && !seen.trusted; i++) {
      if (rt.trustCursorOnYes(await this._capture(st))) {
        this._log(`tmux: trusting connector-created folder ${st.cwd}`);
        await this._keys(st, 'Enter');
        seen.trusted = true;
      } else {
        await this._keys(st, 'Down');
        await sleep(400);
      }
    }
    return true;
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
    const env = rt.withUtf8Locale({ ...ClaudeAdapter._buildChildEnv(this.agentEnv || process.env), OA_TMUX_EVENTS: st.eventsDir });
    let launchFile;
    try {
      launchFile = this._writeLaunchScript(st, env, [bin, 'attach', bg.id]);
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

  /** Plan mode reads the plan from the thread folder and appends it. */
  _finalReply(st, reply) {
    const savedWorkdir = this.workingDir;
    try {
      this.workingDir = st.cwd;
      return this._composeFinalResponse({ lastResponseText: reply ? [reply] : [] });
    } finally {
      this.workingDir = savedWorkdir;
    }
  }
}

module.exports = ClaudeTmuxAdapter;
