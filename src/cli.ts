#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { request } from "./client/client.ts";
import { type MirrorTarget, piArgs } from "./client/mirror.ts";
import { openInPi, Placement, place } from "./client/multiplexer.ts";
import { LocalId } from "./protocol/asks.ts";
import { cliCaller, HARNESS_HOST, PI_MODEL, PI_PROVIDER, PI_REASONING_LEVEL } from "./protocol/env.ts";
import { addHost, type CommandName, checkHost, MAIN_HOST, hostDir, hostOf, readHosts } from "./protocol/hosts.ts";
import { type ChildInfo, errorMessage, isThinkingLevel } from "./protocol/requests.ts";
import { type ListRef, type ListTarget, parseHandle, parseTarget, targetRef } from "./protocol/target.ts";
import { answerLine, Todo, TodoState } from "./protocol/todo.ts";
import { treeLines } from "./protocol/tree.ts";
import { runQuery, runStop, runTodoTool, runTool, type TodoToolArgs, type ToolArgs, type ToolScope } from "./tool.ts";

function fail(message: string): never {
	throw new Error(message);
}

/** A command of the CLI: its lines in the usage, and what it runs. `host` is the `--host` value. */
type Command = {
	readonly usage: readonly string[];
	run(args: string[], host: string | undefined): Promise<void> | void;
};

function usage(): never {
	const lines = [...COMMANDS.values()].flatMap((command) => command.usage);

	fail(`Usage:
  harness <host>
${lines.join("\n")}
Any command but harness <host>, place and --version takes --host <name> before it; without it, the host is ${HARNESS_HOST}, then the cwd.`);
}

function valueAfter(args: string[], index: number, option: string): string {
	const value = args[index + 1];

	if (!value || value.startsWith("--")) fail(`${option} requires a value`);

	return value;
}

function thinkingLevel(value: string): ModelThinkingLevel {
	if (!isThinkingLevel(value)) fail(`Invalid thinking level: ${value}`);

	return value;
}

function spawnArgs(args: string[]): ToolArgs {
	const spawn: ToolArgs = { action: "spawn" };
	const prompts: string[] = [];
	const files: string[] = [];

	for (let i = 0; i < args.length; i += 2) {
		const option = args[i];

		switch (option) {
			case "--name":
				spawn.name = valueAfter(args, i, option);
				break;
			case "--provider":
				spawn.provider = valueAfter(args, i, option);
				break;
			case "--model":
				spawn.model = valueAfter(args, i, option);
				break;
			case "--thinking":
				spawn.thinking = thinkingLevel(valueAfter(args, i, option));
				break;
			case "--cwd":
				spawn.cwd = valueAfter(args, i, option);
				break;
			case "--tools":
				spawn.tools = valueAfter(args, i, option).split(",");
				break;
			case "--prompt":
				prompts.push(valueAfter(args, i, option));
				break;
			case "--file":
				files.push(valueAfter(args, i, option));
				break;
			case "--parley":
				spawn.serves = onlyServes(spawn, { parley: valueAfter(args, i, option) });
				break;
			case "--item":
				spawn.serves = onlyServes(spawn, { item: itemId(valueAfter(args, i, option)) });
				break;
			default:
				fail(`Unknown spawn argument: ${option}`);
		}
	}

	return { ...spawn, prompts, files };
}

/** `serves`, what the child of `spawn` serves, when no option gave it before. */
function onlyServes(spawn: ToolArgs, serves: NonNullable<ToolArgs["serves"]>): NonNullable<ToolArgs["serves"]> {
	if (spawn.serves !== undefined) fail("A spawn serves one thing: give --parley or --item once");

	return serves;
}

function itemId(value: string): number {
	const id = Number(value);

	if (!Value.Check(LocalId, id)) fail(`Invalid item id: ${value}`);

	return id;
}

function sendArgs(args: string[]): ToolArgs {
	const [handle, ...rest] = args;

	if (!handle) usage();
	let followUp = false;
	const messageParts: string[] = [];

	for (const arg of rest) {
		if (arg === "--follow-up") followUp = true;
		else if (arg.startsWith("--")) fail(`Unknown send argument: ${arg}`);
		else messageParts.push(arg);
	}

	return { action: "send", handle, message: messageParts.join(" "), followUp };
}

