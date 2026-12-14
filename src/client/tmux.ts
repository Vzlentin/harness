/**
 * The tmux adapter of a placement: it opens a window with the `tmux` command, anchored on `TMUX_PANE` when set. The
 * window closes when its program ends. The focus moves to the window only when the caller asks.
 */
import { runCommand } from "./command.ts";
import type { Multiplexer, Placement } from "./multiplexer.ts";

/**
 * The words of `tmux` that open `argv` in `cwd` and move the focus only when `focus` is true. `side` anchors on `pane`
 * when set (`tmux new-window` rejects a pane target and uses `TMUX_PANE` from the environment instead). A single-word
 * `argv` is wrapped with `env --` because tmux passes one command word to `sh -c`.
 */
function tmuxArgs(
	placement: Placement,
	pane: string | undefined,
	argv: readonly string[],
	cwd: string,
	focus: boolean,
): string[] {
	const where = placement === "side" ? ["split-window", "-h"] : ["new-window"];
	const detach = focus ? [] : ["-d"];
	const target = placement === "side" && pane ? ["-t", pane] : [];
	const command = argv.length === 1 ? ["env", "--", ...argv] : argv;

	return [...where, ...detach, ...target, "-c", cwd, "--", ...command];
}

/** The tmux multiplexer of `env`, or `undefined` when `TMUX` is not set or empty. */
export function tmuxMultiplexer(env: NodeJS.ProcessEnv): Multiplexer | undefined {
	if (!env.TMUX) return undefined;
	const pane = env.TMUX_PANE || undefined;

	return {
		name: "tmux",
		async place(placement, argv, cwd, focus) {
			await runCommand("tmux", tmuxArgs(placement, pane, argv, cwd, focus), cwd, env);
		},
	};
}
