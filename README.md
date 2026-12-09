# harness

Observable, persistent (sub)agents on [Pi](https://github.com/earendil-works/pi)'s libraries and
[pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable). Each subagent is a conversation in a durable
host process. You can spawn it, check its status, wait for its answer, steer it, and talk to it live in Pi.

## Install

You need Node.js 22.19 or later, and a login for a model provider in Pi's agent directory (`~/.pi/agent`): log in once
with `/login` in `pi`, or set the API key of the provider, such as `ANTHROPIC_API_KEY`.

With Pi:

```sh
pi install npm:@vzlentin/pi-agents
```

This adds the `subagent` tool, the `subagent` skill, the `/subagent`, `/todo`, `/harness`, `/vc` and `/retrofork`
commands, sideprompt, the subagents and todo widgets and the tools bridge in the IPython kernels of pi-ipython to Pi.
Pi installs `@vzlentin/harness` with it, in its own npm folder, and Pi's tools find the `harness` command. Pi and the
`harness` command use the same host. With
[workflows](https://github.com/Vzlentin/workflows), install `npm:@vzlentin/pi-workflows` instead: it brings pi-agents
with it.

For the `harness` command in a terminal, add this line to your shell profile. The folder goes last, because it also
holds the commands of other dependencies, such as an older `pi`:

```sh
export PATH="$PATH:$HOME/.pi/agent/npm/node_modules/.bin"
```

Without Pi, install only the command:

```sh
npm install -g @vzlentin/harness
```

Use one of the two. With both, you get two `harness` commands. When their versions differ, a client refuses the host of the other.

### Update and remove

```sh
pi update --extensions
pi remove npm:@vzlentin/pi-agents
```

Without Pi: `npm install -g @vzlentin/harness@latest` and `npm uninstall -g @vzlentin/harness`.

## Build the stack from main

[workflows](https://github.com/Vzlentin/workflows) and [projects](https://github.com/Vzlentin/projects) on main can
depend on harness main through a Git commit in their `package.json`. npm builds harness at that commit with its
`prepare` script. Build harness at that commit first, then the other two.

Install the three together. A main build of one with an npm release of another may not load.

To release, each of these repos replaces its Git pin with the version range of a harness release on npm. Its release
check blocks the release until then.

A host of harness main can migrate the store of a host one way, and an older host then refuses that store. Give a
main build its own `XDG_STATE_HOME`, as [Development](#development) says.

## Use

```sh
harness spawn --name review --prompt "Review the current diff"
harness list
harness wait <handle>
harness send <handle> "Focus on error handling"  # only the answers of your own children come back to you
harness send session:<id> "Done"   # also to agent, or to conversation:<id> while it works; the host names the sender
harness query <handle> "Which files did it change?"  # ask a model about its transcript
harness attach <handle>     # open it in Pi
harness place side -- <argv...>  # open a program in a pane beside you (tab: a new tab; --focus: move to it)
harness serve [--parley <slug>] <folder>  # serve a folder on the web server of the host; its Send posts to you
harness serve --stop <folder>             # stop the serve of the folder
harness stop <handle>
harness todo add <text>     # add a todo to your list (todo list, todo set <id> <state>)
harness tree                # print the agents and the runs of the host, with their todos
harness main                # open the agent of the main host in Pi
```

In Pi, `/harness <host>` opens a session that shows the agent of the host in Pi's own chat, and sends what you type
to it. Without a host, it asks for one. `pi --harness <host>` starts Pi in such a session.

In Pi, `/todo <text>` adds a todo to the session's list. `/todo` alone asks for the text.

In Pi, `/vc` (or `ctrl+shift+y`) selects a block of the agent messages, such as a code block, and copies it.

In Pi, `/retrofork [<prompt>]` forks the session into a pane beside it and runs the retro skill there, with the prompt
as its focus. `ctrl+shift+g` (sideprompt) edits the prompt in `$EDITOR` in a pane beside Pi.

When the directory of a host has a `.optmem` folder, the agents of the host get it as their memory (`MEMORY_DIR`).

The rules, the gate, the parleys, the work items, the digest and the memory of the host agent come from the projects
entry, a separate package. A host without it runs the agents with none of them.

Before your input, the agent of a host gets a short catch-up: the workflows runs that ended and the new commits on
the default branch since its last input.

[docs/spec.md](docs/spec.md) describes all the commands, the tool, the Pi extension, the hosts, the host process and
its state.

## Development

```sh
npm ci
npm run check               # vp pack, vp check, tsc, vp test
XDG_STATE_HOME=/tmp/harness-dev node src/cli.ts list
```

`node src/cli.ts` runs the CLI of this checkout. Give it its own `XDG_STATE_HOME`, so its hosts do not share sockets and
stores with the hosts of the installed `harness`.

The checkout runs from its TypeScript source. The package contains `dist/`. The Pi extension in `pi/` is the package
`@vzlentin/pi-agents`. To release, merge the release PR `release: <version>` that CI keeps open: CI then publishes both packages at that version. `npm run check` builds `dist/` too, before the lint and the type checks. The extension
loads `dist/` of its dependency `@vzlentin/harness`. To try the checkout's extension in Pi, link the checkout as that
dependency, then install `pi/`:

```sh
npm run build
mkdir -p pi/node_modules/@vzlentin && ln -s ../../.. pi/node_modules/@vzlentin/harness
pi install ./pi
```

Build again after each change in `src/`.
