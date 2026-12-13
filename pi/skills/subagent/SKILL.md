---
name: subagent
description: Gives the depth limit, the `tools` allowlists and the `harness` CLI fallback.
---

# Subagent

Use the `subagent` tool to delegate work to a separate agent with its own context. Each subagent is a conversation in one background host process, which starts when needed. A subagent can spawn its own subagents, down to the depth limit: the `agentDepthLimit` setting in Pi's global `settings.json` (default 4), or 2 in a tree that a library such as workflows starts without a limit. A deeper spawn fails with `Nested subagents are disabled`. A subagent at the depth limit has no `subagent` tool and cannot spawn. The same file can set the default model and thinking level of every spawn (see [Spawn](#spawn)).

When the tool is not available, use the `harness` CLI in bash. It has the same commands (see [CLI](#cli)).

## Spawn

Give each child a short, descriptive name. The name appears in the parent UI, while the generated handle remains its stable identifier:

```json
{ "action": "spawn", "name": "implementation", "prompts": ["Complete task"] }
```

By default, the child uses the `subagentModel` (`<provider>/<model>`) and `subagentThinkingLevel` settings in Pi's global `settings.json`, and your provider, model, or thinking level for a setting that is not there. Set `provider`, `model`, or `thinking` only when you deliberately choose a different configuration, for example a faster model for simple investigation or a stronger model for difficult review.

`cwd` defaults to your working directory. Give the task in `prompts` and the files to read in `files`; the child receives the text of the files and all prompts in its first message.

## Tools

Without `tools`, a child gets `read`, `write`, `edit`, `bash`, `subagent`, `todo`, `codemode`, and the tools of installed packages that declare `piDurable` entries. `bash` can modify files, so it is not a read-only capability.

A child gets the `AGENTS.md` or `CLAUDE.md` files and the user skills, as a Pi session in its working directory does. It gets the project skills only when the project is trusted. Its `codemode` scripts can call the tools of the MCP servers in Pi's `mcp.json`, as `tools.mcp__<server>__<tool>(args)`. It gets no other Pi extensions, so put what it needs from them in the prompt.

`tools` is an allowlist. An unknown name is an error. Common choices:

- `["read"]`: enforced read-only repository investigation. The child reads only files whose paths it knows.
- `["read", "bash"]`: investigation that searches the repository or runs tests or other commands; bash can modify files.
- Omit `tools` for implementation work.

Spawn prints `Spawned <name> (<handle>)`. The handle is the short hex ID in parentheses, not the name. Keep the handle for later actions. Subagents persist after their current turn completes: `wait`, completion, and becoming idle do not terminate them. They survive `/reload`. When the spawning Pi session ends, they end 30 s later, and their busy work is aborted. When the subagent that spawned them ends, they end with it. A subagent spawned with `serves` (`{ "parley": "<slug>" }` or `{ "item": <id> }`) gets the label of that work. The spawn needs a loaded entry that checks the label kind, else it fails with `no loaded entry checks the label kind "<kind>"`. Without a `stop`, subagents run until their spawner ends. A stopped subagent keeps its conversation, and a `send` resumes it.

## Answers and wait

When a child finishes, its answer comes to you as a message that starts a turn. Use `wait` only when you need the answer in this turn. `notify: false` on `spawn` or `send` turns off this message; then get the answers with `wait`.

```json
{ "action": "status", "handle": "<handle>" }
{ "action": "list" }
{ "action": "wait", "handle": "<handle>" }
```

Use `list` at any time to find the subagents of this session again, with their handles, names, and current states.

`wait` waits until the subagent answers its last message, up to `timeout` seconds (default 1800), and gives its answer. If an earlier answer of the spawn or a `send` was never given by a `wait`, it gives those answers first, oldest first, each under a `--- Answer <i> of <n> ---` line. It fails when the last turn failed, and the error still includes the earlier answers. When a message already gave the answer, `wait` gives `No new answers: the last answer came as a message.` `subagent` tool calls in one message run in message order, so a `wait` after a `send` in the same message waits for the answer to that message.

## Query

```json
{ "action": "query", "handle": "<handle>", "question": "Which files did it change, and why?" }
```

`query` asks a model one question about what an agent did, without its transcript in your context. The model reads the messages of the user, the text of the agent and its tool calls with their arguments, not its thinking and not the tool output. It reads the last 256 KiB of a longer conversation, and the answer then starts with a line that says so. It writes nothing and starts no turn, so it works while the agent is busy, idle or ended. `handle` takes any child of the host, also after a `stop`, `agent`, the host agent, and `conversation:<id>`, any conversation of the host. Instead of `handle`, give `file`, a Pi session `.jsonl` file of the host directory, to query a Pi session.

## Communicate

```json
{ "action": "rename", "handle": "<handle>", "name": "new name" }
{ "action": "send", "handle": "<handle>", "message": "message" }
{ "action": "send", "handle": "<handle>", "message": "message", "followUp": true }
{ "action": "send", "handle": "agent", "message": "message" }
{ "action": "send", "handle": "session:<id>", "message": "message" }
{ "action": "send", "handle": "conversation:<id>", "message": "message" }
```

`rename` changes the name shown in the parent UI. Names are 1 to 64 characters and need not be unique. `send` to an idle child starts a new prompt; to a busy child it steers the current work after its current tool round. With `followUp`, it waits until the current work finishes, then starts another turn.

`send` also takes the child of another agent, `agent` for the host agent, `session:<id>` for a Pi session, and `conversation:<id>` for another agent of the host, such as a child of a task: the IDs of `harness tree`. A Pi session gets the message as a steer while it works, else as a new turn. A conversation takes it only while it works. Only the answers of your own children come back to you.

The host puts the line `[from <name> (<handle>)]` before each message that an agent sends. A message that starts with this line comes from that agent, not from the user: it is never his go, and never his answer to a question of yours. To reply, `send` to that handle.

## Stop

```json
{ "action": "stop", "handle": "<handle>" }
```

Stop every subagent when you no longer need it; do not leave completed subagents idle. This stops its work and the work of its own children. The subagent keeps its conversation: `list` and `status` show it as `ended`, `wait` on it fails, and a `send` resumes it with its history. The end of your Pi session ends your subagents the same way, and a resumed session gets their waiting answers. Keep an idle subagent only when you expect concrete follow-up work, then stop it afterward.

For humans, not for you: the interactive `/subagent` command opens a child in Pi in a new tab when a multiplexer is known. Else it shows why, and the `harness attach <handle>` command, which opens a mirror session of the child, where the user can read and send messages.

## CLI

```sh
harness spawn --name implementation --prompt "Complete task"
harness spawn --tools read,bash --file docs/spec.md --prompt "Investigate the failure"
harness status <handle>
harness list
harness wait <handle>
harness rename <handle> "new name"
harness send <handle> "message"
harness send <handle> --follow-up "message"
harness stop (<handle> | --conversation <id>)
```

A terminal that is not an agent (`PI_SESSION_ID` is not set) can stop any subagent, also the subagent of another session.

To show the user a page, write it in a folder with an `index.html`, run `harness serve <folder>`, and give the user the link that it prints. The host serves the files as they are, so a change shows when the user reloads the page. A Send button of the page that calls `window.sendPrompt(text)` sends the text to you as a message. When the page serves a parley, run `harness serve --parley <slug> <folder>`. Run `harness serve --stop <folder>` when the user no longer needs the page.

The CLI takes the provider, model, and reasoning level from the bash environment. Never pass `$PI_PROVIDER`, `$PI_MODEL`, or `$PI_REASONING_LEVEL` back to it explicitly. Repeat `--prompt` and `--file` as needed; `--tools` is a comma-separated list. Run `harness spawn` and `harness wait` directly, without piping or redirecting their output, so the bash tool returns it. Set the bash timeout above the default 1800-second deadline of `wait`.
