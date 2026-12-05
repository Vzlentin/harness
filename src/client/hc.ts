/**
 * The hc adapter of a placement: it opens a window in herdr-app with a new background hc terminal. The `herdr.space`
 * and `herdr.tab` labels of the hc terminal of this process, `HC_TERMINAL_ID`, tell herdr-app where to show it. The
 * terminal goes when its program ends, so its pane closes. hc has no way to move the focus, so the focus never moves.
 */
import { Type } from "typebox";
import { Value } from "typebox/value";
import { runCommand } from "./command.ts";
import type { Multiplexer, Placement } from "./multiplexer.ts";

/** The label that puts an hc terminal in a space of herdr-app. Without a tab label, herdr-app opens a new tab there. */
const SPACE_LABEL = "herdr.space";

/** The label that puts an hc terminal in a tab of herdr-app, to the right of the last pane of that tab. */
const TAB_LABEL = "herdr.tab";

/** The labels of the hc terminal of the caller that each placement copies. */
const PLACEMENT_LABELS: Readonly<Record<Placement, readonly string[]>> = {
	side: [SPACE_LABEL, TAB_LABEL],
	tab: [SPACE_LABEL],
};

/** The part of the output of `hc get --json` that has the labels of the terminal. */
const TerminalLabels = Type.Object({ labels: Type.Record(Type.String(), Type.String()) });

/**
 * The labels `names` of the hc terminal `id`, with their values, in the order of `names`. It rejects when that
 * terminal does not have one of `names`, or has it empty.
 */
async function terminalLabels(
	id: string,
	names: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<[string, string][]> {
	const output = await runCommand("hc", ["get", "--json", id], cwd, env);

	let terminal: unknown;

	try {
		terminal = JSON.parse(output);
	} catch {
		terminal = undefined;
	}

	if (!Value.Check(TerminalLabels, terminal)) throw new Error(`hc get gave no labels: ${output.trim()}`);
	const { labels } = terminal;

	return names.map((name) => {
		const value = labels[name];

		if (!value) throw new Error(`The hc terminal ${id} has no ${name} label`);

		return [name, value];
	});
}

/** The hc multiplexer of `env`, or `undefined` when `HC_TERMINAL_ID` is not set or empty. */
export function hcMultiplexer(env: NodeJS.ProcessEnv): Multiplexer | undefined {
	const id = env.HC_TERMINAL_ID;

	if (!id) return undefined;

	return {
		name: "hc",
		async place(placement, argv, cwd) {
			const labels = await terminalLabels(id, PLACEMENT_LABELS[placement], cwd, env);
			const flags = labels.flatMap(([label, value]) => ["--label", `${label}=${value}`]);

			await runCommand("hc", ["run", "--bg", "--rm", "--no-parent", "--cwd", cwd, ...flags, "--", ...argv], cwd, env);
		},
	};
}
