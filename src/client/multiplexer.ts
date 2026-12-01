/**
 * A placement opens a window for a program: `side`, a new pane beside the terminal of the caller, or `tab`, a new tab
 * next to it. This module finds the multiplexer of an environment, places a window with it, and opens a target in Pi
 * that way.
 */
import { type Static, Type } from "typebox";
import { resolveHost } from "../protocol/hosts.ts";
import { cliPath } from "../protocol/paths.ts";
import type { ChildInfo } from "../protocol/requests.ts";
import { runCommand } from "./command.ts";
import { hcMultiplexer } from "./hc.ts";
import { harnessArgs, type MirrorTarget } from "./mirror.ts";
import { rexMultiplexer } from "./rex.ts";

/** Where a window opens: in a new pane beside the terminal of the caller, or in a new tab next to it. */
export const Placement = Type.Union([Type.Literal("side"), Type.Literal("tab")]);

export type Placement = Static<typeof Placement>;

/**
 * A multiplexer: its name, and how it places a window. `place` runs `argv` in `cwd`, and rejects with one line when the
 * window does not open.
 */
export type Multiplexer = {
	readonly name: string;
	place(placement: Placement, argv: readonly string[], cwd: string): Promise<void>;
};

/** The error of a placement when no multiplexer is known. */
export const NO_MULTIPLEXER = "No multiplexer is known: set MULTIPLEXER";

/**
 * The multiplexer that the command of `MULTIPLEXER` in `env` gives, or `undefined` when it has no word. The command is
 * the words of `MULTIPLEXER`, split on spaces, then the placement, `--` and the argv.
 */
function commandMultiplexer(env: NodeJS.ProcessEnv): Multiplexer | undefined {
	const name = env.MULTIPLEXER ?? "";
	const [file, ...words] = name.split(/\s+/u).filter((word) => word !== "");

	if (file === undefined) return undefined;

	return {
		name,
		async place(placement, argv, cwd) {
			await runCommand(file, [...words, placement, "--", ...argv], cwd, env, (error) =>
				Number.isInteger(error.code) ? `${name} exited with ${error.code}` : error.message,
			);
		},
	};
}

/** The multiplexer of `env`: the command of `MULTIPLEXER`, then Rex, then hc. An empty variable counts as unset. */
function multiplexerOf(env: NodeJS.ProcessEnv): Multiplexer | undefined {
	return commandMultiplexer(env) ?? rexMultiplexer(env) ?? hcMultiplexer(env);
}

/** The name of the multiplexer of `env`, or `undefined` when none is known. */
export function whichMultiplexer(env: NodeJS.ProcessEnv): string | undefined {
	return multiplexerOf(env)?.name;
}

/**
 * Places `argv` at `placement` with the multiplexer of `env`, in the directory `cwd`, with the environment `env`. It
 * rejects with one line when the window does not open, and with `NO_MULTIPLEXER` when no multiplexer is known.
 */
export async function place(
	placement: Placement,
	argv: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	const multiplexer = multiplexerOf(env);

	if (multiplexer === undefined) throw new Error(NO_MULTIPLEXER);
	await multiplexer.place(placement, argv, cwd);
}

/**
 * The words of the command that opens `target` in Pi, with this Node and this package's CLI, so it does not need the
 * CLI on PATH. No multiplexer gives the program the environment of the caller for sure, so the command starts with
 * `env` and the `XDG_STATE_HOME` and `XDG_CONFIG_HOME` of `env`, when they are set.
 */
function openCommand(target: MirrorTarget, env: NodeJS.ProcessEnv): string[] {
	// The program must find the same state and hosts as `statePaths()` in paths.ts and `hostsPath()` in hosts.ts.
	const assignments = ["XDG_STATE_HOME", "XDG_CONFIG_HOME"].flatMap((name) => {
		const value = env[name];

		return value ? [`${name}=${value}`] : [];
	});

	const prefix = assignments.length > 0 ? ["env", ...assignments] : [];

	return [...prefix, process.execPath, cliPath(), ...harnessArgs(target)];
}

/**
 * Opens `target` in Pi at `placement`, on the host of `env` and this process's cwd, in the directory `child.cwd`, as
 * `place` does. For a conversation, `ChildInfo` gives the same ID in `handle` and in `conversation`.
 */
export function openInPi(
	child: ChildInfo,
	target: MirrorTarget["target"],
	placement: Placement,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	const host = resolveHost(env, process.cwd());

	return place(placement, openCommand({ host, target }, env), child.cwd, env);
}