function waitArgs(args: string[]): ToolArgs {
	const [handle, ...rest] = args;

	if (!handle) usage();

	if (rest.length === 0) return { action: "wait", handle };

	if (rest.length !== 2 || rest[0] !== "--timeout") usage();
	const timeout = Number(rest[1]);

	if (!Number.isInteger(timeout) || timeout <= 0) fail("--timeout must be a positive integer");

	return { action: "wait", handle, timeout };
}

/** The arguments of `status`: one handle. */
function handleArgs(action: "status", args: string[]): ToolArgs {
	const [handle] = args;

	if (args.length !== 1 || handle === undefined) usage();

	return { action, handle };
}

function renameArgs(args: string[]): ToolArgs {
	const [handle, name] = args;

	if (args.length !== 2 || handle === undefined || name === undefined) usage();

	return { action: "rename", handle, name };
}

function listArgs(args: string[]): ToolArgs {
	if (args.length !== 0) usage();

	return { action: "list" };
}

/**
 * A call of the todo tool from the arguments of `todo`, or the `sort` of a list, with the list of its target option.
 */
type TodoCall = {
	readonly args: TodoToolArgs | { readonly action: "sort" };
	readonly target: ListTarget;
};

function todoArgs(args: string[]): TodoCall {
	const words: string[] = [];
	let target: ListTarget | undefined;
	let text: string | undefined;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";

		switch (arg) {
			case "--handle":
				target = onlyTarget(target, { handle: valueAfter(args, i, arg) });
				i++;
				break;
			case "--conversation":
				target = onlyTarget(target, { conversation: valueAfter(args, i, arg) });
				i++;
				break;
			case "--task":
				target = onlyTarget(target, { key: valueAfter(args, i, arg) });
				i++;
				break;
			case "--text":
				if (text !== undefined) usage();
				text = valueAfter(args, i, arg);
				i++;
				break;
			default:
				if (arg.startsWith("--")) fail(`Unknown todo argument: ${arg}`);
				words.push(arg);
		}
	}

	const [action = "list", ...rest] = words;
	let call: TodoCall["args"];

	switch (action) {
		case "list":
		case "sort":
			if (rest.length !== 0 || text !== undefined) usage();
			call = { action };
			break;
		case "add":
			if (rest.length === 0 || text !== undefined) usage();
			call = { action, text: rest.join(" ") };
			break;
		case "set": {
			const [id, state] = rest;

			if (rest.length !== 2 || id === undefined || state === undefined) usage();
			call = { action, id: todoId(id), state: todoState(state) };

			if (text !== undefined) call.text = text;
			break;
		}

		default:
			usage();
	}

	return { args: call, target: target ?? {} };
}

/** `next`, the target of a todo option, when no option gave a target before. Otherwise it prints the usage. */
function onlyTarget(current: ListTarget | undefined, next: ListTarget): ListTarget {
	if (current !== undefined) usage();

	return next;
}

function todoId(value: string): number {
	const id = Number(value);

	if (!Value.Check(Todo.properties.id, id)) fail(`Invalid todo id: ${value}`);

	return id;
}

function todoState(value: string): TodoState {
	if (!Value.Check(TodoState, value)) fail(`Invalid todo state: ${value}`);

	return value;
}

/** Runs `todo` as a call of the todo tool, or `todo sort` as a `classify-todos` request, and prints its output. */
async function todoCommand(args: string[], host: string | undefined): Promise<void> {
	const call = todoArgs(args);

	if (call.args.action === "sort") return sortCommand(call.target, host);
	const { text } = await runTodoTool(call.args, cliScope(host), call.target);

	process.stdout.write(text);
}

/**
 * Prints the answers of the classifier about the open todos of the list `target`, or without a target about the open
 * work items: one line for each, or `No open todos` or `No open items`.
 */
async function sortCommand(target: ListTarget, host: string | undefined): Promise<void> {
	const list = listRef(target);

	const classify =
		list === undefined ? ({ type: "classify-todos" } as const) : ({ type: "classify-todos", list } as const);

	const { answers } = await request(classify, { start: true, host });
	const none = list === undefined ? "No open items\n" : "No open todos\n";

	process.stdout.write(answers.length === 0 ? none : answers.map((answer) => `${answerLine(answer)}\n`).join(""));
}

/** The list of `target` as `classify-todos` takes it; nothing for `{}`. */
function listRef(target: ListTarget): ListRef | undefined {
	if (target.handle !== undefined) return { handle: target.handle };

	if (target.conversation !== undefined) return { conversation: target.conversation };

	return target.key === undefined ? undefined : { key: target.key };
}

