# Claude in tmux: one live Claude Code TUI per thread

Status: Phase 1 (Claude only). Codex is planned to follow the same shape.

## What it does

When an agent of type `claude` runs with `OPENAGENTS_CLAUDE_RUNTIME=tmux`, every thread it works in gets its own **long-lived, interactive Claude Code TUI** running in tmux. There is no headless `claude -p` process.

- **One shared folder per thread.** Every agent on this machine that works in a thread runs its TUI in that thread's folder, `~/OpenAgents/threads/<workspace>/<thread-slug>/`. Set `OPENAGENTS_THREADS_ROOT` to use another root.
- **Many agents, many threads.** It's OpenAgents' usual many-to-many model: each agent can be in any number of threads, and each thread can have any number of agents. Each (agent, thread) pair gets its own TUI, named `oa-<agent>-<thread>`. For several Claude TUIs in one thread, add several Claude agents (e.g. `claude-architect`, `claude-worker-1`) to it.
- **Workspace tools come through MCP.** Skills mode writes the agent's token and identity into `.claude/skills/` of its working folder, where another agent's Claude in the shared folder could use it. So this runtime always uses the MCP tool mode, which passes them in with `--mcp-config` from outside the folder.
- **Messages are typed in.** Thread messages addressed to the agent are pasted into the TUI as a normal prompt, followed by Enter. You can watch exactly what the agent receives. There is no per-message header: the thread is introduced once, and the sender is named only when it changes.
- **Slash commands work from the thread.** A message that is just `/clear`, `/compact …` or `/context` (optionally after `@agent`) is typed into the TUI as a command. Its printed output is posted back to the thread.
- **Hooks report back.** Claude Code hooks (`SessionStart`, `UserPromptSubmit`, `Stop`, `SessionEnd`, `Notification`) and a tail of the session transcript produce the same thread messages as the headless adapter:
  - assistant text becomes `thinking`;
  - tool calls become `status` lines;
  - `TodoWrite` becomes `todos`;
  - the turn's last assistant message becomes the final reply.
- **You can attach.** `agn attach <agent> [thread]` opens the TUI, where you can type, interrupt, or answer prompts.
- **Your own turns are mirrored.** A prompt you type in the TUI is posted to the thread as a quote above Claude's reply. Turns Claude starts on its own (a finished background task) are posted as well.
- **`/exit` is not the end.** The thread is told the session ended. The next message addressed to the agent resumes it with `--resume`.
- **`/background` is followed.** Claude Code forks the conversation into its own background session host and closes the terminal. The adapter follows the new session id, keeps relaying the background session's hooks, and brings it back on the next message with `claude attach`. The hooks find the events folder through an argument in `settings.json` rather than the environment, because the background host does not inherit the TUI's environment. One case it can't follow: `/background` typed *inside* a reattached session drops the terminal into Claude Code's agent view, where a pasted message starts a new, unrelated background agent.
- **Sessions outlive the daemon.** They live in a dedicated tmux server (`tmux -L openagents`), so they survive daemon and Launcher restarts. On startup the adapter adopts the sessions that are still running. Hook events written while the daemon was down are posted when it comes back.

## Enabling it

Set the variable in the agent's `env` in `~/.openagents/daemon.yaml`:

```yaml
- name: claude
  type: claude
  env: {"OPENAGENTS_AUTH_MODE":"cli_login","OPENAGENTS_CLAUDE_RUNTIME":"tmux"}
```

To enable it for every Claude agent on the machine, including agents added later in the Launcher, run `agn env claude --set OPENAGENTS_CLAUDE_RUNTIME=tmux` instead.

The agent's type, catalog entry and server record are unchanged. `createAdapter('claude', …)` picks `ClaudeTmuxAdapter` when the variable is set. **No server change and no redeploy are needed.**

## Layout

```
~/OpenAgents/threads/<ws>/<slug>/          cwd of the thread's TUIs, shared by its agents (a thread
                                            started before this layout keeps its old folder: Claude
                                            resumes only sessions filed under the folder they began in)
~/.openagents/tmux/<ws>_<agent>/<slug>/
  state.json        channel, session id, transcript path + read offset, last delivered message time
  launch.sh         0700; exports the agent env, cd's to the thread folder, execs claude
  system-prompt.md  OpenAgents system prompt (--append-system-prompt-file)
  settings.json     hooks only (--settings); merged with the user's own settings
  events/           one JSON file per hook call, written by claude-tmux-hook.js
tmux -u -L openagents  session "oa-<agent>-<slug>" (UTF-8 forced: a GUI-launched daemon often has no locale)
```

`<slug>` is the channel name made filesystem- and tmux-safe. DM channels (`dm:human:x@y`) become `dm-<hash>`, and long names are shortened with a hash.

## Turn lifecycle

1. **Dispatch.** `BaseAdapter._channelWorker` calls `_handleMessage(msg)` as usual. The per-thread FIFO queue and the stop generations are unchanged.
2. **Ensure the session.**
   - If the tmux session is alive, it is reused.
   - Otherwise it is launched: `--session-id <new uuid>` for a new thread, or `--resume <id>` for a known one. A stale resume falls back to a fresh session plus the channel recap, exactly like `ClaudeAdapter`.
   - The adapter waits for the `SessionStart` hook. Claude's "trust this folder?" screen is answered automatically, but only for folders under `threads/` that the adapter created. Any other startup screen is reported to the thread with the attach command.
3. **Wait for idle.** If a terminal-typed or background turn is running, the paste waits for its `Stop`. If a human typed in an attached client within the last 3 s, the paste waits until they stop typing, for at most 30 s.
4. **Paste.**
   - It is a bracketed paste of the message itself. A `From <sender>:` line is added only when the sender differs from the previous message's sender (a person typing in the TUI counts as a sender).
   - A **new conversation** starts with a one-paragraph `[OpenAgents]` introduction (agent, thread, how messages arrive) plus the usual recent-thread excerpt. **After `/clear`** (`SessionStart` with `source: clear`) the next message carries the same introduction and excerpt again. After a compaction it carries a one-line reminder.
   - **Later turns carry only the thread messages posted since the last delivery**, because the live session already remembers the rest.
   - The adapter confirms the paste was submitted by matching the pasted text against `UserPromptSubmit`'s prompt, ignoring Claude Code's `<pasted_content>` wrapper. If it isn't seen, it presses Enter again, up to 3 times.
   - **Slash commands** are typed with `send-keys -l`, not pasted. Most fire no prompt hook. The adapter waits for the TUI to settle, then posts the lines between the echoed command and the input box.
5. **Run.** The transcript tail posts `thinking`, `status` and `todos` as Claude works.
6. **End.**
   - `Stop` posts `last_assistant_message` as the reply. Plan mode appends the plan file.
   - An Esc interrupt fires no hook. It is detected from the transcript's `[Request interrupted by user]` entry, and the turn ends as stopped.
   - If the tmux session disappears, the turn ends with an error.
7. **Stop from the UI.** The adapter sends Esc to the pane, so the session stays alive. **Restart** kills the session and clears its id, so the next message starts fresh.

Mode or model changes respawn the TUI with `--resume` while it is idle, like the headless adapter.

## Not in Phase 1

- **Guest (read-only) turns** fall back to the headless `ClaudeAdapter` path, so a guest never types into the owner's live session.
- **Permission prompts are still bypassed** in execute mode. A `Notification` hook posts a status when Claude waits for input in the terminal; relaying approvals to the thread is a later step.
- **No idle reaping.** Sessions live until you kill or restart them.
- **No "Open terminal" button** in the Launcher yet; use `agn attach`.
- **No Codex** yet.
