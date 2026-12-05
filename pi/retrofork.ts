/**
 * `/retrofork [<prompt>]`: forks this session into a new Pi in a pane beside it, where the retro skill runs, with the
 * prompt as its focus. The focus stays in this pane.
 */
import { existsSync, statSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Harness } from "./index.ts";

/** What `/retrofork` uses of the harness: the placement of the pane, and the protocol for the text of an error. */
type RetroforkHarness = Pick<Harness, "multiplexer" | "protocol">;

/** The message that starts the retro in the fork. */
const RETRO = "/skill:retro";

/** Registers `/retrofork`. */
export function registerRetrofork(pi: ExtensionAPI, harness: RetroforkHarness): void {
	pi.registerCommand("retrofork", {
		description: "Fork this session into a pane beside it and run the retro there, with an optional focus",
		handler: async (args, ctx) => retrofork(args, ctx, harness),
	});
}

async function retrofork(args: string, ctx: ExtensionContext, harness: RetroforkHarness): Promise<void> {
	const file = ctx.sessionManager.getSessionFile();

	// Pi writes the session file only after the first message, and `pi --fork` fails on a missing file.
	if (file === undefined || !existsSync(file)) {
		ctx.ui.notify("/retrofork needs a saved session: send a message first", "error");

		return;
	}

	const prompt = args.trim();
	const message = prompt === "" ? RETRO : `${RETRO} ${prompt}`;
	const prefix = harness.multiplexer.envPrefix(["PI_CODING_AGENT_DIR"], process.env);
	const argv = [...prefix, ...piCommand(), "--fork", file, message];

	try {
		await harness.multiplexer.place("side", argv, ctx.cwd, process.env);
	} catch (error) {
		ctx.ui.notify(`/retrofork: ${harness.protocol.errorMessage(error)}`, "error");
	}
}

/**
 * The words that start this Pi: its Node and its script, or its binary alone when Pi runs without a script. Before them,
 * the `envPrefix` of `PI_CODING_AGENT_DIR` lets the fork find the same sessions and settings.
 */
function piCommand(): string[] {
	const script = process.argv[1];

	return script !== undefined && isFile(script) ? [process.execPath, script] : [process.execPath];
}

function isFile(path: string): boolean {
	return existsSync(path) && statSync(path).isFile();
}