/** Prints the line of each node of the tree of the host, or with `--json` the reply as one JSON line. */
async function treeCommand(args: string[], host: string | undefined): Promise<void> {
	const json = args.length === 1 && args[0] === "--json";

	if (args.length !== 0 && !json) usage();
	const reply = await request({ type: "tree" }, { start: true, host });

	process.stdout.write(
		json
			? `${JSON.stringify(reply)}\n`
			: treeLines(reply.nodes)
					.map((line) => `${line}\n`)
					.join(""),
	);
}

/** Adds the host `name` with the real path of `dir` to `hosts.json`. */
function createCommand(args: string[]): void {
	const [name, option, dir] = args;

	if (args.length !== 3 || name === undefined || option !== "--cwd" || dir === undefined) usage();

	process.stdout.write(`Created ${name} (${addHost(name, dir)})\n`);
}

function hostsCommand(args: string[]): void {
	if (args.length !== 0) usage();

	for (const [name, dir] of Object.entries(readHosts())) process.stdout.write(`${name}  ${dir}\n`);
	process.stdout.write(`${MAIN_HOST}\n`);
}

/**
 * Runs the host `name` in this process with Pi's models. It exits at once when another host runs. The name comes only
 * from `--host`, not from the env: a host can start from the shell of a child of another host.
 */
async function hostCommand(args: string[], name: string): Promise<void> {
	if (args.length !== 0) usage();

	const { createAgentSessionServices, ExtensionRunner, ModelRegistry, SessionManager } =
		await import("@earendil-works/pi-coding-agent");

	const { runHost } = await import("./host/run.ts");
	const cwd = hostDir(name);
	const { modelRuntime, resourceLoader } = await createAgentSessionServices({ cwd });
	const { extensions, runtime } = resourceLoader.getExtensions();

	const runner = new ExtensionRunner(
		extensions,
		runtime,
		cwd,
		SessionManager.inMemory(cwd),
		new ModelRegistry(modelRuntime),
	);

	runtime.createContext = () => runner.createContext();

	const host = await runHost({
		host: name,
		cwd,
		models: modelRuntime,
	});

	if (host === undefined) {
		process.stderr.write(`Another harness host runs (pid ${process.pid} exits)\n`);
		process.exit(0);
	}

	for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void host.close());
	await host.closed;
	process.exit(0);
}

/**
 * The target of `args`, `<handle>` or `--conversation <id>`, and the words after it. A first word that starts with
 * `--` is not a handle.
 */
function commandTarget(args: string[]) {
	const [first, id, ...rest] = args;

	if (first === "--conversation" && id) return { target: parseTarget({ conversation: id }), rest };

	if (first === undefined || first.startsWith("--")) usage();

	return { target: parseTarget({ handle: first }), rest: args.slice(1) };
}

/**
 * Opens a child, or a conversation of the children library with `--conversation <id>`, in Pi in this terminal. With
 * `--side`, it opens it in a new pane beside the caller with the multiplexer of the environment, and exits. It fails
 * when that window does not open, also when no multiplexer is known, and then it does not run Pi.
 */
async function attachCommand(args: string[], host: string | undefined): Promise<void> {
	const { target, rest } = commandTarget(args);
	const side = rest.length === 1 && rest[0] === "--side";

	if (rest.length > 0 && !side) usage();
	const name = hostOf(host, process.env, process.cwd());
	const child = await checkTarget({ host: name, target });

	if (side) await openInPi(child, target, "side", { ...process.env, [HARNESS_HOST]: name });
	else runPi({ host: name, target });
}

const PLACE_LINE = "harness place (side | tab) [--focus] -- <argv...>";

/**
 * `harness place (side | tab) [--focus] -- <argv...>` places `argv` in the cwd of this process with its environment.
 * With `--focus`, the focus moves to the new window. It uses no host, and a wrong call fails with one usage line.
 */
async function placeCommand(args: string[], host: string | undefined): Promise<void> {
	const [placement, ...rest] = args;
	const focus = rest[0] === "--focus";
	const [separator, ...argv] = focus ? rest.slice(1) : rest;

	if (host !== undefined || !Value.Check(Placement, placement) || separator !== "--" || argv.length === 0) {
		fail(`Usage: ${PLACE_LINE}`);
	}

	await place(placement, argv, process.cwd(), process.env, { focus });
}

