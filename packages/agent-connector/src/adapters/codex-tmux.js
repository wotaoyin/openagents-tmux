'use strict';

/**
 * CodexTmuxAdapter — one long-lived, interactive Codex TUI per thread,
 * running in tmux, instead of a headless `codex exec` per message.
 * Selected for type `codex` by OPENAGENTS_CODEX_RUNTIME=tmux in the agent's
 * env. Design and lifecycle: docs/claude-tmux.md (the runtime is shared with
 * Claude in tmux-runtime-mixin.js).
 *
 * What is Codex's own:
 *  - Launch: `codex` for a new conversation, `codex resume <id>` for a known
 *    one. Hooks, the OpenAgents system prompt (developer_instructions) and the
 *    workspace MCP server are passed as `-c` overrides, so nothing is written
 *    to ~/.codex/config.toml or to the shared thread folder.
 *  - The workspace token reaches the MCP server through a 0700 launcher in
 *    the agent's own spool folder: not in Codex's environment (where every
 *    command it runs would see it), not on a command line.
 *  - Codex starts a session (SessionStart, with its id) only with the first
 *    prompt, so the TUI counts as ready once its input box shows.
 *  - Esc fires an Interrupt hook; tool calls come from PreToolUse hooks.
 *  - Codex does not read AGENTS.md / CLAUDE.md from parent folders, so the
 *    workspace folder's CLAUDE.md is put into its instructions.
 */

const fs = require('fs');
const path = require('path');

const CodexAdapter = require('./codex');
const ClaudeAdapter = require('./claude');
const { withTmuxRuntime } = require('./tmux-runtime-mixin');
const { buildClaudeSystemPrompt } = require('./workspace-prompt');
const rt = require('./claude-tmux-runtime');
const cx = require('./codex-tmux-runtime');

class CodexTmuxAdapter extends withTmuxRuntime(CodexAdapter) {
  constructor(opts) {
    super(opts);
    // Workspace tools come from the OpenAgents MCP server (attachment notes,
    // pinned-knowledge updates and the system prompt are phrased for it).
    this.toolMode = 'mcp';
    // Read by the borrowed todo nudge; Codex runs no persistent processes.
    this._persistentProcs = {};
  }

  get _cliName() { return 'Codex'; }
  get _runtimeEnvVar() { return 'OPENAGENTS_CODEX_RUNTIME'; }
  get _sessionKind() { return 'codex'; }
  /** Enter while a turn runs submits the message into it, after the next tool call. */
  get _steersMidTurn() { return true; }

  async _prepareTurn(channel, content) {
    await this._autoTitleAndSendStatus(channel, content);
  }

  _interpretTranscriptRecord(rec) { return cx.interpretCodexRecord(rec); }

  _paneReady(pane) { return cx.isCodexReady(pane); }

  _slashOutput(pane, cmd) { return cx.codexSlashOutput(pane, cmd); }

  /**
   * A resumed rollout keeps its whole history, but every old record is older
   * than the SessionStart that names the file and is skipped by time; a new
   * one already holds the turn's first records when that hook is read.
   */
  _transcriptStartOffset() { return 0; }

  /**
   * The OpenAgents MCP server, started through a launcher that holds the
   * token. It runs in the thread's folder, so a relative `path` given to
   * workspace_write_file means the same file as in Codex's own commands.
   */
  _writeMcpLauncher(st, channel) {
    const args = [
      'mcp-server',
      '--workspace-id', this.workspaceId,
      '--channel-name', channel,
      '--agent-name', this.agentName,
      '--endpoint', this.endpoint,
    ];
    if (this.disabledModules.has('files')) args.push('--disable-files');
    if (this.disabledModules.has('browser')) args.push('--disable-browser');
    if (this.disabledModules.has('knowledge')) args.push('--disable-knowledge');
    const cli = path.resolve(__dirname, '..', '..', 'bin', 'agent-connector.js');
    const argv = fs.existsSync(cli) ? [this._findNodeBin(), cli, ...args] : ['openagents', ...args];
    const env = { OA_WORKSPACE_TOKEN: this.token };
    const requester = this.requesterEmailFor && this.requesterEmailFor(channel);
    if (requester) env.OPENAGENTS_REQUESTER_EMAIL = requester;
    const file = path.join(st.spool, 'mcp.sh');
    fs.writeFileSync(file, rt.buildLaunchScript({ env, cwd: st.cwd, argv }), { mode: 0o700 });
    fs.chmodSync(file, 0o700);
    return file;
  }

