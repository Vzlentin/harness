import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { registerSideprompt } from "../pi/sideprompt.ts";
import { envPrefix } from "../src/client/multiplexer.ts";
import * as protocol from "../src/protocol/index.ts";
import { root, setUp, tearDown } from "./helpers.ts";

type Note = { message: string; type: string | undefined };

/** The panes that the fake placement started, each a detached process group, as a pane of a terminal. */
const panes: ChildProcess[] = [];

beforeEach(async () => {
	await setUp();
	delete process.env.VISUAL;
});

afterEach(async () => {
	for (const pane of panes.splice(0)) if (pane.exitCode === null && pane.pid !== undefined) killGroup(pane.pid);
	await tearDown();
});

function killGroup(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
	try {
		process.kill(-pid, signal);
	} catch {
		// The group already ended.
	}
}

/** Makes the script `body` the `EDITOR` of Pi. The editor gets the prompt file as `$1`. */
async function editor(body: string): Promise<void> {
	const path = join(root, "editor");
	await writeFile(path, `#!/bin/sh\n${body}\n`);
	await chmod(path, 0o755);
	process.env.EDITOR = path;
}

/** A Pi with the editor text `text` in `mode`, and the registered sideprompt. */
function session(text: string, mode: ExtensionContext["mode"] = "tui", fail?: string) {
	let shortcut: Parameters<ExtensionAPI["registerShortcut"]>[1] | undefined;
	let shutdown: (() => void) | undefined;
	const texts: string[] = [];
	const notes: Note[] = [];
	const calls: unknown[][] = [];
	let editorText = text;

	const pi = {
		registerShortcut: (key: string, options: Parameters<ExtensionAPI["registerShortcut"]>[1]) => {
			if (key === "ctrl+shift+g") shortcut = options;
		},
		on: (event: string, handler: () => void) => {
			if (event === "session_shutdown") shutdown = handler;
		},
	};

	const multiplexer = {
		envPrefix,
		place: async (
			placement: string,
			argv: string[],
			cwd: string,
			env: NodeJS.ProcessEnv,
			options: { focus?: boolean },
		) => {
			calls.push([placement, cwd, options]);

			if (fail !== undefined) throw new Error(fail);
			const [file = "", ...args] = argv;
			panes.push(spawn(file, args, { cwd, env, detached: true, stdio: "ignore" }));
		},
	};

	const ctx = {
		mode,
		cwd: root,
		ui: {
			getEditorText: () => editorText,
			setEditorText: (value: string) => {
				editorText = value;
				texts.push(value);
			},
			notify: (message: string, type?: string) => notes.push({ message, type }),
		},
	};

	// SAFETY: sideprompt uses only these functions of Pi and of the harness. The protocol comes from `src/` in place of
	// `dist/`, whose types differ for the type check, so the harness goes as `never`.
	registerSideprompt(pi as never, { multiplexer, protocol } as never);

	if (shortcut === undefined) throw new Error("no ctrl+shift+g shortcut");
	const { handler } = shortcut;

	return {
		texts,
		notes,
		calls,
		// SAFETY: sideprompt reads only these fields of the context.
		press: () => handler(ctx as never),
		shutdown: () => shutdown?.(),
	};
}

/** Waits until `path` exists. */
async function until(path: string): Promise<void> {
	for (let i = 0; i < 200 && !existsSync(path); i++) await sleep(25);

	if (!existsSync(path)) throw new Error(`no ${path}`);
}

describe("sideprompt", { timeout: 30_000 }, () => {
	it("clears the box, edits the prompt in a pane beside Pi with the focus, and puts the saved text in the box", async () => {
		await editor(`printf '%s and more\\n' "$(cat "$1")" > "$1"`);
		const pi = session("draft");

		await pi.press();
		expect(pi.calls).toEqual([["side", root, { focus: true }]]);
		expect(pi.texts).toEqual(["", "draft and more"]);
		expect(pi.notes).toEqual([]);
	});

	it("puts the kept prompt back when the editor fails", async () => {
		await editor("exit 3");
		const pi = session("draft");

		await pi.press();
		expect(pi.texts).toEqual(["", "draft"]);
		expect(pi.notes).toEqual([{ message: "The editor exited with 3: the prompt did not change", type: "warning" }]);
	});

	it("puts the kept prompt back when the pane hangs up", async () => {
		const started = join(root, "started");
		await editor(`touch "${started}"; sleep 30`);
		const pi = session("draft");

		const pressed = pi.press();
		await until(started);
		const pid = panes[0]?.pid;

		if (pid === undefined) throw new Error("no pane");
		killGroup(pid, "SIGHUP");
		await pressed;
		expect(pi.texts).toEqual(["", "draft"]);
		expect(pi.notes).toEqual([{ message: "The editor exited with 129: the prompt did not change", type: "warning" }]);
	});

	it("puts the kept prompt back and shows the error when the pane does not open", async () => {
		const pi = session("draft", "tui", "no room");

		await pi.press();
		expect(pi.texts).toEqual(["", "draft"]);
		expect(pi.notes).toEqual([{ message: "Sideprompt: no room", type: "error" }]);
	});

	it("puts the kept prompt back and shows the error when the status file cannot be read", async () => {
		await editor(`mkdir "$(dirname "$1")/status"; sleep 30`);
		const pi = session("draft");

		await pi.press();
		expect(pi.texts).toEqual(["", "draft"]);
		expect(pi.notes).toEqual([{ message: expect.stringContaining("Sideprompt: EISDIR"), type: "error" }]);
	});

	it("stops the wait at the end of the session and leaves the box", async () => {
		const started = join(root, "started");
		await editor(`touch "${started}"; sleep 30`);
		const pi = session("draft");

		const pressed = pi.press();
		await until(started);
		pi.shutdown();
		await pressed;
		expect(pi.texts).toEqual([""]);
	});

	it("puts the kept prompt back at a second press, and keeps the file of the open editor", async () => {
		const started = join(root, "started");
		const release = join(root, "release");
		const saved = join(root, "saved");
		// The editor waits, then saves, as a person who edits on after the second press.
		await editor(
			`touch "${started}"; while [ ! -e "${release}" ]; do sleep 0.05; done; printf 'late\\n' > "$1" && touch "${saved}"`,
		);
		const pi = session("draft");

		const pressed = pi.press();
		await until(started);
		await pi.press();
		await pressed;
		expect(pi.calls).toHaveLength(1);
		expect(pi.texts).toEqual(["", "draft"]);
		expect(pi.notes).toEqual([{ message: "Sideprompt ended: the prompt did not change", type: "warning" }]);

		// The open editor can still save its file, and Pi does not read it.
		await writeFile(release, "");
		await until(saved);
		expect(pi.texts).toEqual(["", "draft"]);

		// The next press opens a new pane.
		await editor(`printf 'again\\n' > "$1"`);
		await pi.press();
		expect(pi.calls).toHaveLength(2);
		expect(pi.texts).toEqual(["", "draft", "", "again"]);
	});

	it("opens only in interactive mode", async () => {
		const print = session("draft", "print");
		await print.press();
		expect(print.calls).toEqual([]);
		expect(print.notes).toEqual([{ message: "Sideprompt requires interactive mode", type: "error" }]);
	});
});