/**
 * What `harness query` reads, and the words after it: `--file <path>`, a Pi session file that resolves against the cwd
 * of this process, `conversation:<id>`, or what `commandTarget` takes.
 */
function queryTarget(args: string[]) {
	const [first, value, ...rest] = args;

	if (first === "--file" && value) return { ref: { file: resolve(value) }, rest };
	const handle = first === undefined ? undefined : parseHandle(first);

	if (handle?.kind === "conversation") return { ref: { conversation: handle.id }, rest: args.slice(1) };
	const target = commandTarget(args);

	return { ref: targetRef(target.target), rest: target.rest };
}

/**
 * Prints the answer of the query model to a question about a conversation of the host, by handle, `agent`,
 * `conversation:<id>` or `--conversation <id>`, or about a Pi session file of the host directory with `--file <path>`.
 */
async function queryCommand(args: string[], host: string | undefined): Promise<void> {
	const { ref, rest } = queryTarget(args);
	const question = rest.join(" ").trim();

	if (question === "") usage();
	const { text } = await runQuery(ref, question, cliScope(host));

	process.stdout.write(text);
}

/** Stops a child, or the child of the conversation `<id>` with `--conversation <id>`, and the children it spawned. */
async function stopCommand(args: string[], host: string | undefined): Promise<void> {
	const { target, rest } = commandTarget(args);

	if (rest.length > 0) usage();
	const { text } = await runStop(targetRef(target), cliScope(host));

	process.stdout.write(text);
}

/** Opens the agent of the host `name`, which is `main` or a host, in Pi in this terminal. */
async function agentCommand(name: string, host: string | undefined): Promise<void> {
	if (host !== undefined) fail(`harness ${name} takes no --host`);
	const target: MirrorTarget = { host: name, target: { kind: "agent" } };

	await checkTarget(target);
	runPi(target);
}

/** The `PATH` without the `node_modules/.bin` folders that npm adds: pi-coding-agent there has its own `pi`. */
function userPath(): string {
	return (process.env.PATH ?? "")
		.split(delimiter)
		.filter((entry) => !entry.endsWith(join("node_modules", ".bin")))
		.join(delimiter);
}

/**
 * Sends a first watch of `target` and gives its child. It starts the host when none runs, and fails for an unknown
 * child, an unknown conversation and a host agent without a model, before anything opens.
 */
async function checkTarget(target: MirrorTarget): Promise<ChildInfo> {
	const { host } = target;
	const { child } = await request({ type: "watch", ...targetRef(target.target) }, { start: true, host });

	return child;
}

/** Runs Pi in this terminal with a mirror session of `target` (see the Pi extension), and exits with its code. */
function runPi(target: MirrorTarget): void {
	const result = spawnSync("pi", piArgs(target), {
		stdio: "inherit",
		env: { ...process.env, PATH: userPath() },
	});

	if (result.error !== undefined && "code" in result.error && result.error.code === "ENOENT") {
		fail("pi is not on PATH. Install Pi to open the agent");
	}

	if (result.error !== undefined) throw result.error;
	process.exitCode = result.status ?? 1;
}

/**
 * Serves `<folder>` on the web server of the host for the caller of this process, `PI_SESSION_ID`, and prints its link on
 * each address of the server. `--parley <slug>` gives the folder the label `parley:<slug>`. `--stop <folder>` stops the
 * serve of the folder and prints nothing. It starts the host when none runs.
 */
async function serveCommand(args: string[], host: string | undefined): Promise<void> {
	const caller = cliCaller(process.env);

	const stop = args[0] === "--stop";
	const parley = args[0] === "--parley" ? valueAfter(args, 0, "--parley") : undefined;
	let rest = args;

	if (stop) rest = args.slice(1);
	else if (parley !== undefined) rest = args.slice(2);
	const [folder] = rest;

	if (folder === undefined || rest.length !== 1 || folder.startsWith("-")) usage();

	if (stop) {
		if ((await request({ type: "unserve", caller, dir: resolve(folder) }, { start: true, host })) === undefined) {
			fail("The harness host is not running");
		}

		return;
	}

	const serve = { type: "serve" as const, caller, dir: resolve(folder) };
	const reply = await request(parley === undefined ? serve : { ...serve, serves: { parley } }, { start: true, host });

	if (reply === undefined) fail("The harness host is not running");

	for (const url of reply.urls) process.stdout.write(`${url}\n`);
}

