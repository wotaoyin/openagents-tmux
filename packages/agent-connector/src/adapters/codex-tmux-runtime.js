'use strict';

/**
 * Pure helpers for CodexTmuxAdapter (codex-tmux.js): the interactive `codex`
 * command line, hook and MCP configuration passed as `-c` overrides, the
 * rollout (transcript) format, and reading the TUI's pane. Unit-tested in
 * test/codex-tmux.test.js. Verified against codex-cli 0.170–0.173.
 */

// Hook events the runtime listens to. Codex fires SessionStart with the
// first prompt of a session (not at launch), reports Esc as Interrupt, and
// tool calls as PreToolUse; the rest match Claude Code's payloads.
const CODEX_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop', 'SessionEnd', 'Interrupt'];

// The MCP server's name in Codex's config. Dotted `-c` paths can't carry a
// '-', so not "openagents-workspace".
const MCP_SERVER_NAME = 'openagents_workspace';

/** A TOML basic string. JSON's escapes (\" \\ \n \uXXXX) are all valid TOML. */
function tomlString(s) {
  return JSON.stringify(String(s));
}

function tomlArray(items) {
  return `[${items.map(tomlString).join(',')}]`;
}

/** `-c hooks.<Event>=[…]` for each event, all running `command`. */
function hookOverrides(command, events = CODEX_HOOK_EVENTS) {
  const out = [];
  for (const ev of events) {
    out.push('-c', `hooks.${ev}=[{hooks=[{type="command",command=${tomlString(command)},timeout=10}]}]`);
  }
  return out;
}

/**
 * argv for the interactive TUI. A new conversation is `codex [opts]`; a
 * known one `codex resume <id> [opts]` (the options follow the subcommand).
 * Permissions are bypassed as in the headless `codex exec` run; the hooks
 * are ours, so their trust prompt is skipped too. No update check: its
 * startup menu would take the first keystroke (Enter on "Update now").
 */
function buildCodexArgv({
  bin, resumeId = null, model = null, hookCommand, developerInstructions = '',
  mcp = null, addDirs = [], customProvider = null,
}) {
  const argv = [bin];
  if (resumeId) argv.push('resume', resumeId);
  argv.push('--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust');
  argv.push('-c', 'check_for_update_on_startup=false');
  if (model) argv.push('-m', model);
  if (customProvider && customProvider.baseUrl) {
    argv.push(
      '-c', 'model_provider=openagents',
      '-c', `model_providers.openagents.name=${tomlString('openagents')}`,
      '-c', `model_providers.openagents.base_url=${tomlString(customProvider.baseUrl)}`,
      '-c', `model_providers.openagents.env_key=${tomlString('OPENAI_API_KEY')}`,
      '-c', `model_providers.openagents.wire_api=${tomlString('responses')}`,
    );
    if (customProvider.reasoningEffort) argv.push('-c', `model_reasoning_effort=${tomlString(customProvider.reasoningEffort)}`);
  }
  if (developerInstructions) argv.push('-c', `developer_instructions=${tomlString(developerInstructions)}`);
  if (mcp && mcp.command) {
    argv.push(
      '-c', `mcp_servers.${MCP_SERVER_NAME}.command=${tomlString(mcp.command)}`,
      '-c', `mcp_servers.${MCP_SERVER_NAME}.args=${tomlArray(mcp.args || [])}`,
      '-c', `mcp_servers.${MCP_SERVER_NAME}.startup_timeout_sec=30`,
    );
  }
  if (hookCommand) argv.push(...hookOverrides(hookCommand));
  for (const d of addDirs) if (d) argv.push('--add-dir', d);
  return argv;
}

function messageText(content) {
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && (b.type === 'output_text' || b.type === 'text') && b.text).map((b) => b.text).join('\n').trim();
}

/**
 * One rollout record → [{ kind: 'text' | 'model' | 'interrupt', … }]. Tool
 * calls come from PreToolUse hooks instead: the rollout records them as code
 * for Codex's own tool runner. The final answer comes from Stop.
 */
function interpretCodexRecord(rec) {
  const out = [];
  if (!rec || typeof rec !== 'object') return out;
  const p = rec.payload || {};
  if (rec.type === 'turn_context' && typeof p.model === 'string' && p.model) {
    out.push({ kind: 'model', model: p.model });
  } else if (rec.type === 'response_item' && p.type === 'message' && p.role === 'assistant' && p.phase === 'commentary') {
    const text = messageText(p.content);
    if (text) out.push({ kind: 'text', text });
  } else if (rec.type === 'event_msg' && p.type === 'turn_aborted' && p.reason === 'interrupted') {
    out.push({ kind: 'interrupt' });
  }
  return out;
}

/** The composer is up: Codex is ready for a prompt (its footer shows). */
function isCodexReady(pane) {
  return /\? for shortcuts/.test(String(pane || ''));
}

/**
 * What a slash command printed: the lines after its echo (`/status`, or
 * `› /status` while still in the composer) up to the composer line.
 */
function codexSlashOutput(paneText, cmd) {
  const lines = String(paneText || '').split('\n');
  const name = String(cmd || '').trim().split(/\s/)[0];
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].replace(/^\s*(?:›\s*)?/, '').startsWith(name)) { start = i; break; }
  }
  if (start === -1) return '';
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*›(\s|$)/.test(lines[i])) break;
    out.push(lines[i].replace(/\s+$/, ''));
  }
  while (out.length && !out[0].trim()) out.shift();
  while (out.length && !out[out.length - 1].trim()) out.pop();
  const indent = Math.min(...out.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
  return out.map((l) => l.slice(Number.isFinite(indent) ? indent : 0)).join('\n').slice(0, 6000);
}

module.exports = {
  CODEX_HOOK_EVENTS,
  MCP_SERVER_NAME,
  tomlString,
  hookOverrides,
  buildCodexArgv,
  interpretCodexRecord,
  isCodexReady,
  codexSlashOutput,
};
