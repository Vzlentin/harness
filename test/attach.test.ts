import { once } from "node:events";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ConversationView } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { Client, connect, request } from "../src/client/client.ts";
import type { Host } from "../src/host/run.ts";
import { statePaths } from "../src/protocol/paths.ts";
import type { WatchLine } from "../src/protocol/requests.ts";
import { applyChange } from "../src/protocol/view-change.ts";
import {
	CLI,
	called,
	cli,
	fakeMultiplexer,
	fakePi,
	gates,
	handleOf,
	logLines,
	MARK,
	root,
	setUp,
	startHost,
	tearDown,
	textOf,
	until,
} from "./helpers.ts";

/** The text of each user and assistant message in `view`. */
function textsOf(view: ConversationView | undefined): string[] {
	return (view?.entries ?? []).flatMap((entry) => {
		const message = entry.model?.[0];

		return message !== undefined && (message.role === "user" || message.role === "assistant") ? [textOf(message)] : [];
	});
}

/** Pushes each event of `lines` to `into`, until the connection closes. */
async function collect(lines: AsyncIterable<WatchLine>, into: WatchLine[]): Promise<void> {
	for await (const line of lines) into.push(line);
}

/** A client of the running host. */
async function hostClient(): Promise<Client> {
	const client = await connect({ start: false });

	if (client === undefined) throw new Error("no host");

	return client;
}

let host: Host | undefined;

beforeAll(async () => {
	await setUp();
	host = await startHost();
});

afterAll(async () => {
	await host?.close();
	await tearDown();
});