function versionCommand(args: string[], host: string | undefined): void {
	if (host !== undefined || args.length !== 0) usage();

	const json: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	process.stdout.write(`${Value.Parse(Type.Object({ version: Type.String() }), json).version}\n`);
}

/**
 * The scope of a tool call of the CLI, to the host `host`. The caller is `PI_SESSION_ID`, or `cli` outside Pi. The
 * host gives a spawn the `subagentModel` and `subagentThinkingLevel` of Pi's global settings, else `PI_PROVIDER`,
 * `PI_MODEL` and `PI_REASONING_LEVEL`.
 */
function cliScope(host: string | undefined): ToolScope {
	return {
		caller: cliCaller(process.env),
		callKey: randomUUID(),
		provider: process.env[PI_PROVIDER],
		model: process.env[PI_MODEL],
		thinking: process.env[PI_REASONING_LEVEL] || "medium",
		cwd: process.cwd(),
		send: (message, signal) => request(message, { start: true, signal, host }),
		signal: undefined,
	};
}

/** A command that runs as a call of the `subagent` tool. */
function toolCommand(lines: readonly string[], parse: (args: string[]) => ToolArgs): Command {
	return {
		usage: lines,
		async run(args, host) {
			const { text } = await runTool(parse(args), cliScope(host));

			process.stdout.write(text);
		},
	};
}

/** The commands of the CLI, in the order of the usage. */
const COMMANDS: ReadonlyMap<string, Command> = new Map(
	Object.entries({
		spawn: toolCommand(
			[
				"  harness spawn [--name <name>] [--provider <provider>] [--model <model>] [--thinking <level>]",
				"    [--cwd <dir>] [--tools <names>] [--parley <slug> | --item <id>] (--prompt <text> | --file <path>)...",
			],
			spawnArgs,
		),
		status: toolCommand(["  harness status <handle>"], (args) => handleArgs("status", args)),
		rename: toolCommand(["  harness rename <handle> <name>"], renameArgs),
		send: toolCommand(["  harness send <handle> [--follow-up] <message>"], sendArgs),
		wait: toolCommand(["  harness wait <handle> [--timeout <seconds>]"], waitArgs),
		stop: { usage: ["  harness stop (<handle> | --conversation <id>)"], run: stopCommand },
		list: toolCommand(["  harness list"], listArgs),
		query: {
			usage: ["  harness query (<handle> | --conversation <id> | --file <path>) <question>"],
			run: queryCommand,
		},
		tree: { usage: ["  harness tree [--json]"], run: treeCommand },
		todo: {
			usage: [
				"  harness todo [list | add <text> | set <id> <state> [--text <text>] | sort]",
				"    [--handle <handle> | --conversation <id> | --task <key>]",
			],
			run: todoCommand,
		},
		attach: {
			usage: ["  harness attach (<handle> | --conversation <id>) [--side]"],
			run: attachCommand,
		},
		place: { usage: [`  ${PLACE_LINE}`], run: placeCommand },
		serve: {
			usage: ["  harness serve [--parley <slug>] <folder>", "  harness serve --stop <folder>"],
			run: serveCommand,
		},
		host: { usage: [], run: (args, host) => hostCommand(args, checkHost(host ?? MAIN_HOST)) },
		create: { usage: ["  harness create <name> --cwd <dir>"], run: createCommand },
		hosts: { usage: ["  harness hosts"], run: hostsCommand },
		"--version": { usage: ["  harness --version"], run: versionCommand },
	} satisfies Record<CommandName | "--version", Command>),
);

/**
 * Runs a command of the table, or opens the agent of a host named alone. Any other word gives the usage.
 */
async function main(): Promise<void> {
	const all = process.argv.slice(2);
	// Only before the command, so a message or a prompt can contain the word.
	let host: string | undefined;

	if (all[0] === "--project") fail("harness takes --host <name>, not --project");

	if (all[0] === "--host") {
		host = valueAfter(all, 0, "--host");
		all.splice(0, 2);
	}

	const [command, ...args] = all;
	const known = command === undefined ? undefined : COMMANDS.get(command);

	if (known !== undefined) return known.run(args, host);

	if (command !== undefined && args.length === 0 && (command === MAIN_HOST || Object.hasOwn(readHosts(), command))) {
		return agentCommand(command, host);
	}

	usage();
}

main().catch((cause: unknown) => {
	process.stderr.write(`${errorMessage(cause)}\n`);
	process.exitCode = 1;
});
