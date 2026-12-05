/**
 * Sideprompt, the shortcut `ctrl+shift+g`: it opens the editor of the user on the prompt in a pane beside Pi, and moves
 * the focus there. Pi keeps the prompt and clears the box. When the editor exits with 0, the edited text goes in the
 * box. When the editor fails or the pane closes, the kept prompt goes back in the box. A second `ctrl+shift+g` while
 * the pane is open puts the kept prompt back and ends the wait, so a pane that wrote no code, such as one killed with
 * `kill -9`, does not hold the prompt.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Harness } from "./index.ts";

/** What sideprompt uses of the harness: the placement of the pane, and the protocol for the text of an error. */
type SidepromptHarness = Pick<Harness, "multiplexer" | "protocol">;

/** The error of a read of a file that does not exist yet. */
const NotFound = Type.Object({ code: Type.Literal("ENOENT") });

/** The time between two reads of the status file, in milliseconds. */
const POLL_MS = 150;

/**
 * The script of the pane: `$1` is the prompt file and `$2` the status file. It runs the editor on the prompt, then
 * writes its exit code to the status file. A hang-up, such as a closed pane, or a stop writes 129 or 143. It writes a
 * temporary file, then renames it, so Pi never reads a part of the code.
 */
const WRAPPER = `finish() { printf '%s\\n' "$1" > "$STATUS.tmp"; mv "$STATUS.tmp" "$STATUS"; exit "$1"; }
STATUS=$2
trap 'finish 129' HUP
trap 'finish 143' TERM
\${VISUAL:-\${EDITOR:-vi}} "$1"
finish $?`;

/** Registers the shortcut `ctrl+shift+g`. */
export function registerSideprompt(pi: ExtensionAPI, harness: SidepromptHarness): void {
	// The edit that is open: aborting it ends its wait and puts the kept prompt back.
	let edit: AbortController | undefined;
	let shutdown = new AbortController();

	pi.on("session_shutdown", () => {
		shutdown.abort();
		shutdown = new AbortController();
	});

	pi.registerShortcut("ctrl+shift+g", {
		description: "Edit the prompt in $EDITOR in a pane beside Pi",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("Sideprompt requires interactive mode", "error");

				return;
			}

			if (edit !== undefined) {
				edit.abort();

				return;
			}

			const current = new AbortController();
			edit = current;

			try {
				await sideprompt(ctx, harness, shutdown.signal, current.signal);
			} finally {
				if (edit === current) edit = undefined;
			}
		},
	});
}

async function sideprompt(
	ctx: ExtensionContext,
	harness: SidepromptHarness,
	shutdown: AbortSignal,
	reclaim: AbortSignal,
): Promise<void> {
	const stash = ctx.ui.getEditorText();
	const dir = await mkdtemp(join(tmpdir(), "pi-sideprompt-"));
	const promptFile = join(dir, "prompt.md");
	const statusFile = join(dir, "status");

	try {
		await writeFile(promptFile, stash);
		ctx.ui.setEditorText("");

		let code: string | undefined;

		try {
			const argv = wrapperArgv(harness, promptFile, statusFile);
			await harness.multiplexer.place("side", argv, ctx.cwd, process.env, { focus: true });
			code = await waitForStatus(statusFile, AbortSignal.any([shutdown, reclaim]));
		} catch (error) {
			ctx.ui.setEditorText(stash);
			ctx.ui.notify(`Sideprompt: ${harness.protocol.errorMessage(error)}`, "error");

			return;
		}

		// After the end of the session, its context is stale, so the box does not change.
		if (shutdown.aborted) return;

		if (code === undefined) {
			ctx.ui.setEditorText(stash);
			ctx.ui.notify("Sideprompt ended: the prompt did not change", "warning");

			return;
		}

		if (code !== "0") {
			ctx.ui.setEditorText(stash);
			ctx.ui.notify(`The editor exited with ${code}: the prompt did not change`, "warning");

			return;
		}

		ctx.ui.setEditorText((await readFile(promptFile, "utf8")).replace(/\n$/u, ""));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** The argv of the pane: the wrapper with the prompt and status files, after the `envPrefix` of `VISUAL` and `EDITOR`. */
function wrapperArgv(harness: SidepromptHarness, promptFile: string, statusFile: string): string[] {
	const prefix = harness.multiplexer.envPrefix(["VISUAL", "EDITOR"], process.env);

	return [...prefix, "sh", "-c", WRAPPER, "sideprompt", promptFile, statusFile];
}

/**
 * The exit code that the wrapper wrote to `file`, or `undefined` when `signal` aborts the wait first. It rejects when
 * the file cannot be read for a reason other than its absence.
 */
async function waitForStatus(file: string, signal: AbortSignal): Promise<string | undefined> {
	try {
		for (;;) {
			const code = await readStatus(file);

			if (code !== undefined) return code;
			await sleep(POLL_MS, undefined, { signal });
		}
	} catch (error) {
		if (signal.aborted) return undefined;
		throw error;
	}
}

/** The code in the status file `file`, or `undefined` when the wrapper did not write it yet. */
async function readStatus(file: string): Promise<string | undefined> {
	try {
		return (await readFile(file, "utf8")).trim();
	} catch (error) {
		if (Value.Check(NotFound, error)) return undefined;
		throw error;
	}
}
