import { realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { openInPi, place, whichMultiplexer } from "../src/client/multiplexer.ts";
import type { ChildInfo } from "../src/protocol/requests.ts";
import {
	CALLER,
	CLI,
	fakeHc,
	fakeMultiplexer,
	fakeRex,
	fakeTmux,
	logLines,
	MARK,
	root,
	setUp,
	tearDown,
} from "./helpers.ts";

const NONE = "No multiplexer is known: set MULTIPLEXER";

/** A child named `key` in `cwd`, as the host lists it. */
function childInfo(cwd: string): ChildInfo {
	return { handle: "abc123", name: "key", state: "idle", provider: "p", model: "m", thinking: "off", cwd };
}

/** `env` without `XDG_STATE_HOME` and `XDG_CONFIG_HOME`. */
function withoutXdg(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const rest = { ...env };
	delete rest.XDG_STATE_HOME;
	delete rest.XDG_CONFIG_HOME;

	return rest;
}

/** A new directory in `root`, as its real path, which the `$PWD` of a fake shows. */
async function directory(): Promise<string> {
	return realpathSync(await mkdtemp(join(root, "cwd-")));
}

beforeEach(async () => {
	await setUp();
});

afterEach(async () => {
	await tearDown();
});

describe("multiplexer", { timeout: 30_000 }, () => {
	it("finds MULTIPLEXER, then TMUX, then REX_BLOCK, then HC_TERMINAL_ID, and takes an empty variable as unset", () => {
		const all = { MULTIPLEXER: "mux --flag", TMUX: "/tmp/tmux,1,0", REX_BLOCK: "block:7", HC_TERMINAL_ID: "t3" };
		expect(whichMultiplexer(all)).toBe("mux --flag");
		expect(whichMultiplexer({ ...all, MULTIPLEXER: "" })).toBe("tmux");
		expect(whichMultiplexer({ ...all, MULTIPLEXER: "  " })).toBe("tmux");
		expect(whichMultiplexer({ ...all, MULTIPLEXER: "", TMUX: "" })).toBe("rex");
		expect(whichMultiplexer({ ...all, MULTIPLEXER: "", TMUX: "", REX_BLOCK: "" })).toBe("hc");
		expect(whichMultiplexer({ HC_TERMINAL_ID: "t3" })).toBe("hc");
		expect(whichMultiplexer({ MULTIPLEXER: "", TMUX: "", REX_BLOCK: "", HC_TERMINAL_ID: "" })).toBeUndefined();
		expect(whichMultiplexer({})).toBeUndefined();
	});

	it("rejects a placement with no multiplexer", async () => {
		await expect(place("side", ["echo", "hi"], root, {})).rejects.toThrow(NONE);
	});

	it("runs the command of MULTIPLEXER with the placement and the argv, in the cwd and environment of the caller", async () => {
		const mux = await fakeMultiplexer();
		const cwd = await directory();
		await place("side", ["echo", "hi there"], cwd, mux.env);
		await place("tab", ["echo", "hi"], cwd, mux.env);
		await place("tab", ["echo"], cwd, { ...mux.env, MULTIPLEXER: " mux  --flag " });
		await place("side", ["echo", "hi"], cwd, mux.env, { focus: true });
		await place("tab", ["echo"], cwd, mux.env, { focus: false });
		expect(logLines(mux.log)).toEqual([
			`${cwd} | side -- echo hi there | MARK=${MARK}`,
			`${cwd} | tab -- echo hi | MARK=${MARK}`,
			`${cwd} | --flag tab -- echo | MARK=${MARK}`,
			`${cwd} | side --focus -- echo hi | MARK=${MARK}`,
			`${cwd} | tab -- echo | MARK=${MARK}`,
		]);
	});

	it("rejects with the stderr of the command of MULTIPLEXER, its exit code, or the reason it did not start", async () => {
		const loud = await fakeMultiplexer("no room");
		await expect(place("side", ["echo"], root, loud.env)).rejects.toThrow(/^no room$/u);

		const quiet = await fakeMultiplexer("");
		await expect(place("side", ["echo"], root, { ...quiet.env, MULTIPLEXER: "mux --flag" })).rejects.toThrow(
			/^mux --flag exited with 2$/u,
		);

		await expect(place("tab", ["echo"], root, { MULTIPLEXER: join(root, "missing") })).rejects.toThrow("ENOENT");
	});

	it("places with tmux in a horizontal split or new window, anchored on TMUX_PANE when set", async () => {
		const tmux = await fakeTmux();
		const cwd = await directory();
		await place("side", ["echo", "hi"], cwd, tmux.env);
		await place("tab", ["echo", "hi"], cwd, tmux.env);
		await place("side", ["echo", "hi"], cwd, tmux.env, { focus: true });
		await place("tab", ["pi"], cwd, tmux.env, { focus: true });
		expect(logLines(tmux.log)).toEqual([
			`split-window -h -d -t %7 -c ${cwd} -- echo hi`,
			`new-window -d -c ${cwd} -- echo hi`,
			`split-window -h -t %7 -c ${cwd} -- echo hi`,
			`new-window -c ${cwd} -- env -- pi`,
		]);

		const withoutPane = await fakeTmux(undefined, "");
		await place("side", ["echo", "hi"], cwd, withoutPane.env);
		expect(logLines(withoutPane.log)).toEqual([`split-window -h -d -c ${cwd} -- echo hi`]);

		const failing = await fakeTmux("can't find pane: %7");
		await expect(place("side", ["echo"], cwd, failing.env)).rejects.toThrow(/^can't find pane: %7$/u);
	});

	it("places with rex beside the Rex block of the caller, or in a new tab, without keeping the block open", async () => {
		const rex = await fakeRex();
		const cwd = await directory();
		await place("side", ["echo", "hi"], cwd, rex.env);
		await place("tab", ["echo", "hi"], cwd, rex.env);
		await place("side", ["echo", "hi"], cwd, rex.env, { focus: true });
		await place("tab", ["echo", "hi"], cwd, rex.env, { focus: true });
		expect(logLines(rex.log)).toEqual([
			`split -b block:7 --focus=false -c ${cwd} -- echo hi`,
			`run --focus=false -c ${cwd} -- echo hi`,
			`split -b block:7 --focus=true -c ${cwd} -- echo hi`,
			`run --focus=true -c ${cwd} -- echo hi`,
		]);

		const failing = await fakeRex("no such block");
		await expect(place("side", ["echo"], cwd, failing.env)).rejects.toThrow(/^no such block$/u);
	});

	it("places with hc in the space and tab of the hc terminal of the caller, and removes the terminal at its end", async () => {
		const hc = await fakeHc();
		const cwd = await directory();
		await place("tab", ["echo", "hi"], cwd, hc.env);
		await place("side", ["echo", "hi"], cwd, hc.env);
		await place("side", ["echo", "hi"], cwd, hc.env, { focus: true });
		const side = `run --bg --rm --no-parent --cwd ${cwd} --label herdr.space=s1 --label herdr.tab=b2 -- echo hi`;
		expect(logLines(hc.log)).toEqual([
			"get --json t3",
			`run --bg --rm --no-parent --cwd ${cwd} --label herdr.space=s1 -- echo hi`,
			"get --json t3",
			side,
			"get --json t3",
			side,
		]);
	});

	it("starts no hc terminal when the terminal of the caller lacks a label, and rejects when hc fails", async () => {
		const noTab = await fakeHc(JSON.stringify({ address: "t3", labels: { "herdr.space": "s1" } }));
		await expect(place("side", ["echo"], root, noTab.env)).rejects.toThrow("The hc terminal t3 has no herdr.tab label");
		expect(logLines(noTab.log)).toEqual(["get --json t3"]);

		const emptySpace = await fakeHc(JSON.stringify({ address: "t3", labels: { "herdr.space": "" } }));
		await expect(place("tab", ["echo"], root, emptySpace.env)).rejects.toThrow(
			"The hc terminal t3 has no herdr.space label",
		);
		expect(logLines(emptySpace.log)).toEqual(["get --json t3"]);

		const noLabels = await fakeHc('{"address":"t3"}');
		await expect(place("tab", ["echo"], root, noLabels.env)).rejects.toThrow('hc get gave no labels: {"address":"t3"}');
		expect(logLines(noLabels.log)).toEqual(["get --json t3"]);

		const run = await fakeHc(CALLER, "the server is gone");
		await expect(place("tab", ["echo"], root, run.env)).rejects.toThrow(/^the server is gone$/u);
		expect(logLines(run.log)).toHaveLength(2);

		const get = await fakeHc(CALLER, "no such terminal: t3", "get");
		await expect(place("tab", ["echo"], root, get.env)).rejects.toThrow(/^no such terminal: t3$/u);
		expect(logLines(get.log)).toEqual(["get --json t3"]);
	});

	it("opens a child or a conversation in Pi in the cwd of the child, with the XDG folders of the caller", async () => {
		const mux = await fakeMultiplexer();
		const cwd = await directory();
		const xdg = `env XDG_STATE_HOME=${mux.env.XDG_STATE_HOME} XDG_CONFIG_HOME=${mux.env.XDG_CONFIG_HOME}`;
		const attach = `${process.execPath} ${CLI} --host main attach`;
		await openInPi(childInfo(cwd), { kind: "child", handle: "abc123" }, "tab", mux.env);
		await openInPi(childInfo(cwd), { kind: "conversation", id: "c1" }, "side", withoutXdg(mux.env));
		expect(logLines(mux.log)).toEqual([
			`${cwd} | tab -- ${xdg} ${attach} abc123 | MARK=${MARK}`,
			`${cwd} | side -- ${attach} --conversation c1 | MARK=${MARK}`,
		]);
	});
});