describe("subagent", { timeout: 30_000 }, () => {
	it("watches a child: a snapshot, then the change of each commit, which rebuilds the view", async () => {
		gates.set("Task:\nWatched", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--name", "watched", "--prompt", "Watched"]));
		await until(() => called("Task:\nWatched") === 1);
		const client = await hostClient();
		const first = await client.watch({ kind: "child", handle });
		const lines: WatchLine[] = [];
		void collect(first.lines, lines);

		// The view of the first watch after the changes of all the lines so far.
		const rebuilt = () => lines.reduce((view, line) => applyChange(view, line.change), first.view);

		try {
			expect(first.child).toMatchObject({ handle, name: "watched", state: "busy", cwd: realpathSync(root) });
			expect(textsOf(first.view)).toEqual(["Task:\nWatched"]);
			gates.get("Task:\nWatched")?.resolve();
			await until(() => lines.some((line) => line.child.state === "idle"));
			expect(textsOf(rebuilt())).toEqual(["Task:\nWatched", "Answer to Task:\nWatched"]);

			const second = await connect({ start: false });

			try {
				const fresh = await second?.request({ type: "watch", handle });
				expect(fresh?.child.state).toBe("idle");
				expect(textsOf(fresh?.view)).toEqual(["Task:\nWatched", "Answer to Task:\nWatched"]);
				// The changes rebuild the whole view of a new watch: the entries, the documents and the conversation.
				await until(() => isDeepStrictEqual(rebuilt(), fresh?.view));
			} finally {
				second?.close();
			}
		} finally {
			client.close();
		}
	});

	it("sends a watch line when the child is renamed", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Rename me"]));
		await cli(["wait", handle]);
		const client = await hostClient();
		const watched = await client.watch({ kind: "child", handle });
		const lines: WatchLine[] = [];
		void collect(watched.lines, lines);

		try {
			expect(watched.child.state).toBe("idle");
			expect((await cli(["rename", handle, "renamed"])).code).toBe(0);
			await until(() => lines.some((line) => line.child.name === "renamed"));
		} finally {
			client.close();
		}
	});

	it("keeps the name and the state of a renamed child on its watch lines", async () => {
		gates.set("Task:\nFail", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--prompt", "Fail"]));
		await until(() => called("Task:\nFail") === 1);
		const client = await hostClient();
		const watched = await client.watch({ kind: "child", handle });
		const lines: WatchLine[] = [];
		void collect(watched.lines, lines);

		try {
			expect(watched.child.state).toBe("busy");
			expect((await cli(["rename", handle, "busy name"])).code).toBe(0);
			await until(() => lines.some((line) => line.child.name === "busy name"));
			expect(lines.find((line) => line.child.name === "busy name")).toMatchObject({
				child: { state: "busy" },
			});
			gates.get("Task:\nFail")?.resolve();
			await until(() => lines.some((line) => line.child.state === "error" && line.child.name === "busy name"));
			expect((await client.request({ type: "status", handle })).state).toBe("error");
		} finally {
			client.close();
		}
	});

	it("keeps watching after a watch connection closes during setup", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Closed watch"]));
		await cli(["wait", handle]);
		const stderr = vi.spyOn(process.stderr, "write");

		try {
			const socket = createConnection(statePaths("main").socket);
			socket.write(`${JSON.stringify({ type: "watch", handle })}\n`, () => socket.destroy());
			await once(socket, "close");
			const client = await hostClient();
			const watched = await client.watch({ kind: "child", handle });
			const lines: WatchLine[] = [];
			void collect(watched.lines, lines);

			try {
				expect((await cli(["rename", handle, "renamed after close"])).code).toBe(0);
				await until(() => lines.some((line) => line.child.name === "renamed after close"));
			} finally {
				client.close();
			}

			expect(stderr.mock.calls.filter(([text]) => String(text).includes("warning:"))).toEqual([]);
		} finally {
			stderr.mockRestore();
		}
	});

	it("answers requests on a watch connection, between the watch events", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Idle"]));
		await cli(["wait", handle]);
		const client = await hostClient();

		try {
			const watched = await client.watch({ kind: "child", handle });
			expect(watched.child.state).toBe("idle");
			const lines: WatchLine[] = [];
			void collect(watched.lines, lines);

			const sent = await client.request({
				type: "input",
				requestId: "watch-connection-send",
				handle,
				message: "On the watch connection",
				followUp: false,
			});

			expect(sent.verb).toBe("Prompted");
			const busy = () => lines.findIndex((line) => line.child.state === "busy");
			await until(() => busy() !== -1);
			await until(() => lines.slice(busy() + 1).some((line) => line.child.state === "idle"));
			expect((await client.request({ type: "status", handle })).state).toBe("idle");
		} finally {
			client.close();
		}
	});

	it("aborts a busy child, which keeps its history and answers later", async () => {
		gates.set("Task:\nAbort me", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--prompt", "Abort me"]));
		await until(() => called("Task:\nAbort me") === 1);
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");

		try {
			expect((await client.request({ type: "abort", handle })).state).toBe("idle");
			expect(await client.request({ type: "abort", handle })).toMatchObject({ handle, state: "idle" });
			expect((await cli(["status", handle])).stdout).toBe(`${handle}: idle (faux/faux-1, medium)\n`);
			expect((await cli(["wait", handle])).stdout).toBe(
				`${handle} finished\n\nThe user aborted the turn of ${handle}.\n`,
			);
			expect((await cli(["send", handle, "After abort"])).stdout).toBe(`Prompted ${handle}\n`);
			expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to After abort\n`);
			const watched = await client.request({ type: "watch", handle });
			expect(textsOf(watched.view)).toContain("Task:\nAbort me");
			expect(textsOf(watched.view)).toContain("Answer to After abort");
		} finally {
			client.close();
		}
	});

	it("opens a child and the host agent in Pi, and refuses an unknown child before Pi starts", async () => {
		const pi = await fakePi();
		const handle = handleOf(await cli(["spawn", "--name", "piped", "--prompt", "Pipe me"]));

		expect(await cli(["attach", handle], pi.env)).toMatchObject({ code: 3, stderr: "" });
		expect(logLines(pi.log)).toEqual([`--harness main --harness-child ${handle} HARNESS_HOST=`]);

		expect((await cli(["main"], pi.env)).code).toBe(3);
		expect(logLines(pi.log)[1]).toBe("--harness main HARNESS_HOST=");

		expect(await cli(["attach", "abcdef"], pi.env)).toMatchObject({ code: 1, stderr: "Unknown subagent: abcdef\n" });
		expect(logLines(pi.log)).toHaveLength(2);

		const bin = await mkdtemp(join(root, "empty-"));
		expect(await cli(["main"], { PATH: bin })).toMatchObject({
			code: 1,
			stderr: "pi is not on PATH. Install Pi to open the agent\n",
		});
	});

	it("opens a child with --side in a new pane beside the caller, and exits, or fails with no multiplexer", async () => {
		const mux = await fakeMultiplexer();
		const pi = await fakePi();
		const handle = handleOf(await cli(["spawn", "--name", "sided", "--prompt", "Side me"]));
		const env = { ...mux.env, PATH: `${dirname(pi.log)}:${mux.env.PATH}` };
		const xdg = `env XDG_STATE_HOME=${mux.env.XDG_STATE_HOME} XDG_CONFIG_HOME=${mux.env.XDG_CONFIG_HOME}`;
		const children = (await request({ type: "list", caller: "cli" }, { start: false })) ?? [];
		const child = children.find((found) => found.handle === handle);

		if (child === undefined) throw new Error("no child");
		expect(await cli(["attach", handle, "--side"], env)).toMatchObject({ code: 0, stderr: "" });
		expect(logLines(mux.log)).toEqual([
			`${child.cwd} | side -- ${xdg} ${process.execPath} ${CLI} --host main attach ${handle} | MARK=${MARK}`,
		]);
		expect(logLines(pi.log)).toEqual([]);

		// With no multiplexer, --side fails and does not open Pi in this terminal.
		expect(await cli(["attach", handle, "--side"], { ...env, MULTIPLEXER: "" })).toMatchObject({
			code: 1,
			stderr: "No multiplexer is known: set MULTIPLEXER\n",
		});
		expect(logLines(pi.log)).toEqual([]);

		// --side comes after the target, and no other word does.
		for (const args of [
			["attach", "--side", handle],
			["attach", handle, "--side", "extra"],
		]) {
			const usage = await cli(args, env);
			expect(usage.code).toBe(1);
			expect(usage.stderr).toContain("harness attach (<handle> | --conversation <id>) [--side]");
		}

		// An unknown child fails before the multiplexer runs.
		expect(await cli(["attach", "abcdef", "--side"], env)).toMatchObject({
			code: 1,
			stderr: "Unknown subagent: abcdef\n",
		});
		expect(logLines(mux.log)).toHaveLength(1);

		const failing = await fakeMultiplexer("no room for a pane");
		const failingEnv = { ...failing.env, PATH: `${dirname(pi.log)}:${failing.env.PATH}` };
		expect(await cli(["attach", handle, "--side"], failingEnv)).toMatchObject({
			code: 1,
			stderr: "no room for a pane\n",
		});
		expect(logLines(failing.log)).toHaveLength(1);
		expect(logLines(pi.log)).toEqual([]);

		// With no --side, attach opens Pi in this terminal, also with a multiplexer.
		expect(await cli(["attach", handle], env)).toMatchObject({ code: 3 });
		expect(logLines(pi.log)).toEqual([`--harness main --harness-child ${handle} HARNESS_HOST=`]);
		expect(logLines(mux.log)).toHaveLength(1);
	});

	it("opens Pi without the node_modules/.bin folders on PATH, whose pi comes from pi-coding-agent", async () => {
		const pi = await fakePi();
		const bin = join(await mkdtemp(join(root, "npm-")), "node_modules", ".bin");
		const decoyLog = join(bin, "pi.log");
		await mkdir(bin, { recursive: true });
		await writeFile(join(bin, "pi"), `#!/bin/sh\necho decoy >> "${decoyLog}"\nexit 3\n`);
		await chmod(join(bin, "pi"), 0o755);

		expect((await cli(["main"], { PATH: `${bin}:${pi.env.PATH}` })).code).toBe(3);
		expect(logLines(pi.log)).toHaveLength(1);
		expect(logLines(decoyLog)).toEqual([]);
	});
});
