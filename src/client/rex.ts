/**
 * The Rex adapter of a placement: it opens a window with the `rex` command, beside the Rex block of this process,
 * `REX_BLOCK`. The window closes when its program ends. The focus moves to the window only when the caller asks.
 */
import { runCommand } from "./command.ts";
import type { Multiplexer, Placement } from "./multiplexer.ts";

/**
 * The words of `rex` that open `argv` in `cwd`, and move the focus to it when `focus` is true. `side` splits the block
 * `block`: `rex split` anchors on the focused block, so it needs `-b`. `tab` opens a new window in the session that
 * holds `REX_BLOCK`.
 */
function rexArgs(placement: Placement, block: string, argv: readonly string[], cwd: string, focus: boolean): string[] {
	const where = placement === "side" ? ["split", "-b", block] : ["run"];

	return [...where, `--focus=${focus}`, "-c", cwd, "--", ...argv];
}

/** The Rex multiplexer of `env`, or `undefined` when `REX_BLOCK` is not set or empty. */
export function rexMultiplexer(env: NodeJS.ProcessEnv): Multiplexer | undefined {
	const block = env.REX_BLOCK;

	if (!block) return undefined;

	return {
		name: "rex",
		async place(placement, argv, cwd, focus) {
			await runCommand("rex", rexArgs(placement, block, argv, cwd, focus), cwd, env);
		},
	};
}
