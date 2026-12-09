import { existsSync, realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { cli, fakeMultiplexer, logLines, MARK, root, setUp, tearDown } from "./helpers.ts";

const USAGE = "Usage: harness place (side | tab) [--focus] -- <argv...>\n";

/** Whether a command made the state directory of harness, as a host start does. */
function stateMade(): boolean {
	return existsSync(join(root, "state", "harness"));
}

describe("place", { timeout: 30_000 }, () => {
	let cwd: string;

	beforeEach(async () => {
		await setUp();
		cwd = realpathSync(await mkdtemp(join(root, "cwd-")));
	});

	afterEach(tearDown);

	it("places the argv at side or tab, in the cwd, with the environment, and moves the focus only with --focus", async () => {
		const mux = await fakeMultiplexer();

		for (const args of [
			["side", "--", "echo", "a b"],
			["tab", "--", "pi"],
			["side", "--focus", "--", "vi", "--", "x"],
		]) {
			expect(await cli(["place", ...args], mux.env, cwd)).toEqual({ code: 0, stdout: "", stderr: "" });
			expect(stateMade()).toBe(false);
		}

		expect(logLines(mux.log)).toEqual([
			`${cwd} | side -- echo a b | MARK=${MARK}`,
			`${cwd} | tab -- pi | MARK=${MARK}`,
			`${cwd} | side --focus -- vi -- x | MARK=${MARK}`,
		]);
	});

	it("exits with 1 and the line of the multiplexer when the window does not open", async () => {
		const mux = await fakeMultiplexer("no pane here", 3);

		expect(await cli(["place", "tab", "--", "pi"], mux.env, cwd)).toEqual({
			code: 1,
			stdout: "",
			stderr: "no pane here\n",
		});
		expect(logLines(mux.log)).toEqual([`${cwd} | tab -- pi | MARK=${MARK}`]);
		expect(stateMade()).toBe(false);
	});

	it("exits with 1 when no multiplexer is known", async () => {
		expect(await cli(["place", "side", "--", "pi"], {}, cwd)).toEqual({
			code: 1,
			stdout: "",
			stderr: "No multiplexer is known: set MULTIPLEXER\n",
		});
		expect(stateMade()).toBe(false);
	});

	it("prints one usage line for a wrong call and places nothing", async () => {
		const mux = await fakeMultiplexer();

		for (const args of [
			["place"],
			["place", "which"],
			["place", "up", "--", "pi"],
			["place", "side", "pi"],
			["place", "side", "--"],
			["place", "side", "--focus"],
			["place", "--focus", "side", "--", "pi"],
			["place", "side", "--focus", "--focus", "--", "pi"],
			["--host", "main", "place", "side", "--", "pi"],
		]) {
			expect(await cli(args, mux.env, cwd)).toEqual({ code: 1, stdout: "", stderr: USAGE });
			expect(stateMade()).toBe(false);
		}

		expect(logLines(mux.log)).toEqual([]);
	});
});
