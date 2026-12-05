/**
 * Sideprompt, the shortcut `ctrl+shift+g`: it opens the editor of the user on the prompt in a pane beside Pi, and moves
 * the focus there. Pi keeps the prompt and clears the box. When the editor exits with 0, the edited text goes in the
 * box. When the editor fails or the pane closes, the kept prompt goes back in the box. A second `ctrl+shift+g` while
 * the pane is open opens no pane: it ends the wait and puts the kept prompt back, so a pane that wrote no code, such as
 * one killed with `kill -9`, does not hold the prompt. The files stay for an editor that is still open.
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

/** Why an edit ended before its pane: a second `ctrl+shift+g` gives the kept prompt back, the end of the session leaves the box. */
type End = "reclaim" | "shutdown";

/** The edit that is open: the controller that stops its wait, and why it was stopped. */
type Edit = { controller: AbortController; end?: End };

/** The end of an edit: the edited text, the notice to show when the prompt did not change, or a stop before the pane. */
type Outcome = { text: string } | { notice: string; level: "warning" | "error" } | { end: End };

/** Records why `edit` ends, and stops its wait. */
function stop(edit: Edit, end: End): void {
	edit.end = end;
	edit.controller.abort();
}

/** Registers the shortcut `ctrl+shift+g`. */
export function registerSideprompt(pi: ExtensionAPI, harness: SidepromptHarness): void {
	// The edit that is open. A second `ctrl+shift+g` and the end of the session stop it.
	let open: Edit | undefined;

	pi.on("session_shutdown", () => {
		if (open !== undefined) stop(open, "shutdown");
	});

	pi.registerShortcut("ctrl+shift+g", {
		description: "Edit the prompt in $EDITOR in a pane beside Pi",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("Sideprompt requires interactive mode", "error");

				return;
			}

			if (open !== undefined) {
				stop(open, "reclaim");

				return;
			}

			const current: Edit = { controller: new AbortController() };
			open = current;

			try {
				await sideprompt(ctx, harness, current);
			} finally {
				if (open === current) open = undefined;
			}
		},
	});
}

async function sideprompt(ctx: ExtensionContext, harness: SidepromptHarness, edit: Edit): Promise<void> {
	const stash = ctx.ui.getEditorText();
	const dir = await mkdtemp(join(tmpdir(), "pi-sideprompt-"));
	const outcome = await editInPane(ctx, harness, dir, stash, edit);

	// After a reclaim, the editor of the pane can still be open, so its files stay. Every other end removes them.
	if ("end" in outcome && outcome.end === "reclaim") {
		ctx.ui.setEditorText(stash);
		ctx.ui.notify("Sideprompt ended: the prompt did not change", "warning");

		return;
	}

	await rm(dir, { recursive: true, force: true });

	// After the end of the session, its context is stale, so the box does not change.
	if ("end" in outcome) return;

	if ("text" in outcome) {
		ctx.ui.setEditorText(outcome.text);
	} else {
		ctx.ui.setEditorText(stash);
		ctx.ui.notify(outcome.notice, outcome.level);
	}
}

/**
 * Writes `stash` to the prompt file in `dir`, clears the box, places the pane, waits for its code and reads the text.
 * When `edit` is stopped, the outcome is its end, whatever the pane did.
 */
async function editInPane(
	ctx: ExtensionContext,
	harness: SidepromptHarness,
	dir: string,
	stash: string,
	edit: Edit,
): Promise<Outcome> {
	const promptFile = join(dir, "prompt.md");
	const statusFile = join(dir, "status");
	let outcome: Outcome;

	try {
		await writeFile(promptFile, stash);
		ctx.ui.setEditorText("");
		const argv = wrapperArgv(harness, promptFile, statusFile);
		await harness.multiplexer.place("side", argv, ctx.cwd, process.env, { focus: true });
		const code = await waitForStatus(statusFile, edit.controller.signal);

		outcome =
			code === "0"
				? { text: (await readFile(promptFile, "utf8")).replace(/\n$/u, "") }
				: { notice: `The editor exited with ${code}: the prompt did not change`, level: "warning" };
	} catch (error) {
		outcome = { notice: `Sideprompt: ${harness.protocol.errorMessage(error)}`, level: "error" };
	}

	return edit.end === undefined ? outcome : { end: edit.end };
}

/** The argv of the pane: the wrapper with the prompt and status files, after the `envPrefix` of `VISUAL` and `EDITOR`. */
function wrapperArgv(harness: SidepromptHarness, promptFile: string, statusFile: string): string[] {
	const prefix = harness.multiplexer.envPrefix(["VISUAL", "EDITOR"], process.env);

	return [...prefix, "sh", "-c", WRAPPER, "sideprompt", promptFile, statusFile];
}

/**
 * The exit code that the wrapper wrote to `file`. It rejects when `signal` aborts the wait, or when the file cannot be
 * read for a reason other than its absence.
 */
async function waitForStatus(file: string, signal: AbortSignal): Promise<string> {
	for (;;) {
		const code = await readStatus(file);

		if (code !== undefined) return code;
		await sleep(POLL_MS, undefined, { signal });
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
