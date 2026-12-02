# Claude and Codex in tmux: one live CLI TUI per thread

Status: Claude Code and Codex. Both run on one shared runtime (`tmux-runtime-mixin.js`); `claude-tmux.js` and `codex-tmux.js` hold what is particular to each CLI (see [Codex](#codex) below).

## What it does

When an agent of type `claude` runs with `OPENAGENTS_CLAUDE_RUNTIME=tmux` (or of type `codex` with `OPENAGENTS_CODEX_RUNTIME=tmux`), every thread it works in gets its own **long-lived, interactive Claude Code (or Codex) TUI** running in tmux. There is no headless `claude -p` or `codex exec` process. Claude and Codex agents can work in the same thread: each gets a pane in the thread's tmux session and works in the same thread folder.

- **Three kinds of folder.**
  - **Agent:** each agent has its own folder (`~/.openagents/agents/<name>`, or its configured path). It holds the agent's `ROLE.md` and `THREADS.md`, and is where its main session runs.
  - **Workspace:** each workspace has one folder, `~/OpenAgents/workspaces/<workspace>/` (`OPENAGENTS_WORKSPACES_ROOT` changes the root). It holds a `CLAUDE.md` every thread session inherits, and `shared/`.
  - **Thread:** each thread has `<workspace>/threads/<thread>/`, shared by every agent on this machine working in it.
- **A main session per agent.** The agent's DM conversation is its main session. It runs in the agent's folder, with the workspace folder added through `--add-dir`. `THREADS.md` lists the agent's thread sessions (folder, Claude session, transcript, last activity, busy) so the main session can read them for workspace-level work. It acts in a thread only by posting there, never by editing thread files or typing into another terminal.
- **Roles.** `ROLE.md` in the agent's folder is appended to the system prompt of all the agent's sessions, at launch.
- **No exclusive assignment.** Each (agent, thread) pair already has its own conversation and folder, so threads don't mix. An agent works in several threads at once, one turn at a time per thread.
- **Idle reaping.** A TUI idle for `OPENAGENTS_TMUX_IDLE_HOURS` (default 1) is closed with `/exit`. So are the least recently active idle ones beyond `OPENAGENTS_TMUX_MAX_LIVE` (default 0, no cap). A TUI is never closed mid-turn, with background tasks running, or with someone attached. The next message resumes it.
- **`agn attach`:**
  - with no arguments, lists each thread's session, its agents, and whether each is busy or idle, with queued messages and last activity;
  - `agn attach <thread>` opens the whole team;
  - `agn attach <agent> <thread>` opens it with that agent's pane selected;
  - `agn attach <agent>` opens the agent's main session.
- **Many agents, many threads.** It's OpenAgents' usual many-to-many model: each agent can be in any number of threads, and each thread can have any number of agents. Each (agent, thread) pair gets its own TUI. In tmux, a thread is one session, `oa-<thread>`, with one pane per agent, tiled and labelled with the agent's name on the pane border; the window carries the thread's title. Agents' main sessions share `oa-main`. Panes are found again by an `@oa_key` tag (workspace/agent/channel), so the layout survives daemon restarts. For several Claude TUIs in one thread, add several Claude agents (e.g. `claude-architect`, `claude-worker-1`) to it.
- **No credential skills above the workspace.** Claude Code also loads skills from `.claude/skills` in *parent* folders. An `openagents-workspace-<agent>` skill there, left by an agent that once ran in that folder in skills mode, would expose that agent's token to every thread session below. The adapter logs a warning when it finds one between your home folder and the workspace folder. Note that `~/OpenAgents` and `~/openagents` are the same folder on macOS.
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

To enable it for every Claude agent on the machine, including agents added later in the Launcher, run `agn env claude --set OPENAGENTS_CLAUDE_RUNTIME=tmux` instead. For Codex agents, `OPENAGENTS_CODEX_RUNTIME=tmux` (`agn env codex --set OPENAGENTS_CODEX_RUNTIME=tmux`).

The agent's type, catalog entry and server record are unchanged. `createAdapter('claude', …)` picks `ClaudeTmuxAdapter` (and `createAdapter('codex', …)` `CodexTmuxAdapter`) when the variable is set. **No server change and no redeploy are needed.**

## Layout

```
~/.openagents/agents/<agent>/              agent folder: ROLE.md (yours), THREADS.md (generated), main session cwd
~/OpenAgents/workspaces/<ws>/              workspace folder: CLAUDE.md (inherited by thread sessions), shared/
~/OpenAgents/workspaces/<ws>/threads/<slug>/  cwd of the thread's TUIs, shared by its agents (a thread
                                            started before this layout keeps its old folder: Claude
                                            resumes only sessions filed under the folder they began in)
~/.openagents/tmux/<ws>_<agent>/<slug>/
  state.json        channel, session id, transcript path + read offset, last delivered message time
  launch.sh         0700; exports the agent env, cd's to the thread folder, execs claude
  system-prompt.md  OpenAgents system prompt (--append-system-prompt-file)
  settings.json     hooks only (--settings); merged with the user's own settings (Claude)
  mcp.sh            0700; starts the workspace MCP server with the token in its env (Codex)
  events/           one JSON file per hook call, written by claude-tmux-hook.js
tmux -u -L openagents  session "oa-<slug>", a pane per agent (@oa_key, @oa_label); "oa-main" for main sessions
                       (UTF-8 forced: a GUI-launched daemon often has no locale)
```

`<slug>` is the channel name made filesystem- and tmux-safe. DM channels (`dm:human:x@y`) become `dm-<hash>`, and long names are shortened with a hash.

### Files the thread can see

The web app shows only files uploaded to the server; nothing syncs the folders above. Two ways a file gets there:

- **Linked in a reply.** Upstream, a final reply's Markdown links to local `.html` / `.md` files inside the agent's `workingDir` are uploaded and the links rewritten to `/v1/files/<id>` (`response-artifacts.js`). In tmux the agent works in the thread folder, so a thread reply looks there and in the workspace `shared/` folder instead (never another thread's folder), and also takes PDFs, images, CSV/TXT/JSON and Office files, up to 25 MB, and a full path written as inline code (`` `/…/thread/paper.pdf` ``), which becomes a link named after the file (`_responseArtifactOptions`).
- **Uploaded by path.** `workspace_write_file` takes `path` (absolute, or relative to the MCP server's folder: the thread folder) instead of `content`, so an agent can share a binary file without typing its bytes.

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
- **No terminal is opened for you.** A thread's ⋮ menu has **Copy terminal command** (`agn attach <thread>`), to paste into any terminal on the agents' computer (or a web terminal reaching it).

### Restarting a thread's terminals

The thread's ⋮ menu → **Restart agent terminals** sends `restart_terminal` (with the channel) to each agent in the thread. An agent in tmux closes its TUI for that thread if it is open (`/exit`, killed if it does not exit) and resumes the conversation that thread began (`claude --resume` / `codex resume`), then posts a status. A thread whose TUI was never started is left alone, a running turn is not cut off, and an agent not in tmux ignores the action. A message that arrives during the restart waits for it. (The older `restart` action still starts the thread over with a fresh conversation.)

## Codex

`CodexTmuxAdapter` (`codex-tmux.js`, helpers in `codex-tmux-runtime.js`) runs the same runtime with Codex's own launch and event shapes. Verified against codex-cli 0.170–0.173.

- **Launch.** A new conversation is `codex [opts]`; a known one is `codex resume <id> [opts]`. An id Codex no longer has makes it exit at once, and the thread starts fresh from its recap, as with Claude.
- **Options.** Everything is passed as `-c` overrides, so nothing is written to `~/.codex/config.toml` or to the shared thread folder:
  - permissions are bypassed as in `codex exec` (`--dangerously-bypass-approvals-and-sandbox`), and our own hooks skip Codex's hook-trust prompt (`--dangerously-bypass-hook-trust`);
  - `check_for_update_on_startup=false`: Codex's update menu would otherwise take the first keystroke, and Enter on it runs "Update now";
  - `developer_instructions`: the OpenAgents system prompt (the same MCP-mode prompt Claude gets), installed skills, the workspace folder's `CLAUDE.md` (Codex does not read instructions from parent folders) and the agent's `ROLE.md`;
  - `mcp_servers.openagents_workspace`: the workspace tools. The server is started by `mcp.sh` in the agent's spool folder (0700), which holds the token. So the token is not on a command line, not in the thread folder, and not in Codex's environment, where every command Codex runs would see it;
  - `hooks.<Event>`: the hook script, for SessionStart, UserPromptSubmit, PreToolUse, Stop, SessionEnd and Interrupt.
- **Ready.** Codex starts a session (its SessionStart, with the session id and rollout path) only with the first prompt. The TUI counts as ready once its input box shows ("? for shortcuts").
- **Output.**
  - `commentary` messages in the rollout (`~/.codex/sessions/…/rollout-*.jsonl`) become `thinking`;
  - tool calls come from PreToolUse hooks (the rollout records them as code for Codex's tool runner), and `workspace_put_todos` becomes the thread's todo list;
  - Stop's `last_assistant_message` is the reply.
- **Esc** fires an `Interrupt` hook, which ends the turn as stopped.
- **Messages mid-turn.** A message for a thread whose turn (one we delivered) is still running is typed into that turn instead of waiting in the queue. Codex submits it after its next tool call, into the same turn, and the turn's single reply answers both (the thread gets "Added to the running turn"). If the turn ends first, the message starts the next turn and its reply is posted as usual. Routine fires, slash commands, guest messages, messages sent during a stop, and turns typed in the terminal or started by a slash command still queue. `OPENAGENTS_TMUX_STEER=0` turns this off. Claude Code is left on the queue (not verified there).
- **Why not Codex's shared background server.** Its app-server can add a message to a running turn too (`turn/steer`, as Chatroom's bridge does), but a TUI started with `-c` overrides or `-p <profile>` runs without that server ("requires embedded mode"). Getting onto it would mean putting the hooks and MCP server in `config.toml` (global, or a project file in the thread folder shared by several agents). Typing into the TUI gives the same result without that.
- **`/clear` and `/new`** start a new session only with the next prompt. A `/clear` sent from the thread re-introduces the thread in the next message; one typed in the terminal is noticed only when its next prompt starts, so the thread message right after it does not carry the introduction (the one after does).
- **Slash commands.** Codex prints most of them (`/status`) into the transcript; the lines between the echoed command and the input box are posted. A picker (`/model`) is reported and closed with Esc, like Claude's panels.
- **No plan mode, no background sessions.** The headless Codex adapter has neither; a guest turn still runs headless.
- **Codex warns** "Running without the shared background server" (the `-c` overrides need its embedded mode). It is harmless.

## Updating from upstream

The runtime lives in fork-only files; upstream files carry only small hooks:

| Upstream file | Fork change |
|---|---|
| `src/adapters/index.js` | `createAdapter` asks `tmux-upstream.js` first (4 lines) |
| `src/adapters/base.js` | `_publishResponseArtifacts` hook (one method, one call) |
| `src/cli.js` | routes `agn attach` to `src/attach-cmd.js` |
| `src/mcp-server.js` | `workspace_write_file` takes `path` |
| `workspace/frontend/components/threads/thread-row-menu.tsx` | renders `ThreadTerminalMenuItems` |
| `workspace/frontend/lib/i18n/messages/{en-US,zh-CN}.ts` | six `threads.*` strings |

Everything the runtime takes from upstream is listed in `src/adapters/tmux-upstream.js`. It is checked when an agent starts: if upstream removed or renamed something, that agent runs on the upstream (headless) adapter and the log names what is missing.

After `git fetch upstream && git merge upstream/develop`:

1. `node --test test/tmux-upstream-contract.test.js` — the contract, the classification of every flag upstream's Claude command emits (`HEADLESS_ONLY_FLAGS` / `TUI_FLAGS` in `claude-tmux-runtime.js`), and the helpers' return shapes.
2. `node scripts/tmux-upstream-check.js` — lists the upstream methods the runtime replaces, converts or copies whose code changed (with the `git log -L` to read). Port what the runtime needs, then `--accept`.
3. The runtime's own tests: `node --test test/claude-tmux.test.js test/codex-tmux.test.js test/thread-artifacts.test.js test/tmux-restart-terminal.test.js`.
4. Restart the daemon and send one message in a tmux thread.