  /** The workspace folder's CLAUDE.md, which Codex would not find on its own. */
  _workspaceInstructions(st) {
    if (st.main) return '';
    const file = path.join(this._workspaceDir(), 'CLAUDE.md');
    try {
      const text = fs.readFileSync(file, 'utf-8').trim();
      return text ? `\n\n## Workspace instructions (from ${file})\n\n${text}` : '';
    } catch {
      return '';
    }
  }

  _buildLaunch(st, { browserEnabled, glossary }) {
    if (!this._useCliMode) {
      return { ok: false, error: 'The Codex tmux runtime needs the codex CLI (direct API mode has no terminal). Install it with `npm install -g @openai/codex`, or remove OPENAGENTS_CODEX_RUNTIME=tmux.' };
    }
    if (!this._codexBin || !fs.existsSync(this._codexBin)) this._codexBin = this._findCodexBinary();
    if (!this._codexBin) return { ok: false, error: 'codex CLI not found. Install with: npm install -g @openai/codex' };

    const channel = st.channel;
    const mode = this._effectiveMode(channel);
    let instructions = buildClaudeSystemPrompt({
      agentName: this.agentName,
      workspaceId: this.workspaceId,
      channelName: channel,
      mode: mode === 'guest' ? 'plan' : mode,
      model: this.modelLabel(),
      browserEnabled,
      toolMode: 'mcp',
      glossary,
    });
    const skills = this._buildInstalledSkillsSection();
    if (skills) instructions += `\n\n${skills}`;
    instructions += this._workspaceInstructions(st);
    instructions = rt.withRole(instructions, rt.readRoleFile(this._agentDir()), this.agentName);
    fs.writeFileSync(path.join(st.spool, 'system-prompt.md'), instructions, { mode: 0o600 });

    const hookCommand = [this._findNodeBin(), path.join(__dirname, 'claude-tmux-hook.js'), st.eventsDir].map(rt.shQuote).join(' ');
    const model = this._effectiveModel() || this._planFallbackModel || null;
    const argv = cx.buildCodexArgv({
      bin: this._codexBin,
      resumeId: this._channelSessions[channel] || null,
      model,
      hookCommand,
      developerInstructions: instructions,
      mcp: { command: 'sh', args: [this._writeMcpLauncher(st, channel)] },
      addDirs: st.main ? [this._ensureWorkspaceDir()] : [],
      customProvider: this._customProvider,
    });
    const env = { ...(this.agentEnv || process.env), OA_TMUX_EVENTS: st.eventsDir };
    if (model) env.CODEX_MODEL = model;
    if (this._directApiKey) env.OPENAI_API_KEY = this._directApiKey;
    if (this._directBaseUrl) env.OPENAI_BASE_URL = this._directBaseUrl;
    delete env.OA_WORKSPACE_TOKEN;
    return { ok: true, argv, env: rt.withUtf8Locale(env) };
  }
}

// Turn plumbing the headless Codex adapter has no counterpart for, taken
// as-is from ClaudeAdapter (they use only BaseAdapter state): bail out of a
// turn stopped while it was being prepared, the recap for a session that
// could not be resumed, pinned-knowledge updates, and the unfinished-todo
// nudge.
for (const name of ['_bailOnStopDuringTurn', '_buildChannelRecap', '_pinnedUpdatePreamble', '_queueTodoNudge', '_buildTodoNudge']) {
  if (!Object.prototype.hasOwnProperty.call(CodexTmuxAdapter.prototype, name)) {
    CodexTmuxAdapter.prototype[name] = ClaudeAdapter.prototype[name];
  }
}

module.exports = CodexTmuxAdapter;
