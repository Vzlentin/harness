import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { registerRetrofork } from "../pi/retrofork.ts";
import { envPrefix } from "../src/client/multiplexer.ts";
import * as protocol from "../src/protocol/index.ts";
import { root, setUp, tearDown } from "./helpers.ts";

type Note = { message: string; type: string | undefined };

beforeEach(async () => {
	await setUp();
});

afterEach(async () => {
	await tearDown();
});

/**
 * Runs `/retrofork <args>` in a session whose file is `file`, with a placement that fails with `fail` when it is set.
 * It gives the calls of the placement and the notifications.
 */
async function retrofork(
	args: string,
	file: string | undefined,
	fail?: string,
): Promise<{ calls: unknown[][]; notes: Note[] }> {
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	const calls: unknown[][] = [];
	const notes: Note[] = [];

	const pi: Pick<ExtensionAPI, "registerCommand"> = {
		registerCommand: (name, options) => {
			if (name === "retrofork") command = options;
		},
	};

	const multiplexer = {
		envPrefix,
		place: async (...call: unknown[]) => {
			calls.push(call);

			if (fail !== undefined) throw new Error(fail);
		},
	};

	const ctx = {
		cwd: root,
		sessionManager: { getSessionFile: () => file },
		ui: { notify: (message: string, type?: string) => notes.push({ message, type }) },
	};

	// SAFETY: /retrofork uses only these functions of Pi, of the context and of the harness. The protocol comes from
	// `src/` in place of `dist/`, whose types differ for the type check, so the harness goes as `never`.
	registerRetrofork(pi as ExtensionAPI, { multiplexer, protocol } as never);

	if (command === undefined) throw new Error("no /retrofork command");
	// SAFETY: /retrofork reads only these fields of the context.
	await command.handler(args, ctx as never);

	return { calls, notes };
}

describe("/retrofork", () => {
	it("forks the session file into this Pi beside the session, with the retro and the prompt as one message", async () => {
		const file = join(root, "session.jsonl");
		await writeFile(file, "{}\n");
		const pi = ["env", `PI_CODING_AGENT_DIR=${join(root, "agent")}`, process.execPath, process.argv[1]];

		const focused = await retrofork("  what slowed us down  ", file);
		expect(focused.calls).toEqual([
			["side", [...pi, "--fork", file, "/skill:retro what slowed us down"], root, process.env],
		]);
		expect(focused.notes).toEqual([]);

		const plain = await retrofork("", file);
		expect(plain.calls).toEqual([["side", [...pi, "--fork", file, "/skill:retro"], root, process.env]]);
	});

	it("gives no env prefix when PI_CODING_AGENT_DIR is not set", async () => {
		const file = join(root, "session.jsonl");
		await writeFile(file, "{}\n");
		delete process.env.PI_CODING_AGENT_DIR;

		const { calls } = await retrofork("", file);
		expect(calls[0]?.[1]).toEqual([process.execPath, process.argv[1], "--fork", file, "/skill:retro"]);
	});

	it("opens nothing for a session with no file on disk", async () => {
		const missing = "/retrofork needs a saved session: send a message first";

		for (const file of [undefined, join(root, "unsaved.jsonl")]) {
			const { calls, notes } = await retrofork("", file);
			expect(calls).toEqual([]);
			expect(notes).toEqual([{ message: missing, type: "error" }]);
		}
	});

	it("shows the error of a placement that fails", async () => {
		const file = join(root, "session.jsonl");
		await writeFile(file, "{}\n");

		const { notes } = await retrofork("", file, "No multiplexer is known: set MULTIPLEXER");
		expect(notes).toEqual([{ message: "/retrofork: No multiplexer is known: set MULTIPLEXER", type: "error" }]);
	});
});
