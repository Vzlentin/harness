import { realpathSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { Client, connect, hostStopped, request } from "../src/client/client.ts";
import { type Host, runHost } from "../src/host/run.ts";
import { setEntry } from "../src/protocol/entries.ts";
import { MAIN_HOST } from "../src/protocol/hosts.ts";
import { deliveryText } from "../src/protocol/labels.ts";
import type { Delivery } from "../src/protocol/requests.ts";
import { HOLD_MODULE, holdNext, holdShared } from "./fixtures/hold-entry.ts";
import {
	CLI,
	called,
	calls,
	cellResults,
	cli,
	gates,
	listenAnswers,
	models,
	root,
	scripts,
	sendTo,
	setUp,
	spawnAs,
	spawnWithId,
	spawnedBy,
	startHost,
	stateOf,
	tearDown,
	until,
	untilState,
} from "./helpers.ts";

const shared = holdShared();

let host: Host | undefined;

beforeAll(async () => {
	await setUp();
	setEntry("push-hold", HOLD_MODULE);
	host = await startHost();
});

afterAll(async () => {
	shared.release.resolve();
	await host?.close();
	await tearDown();
});

describe("push", { timeout: 30_000 }, () => {
	it("pushes one answer for a tree of three levels once the whole tree is quiet", async () => {
		const caller = "tree-session";
		gates.set("Task:\nTree leaf", Promise.withResolvers());
		const answers = listenAnswers(caller);

		try {
			const tree = (await spawnAs(caller, "Task:\nTree", { notify: true })).handle;
			await until(() => called("Task:\nTree leaf") === 1);
			const branch = spawnedBy.get("Task:\nTree") ?? "";
			await until(() => spawnedBy.has("Task:\nTree branch"));
			// Both have ended their own turn, and the busy leaf holds them.
			expect(await stateOf(tree)).toBe("busy");
			expect(await stateOf(branch)).toBe("busy");
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(answers.deliveries).toEqual([]);
			gates.get("Task:\nTree leaf")?.resolve();
			await until(() => answers.deliveries.length === 1);
			const [delivery] = answers.deliveries;
			expect(delivery).toMatchObject({ source: "child", handle: tree, failed: false });
			expect(delivery?.text).toContain(`Answer to subagent nested (${branch}) finished`);
			// The answer of the leaf went to the branch, and the branch's to the tree, each once. Pushes of earlier tests can
			// still come, so only the pushes of this tree count.
			const leaf = spawnedBy.get("Task:\nTree branch") ?? "";

			const pushes = () =>
				calls.filter((call) => [branch, leaf].some((handle) => call.prompt.startsWith(`subagent nested (${handle})`)));

			expect(pushes()).toHaveLength(2);
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(answers.deliveries).toHaveLength(1);
			expect(pushes()).toHaveLength(2);
		} finally {
			answers.listener.close();
		}
	});

	it("does not push nor hold the parent for a child spawned with notify false", async () => {
		const caller = "quiet-session";
		gates.set("Task:\nQuiet child", Promise.withResolvers());
		const answers = listenAnswers(caller);

		try {
			const parent = (await spawnAs(caller, "Task:\nQuiet parent", { notify: true })).handle;
			// The parent's own answer comes while its quiet child still works.
			await until(() => answers.deliveries.length === 1);
			expect(called("Task:\nQuiet child")).toBe(1);
			expect(handleOf(answers.deliveries[0])).toBe(parent);
			expect(await stateOf(parent)).toBe("idle");
			const child = spawnedBy.get("Task:\nQuiet parent") ?? "";
			gates.get("Task:\nQuiet child")?.resolve();
			await until(() => calls.some((call) => call.prompt === "Task:\nQuiet child"));

			while ((await stateOf(child)) !== "idle") {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}

			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(calls.some((call) => call.prompt.startsWith(`subagent nested (${child})`))).toBe(false);
			expect(answers.deliveries).toHaveLength(1);
		} finally {
			answers.listener.close();
		}
	});

	it("pushes a failed turn with the error of wait, and a turn that the user aborted as an answer", async () => {
		const caller = "fail-session";
		gates.set("Task:\nAbort me", Promise.withResolvers());
		const answers = listenAnswers(caller);

		try {
			const failed = (await spawnAs(caller, "Task:\nFail", { notify: true })).handle;
			await until(() => answers.deliveries.length === 1);
			expect(answers.deliveries[0]).toEqual({
				source: "child",
				handle: failed,
				text: `${failed} failed: overloaded`,
				failed: true,
			});
			expect(answers.deliveries.map(deliveryText)).toEqual([
				`subagent ${failed} failed\n\n${failed} failed: overloaded`,
			]);
			const aborted = (await spawnAs(caller, "Task:\nAbort me", { notify: true })).handle;
			await until(() => called("Task:\nAbort me") === 1);
			await request({ type: "abort", handle: aborted }, { start: false });
			await until(() => answers.deliveries.length === 2);
			expect(answers.deliveries[1]).toEqual({
				source: "child",
				handle: aborted,
				text: `The user aborted the turn of ${aborted}.`,
				failed: false,
			});
			expect(answers.deliveries.map(deliveryText)[1]).toBe(
				`subagent ${aborted} finished\n\nThe user aborted the turn of ${aborted}.`,
			);
		} finally {
			answers.listener.close();
		}
	});

	it("gives the abort of the user for each request that the aborted run held", async () => {
		const caller = "user-abort-session";
		const prompt = "Task:\nUser abort steered";
		scripts.set(prompt, [{ name: "bash", arguments: { command: waitFor(join(root, "user-abort-go")) } }]);
		const answers = listenAnswers(caller);

		try {
			const { handle } = await spawnAs(caller, prompt, { notify: true });
			await until(() => called(prompt) === 1);

			const send = {
				type: "send",
				requestId: "user-abort-steer",
				caller,
				handle,
				message: "User abort steer",
				followUp: false,
				notify: true,
			} as const;

			expect((await request(send, { start: false }))?.verb).toBe("Steered");
			await request({ type: "abort", handle }, { start: false });
			await until(() => answers.deliveries.length === 1);
			await sleep(300);
			expect(answers.deliveries).toEqual([
				{ source: "child", handle, text: `The user aborted the turn of ${handle}.`, failed: false },
			]);
		} finally {
			answers.listener.close();
		}
	});

	it("keeps the answers unread when the answers request closes before they come", async () => {
		const caller = "closed-session";
		gates.set("Task:\nAfter close", Promise.withResolvers());
		const answers = listenAnswers(caller);
		const { handle } = await spawnAs(caller, "Task:\nAfter close", { notify: true });
		await until(() => called("Task:\nAfter close") === 1);
		answers.listener.close();
		gates.get("Task:\nAfter close")?.resolve();
		await untilState(handle, "idle");
		// Sweeps run after the turn ends; none may mark the answer read.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(answers.deliveries).toEqual([]);
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to Task:\nAfter close\n`);
	});

	it("holds the answers of a caller that works, for a wait, and gives the rest in one reply once it stops", async () => {
		const caller = "busy-session";
		const answers = listenAnswers(caller);

		try {
			await answers.listener.busy(true);
			const first = (await spawnAs(caller, "Task:\nBusy first", { notify: true })).handle;
			const second = (await spawnAs(caller, "Task:\nBusy second", { notify: true })).handle;
			const waited = (await spawnAs(caller, "Task:\nBusy waited", { notify: true })).handle;
			const stopped = (await spawnAs(caller, "Task:\nBusy stopped", { notify: true })).handle;

			for (const handle of [first, second, waited, stopped]) await untilState(handle, "idle");
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(answers.replies).toEqual([]);

			// The answer was not pushed, so the wait gives it.
			expect(await request({ type: "wait", handle: waited, timeout: 10 }, { start: false })).toEqual({
				answer: "Answer to Task:\nBusy waited",
			});
			await request({ type: "stop", caller, handle: stopped }, { start: false });

			await answers.listener.busy(false);
			await until(() => answers.replies.length === 1);
			expect(answers.replies[0]?.map(handleOf)).toEqual([first, second]);
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(answers.replies).toHaveLength(1);
		} finally {
			answers.listener.close();
		}
	});

	it("tells a new host that the caller works when the listener connects", async () => {
		const caller = "busy-restart-session";
		const answers = listenAnswers(caller, { start: false, retryDelaysMs: [0, 200] });

		try {
			await answers.listener.busy(true);
			await host?.close();
			host = await startHost();
			// The listener connects again within 200 ms, and tells the new host first.
			await new Promise((resolve) => setTimeout(resolve, 1000));
			const { handle } = await spawnAs(caller, "Task:\nBusy after restart", { notify: true });
			await untilState(handle, "idle");
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(answers.deliveries).toEqual([]);
			await answers.listener.busy(false);
			await until(() => answers.deliveries.length === 1);
			expect(handleOf(answers.deliveries[0])).toBe(handle);
		} finally {
			answers.listener.close();
		}
	});

	it("prompts a child that only its children hold", async () => {
		const caller = "held-session";
		const before = called("Task:\nTree leaf");
		gates.set("Task:\nTree leaf", Promise.withResolvers());
		spawnedBy.clear();
		const tree = (await spawnAs(caller, "Task:\nTree", { notify: true })).handle;
		await until(() => called("Task:\nTree leaf") === before + 1);
		await until(() => spawnedBy.has("Task:\nTree") && spawnedBy.has("Task:\nTree branch"));
		// The tree ended its own turn, and the busy leaf holds it.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await stateOf(tree)).toBe("busy");

		const send = {
			type: "send",
			requestId: "held",
			caller,
			handle: tree,
			message: "Held",
			followUp: false,
			notify: true,
		} as const;

		expect((await request(send, { start: false }))?.verb).toBe("Prompted");
		gates.get("Task:\nTree leaf")?.resolve();
		await untilState(tree, "idle");
	});

	it("reports a delivery that fails, and gives the next ones", async () => {
		const caller = "failing-session";

		const answers = listenAnswers(caller, { start: false }, () => {
			if (answers.deliveries.length === 1) throw new Error("The message did not show");
		});

		try {
			const first = await spawnAs(caller, "Task:\nFailed show", { notify: true });
			await until(() => answers.deliveries.length === 1);
			const second = await spawnAs(caller, "Task:\nShown", { notify: true });
			await until(() => answers.deliveries.length === 2);
			expect(answers.deliveries.map(handleOf)).toEqual([first.handle, second.handle]);
			expect(answers.errors).toEqual([new Error("The message did not show")]);
		} finally {
			answers.listener.close();
		}
	});

	it("gets the answers again after the host restarts", async () => {
		const caller = "restart-session";
		const answers = listenAnswers(caller, { start: false, retryDelaysMs: [0, 200, 500, 1000, 2000] });

		try {
			await new Promise((resolve) => setTimeout(resolve, 300));
			await host?.close();
			host = await startHost();
			const { handle } = await spawnAs(caller, "Task:\nAfter restart", { notify: true });
			await until(() => answers.deliveries.length === 1);
			expect(handleOf(answers.deliveries[0])).toBe(handle);
		} finally {
			answers.listener.close();
		}
	});

	it("keeps trying to connect while no host runs, and gets the answers once one starts", async () => {
		const caller = "late-host-session";
		await host?.close();
		const answers = listenAnswers(caller, { start: false, retryDelaysMs: [200] });

		try {
			await new Promise((resolve) => setTimeout(resolve, 600));
			host = await startHost();
			const { handle } = await spawnAs(caller, "Task:\nLate host", { notify: true });
			await until(() => answers.deliveries.length === 1);
			expect(handleOf(answers.deliveries[0])).toBe(handle);
		} finally {
			answers.listener.close();
		}
	});

	it("gives each answer once over the renames of a session, and keeps it busy", async () => {
		const caller = "renamed-session";
		const answers = listenAnswers(caller, { start: false, session: { cwd: root } });

		try {
			await answers.listener.busy(true);
			const { handle } = await spawnAs(caller, "Task:\nRenamed", { notify: true });
			await untilState(handle, "idle");
			answers.listener.identify({ cwd: root, name: "First" });
			answers.listener.identify({ cwd: root, name: "Second" });
			// The new connection tells the host that the caller still works.
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(answers.deliveries).toEqual([]);
			await answers.listener.busy(false);
			await until(() => answers.deliveries.length === 1);
			expect(handleOf(answers.deliveries[0])).toBe(handle);
			answers.listener.identify({ cwd: root, name: "Third" });
			const next = (await spawnAs(caller, "Task:\nAfter rename", { notify: true })).handle;
			await until(() => answers.deliveries.length === 2);
			expect(handleOf(answers.deliveries[1])).toBe(next);
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(answers.deliveries).toHaveLength(2);
			expect(answers.errors).toEqual([]);
		} finally {
			answers.listener.close();
		}
	});

	it("gives an answers request that a newer one of the same caller replaced an error", async () => {
		const older = await connect({ start: false });
		const newer = await connect({ start: false });

		try {
			if (older === undefined || newer === undefined) throw new Error("no host");
			const replaced = older.request({ type: "answers", caller: "replaced-session" });
			await new Promise((resolve) => setTimeout(resolve, 100));
			void newer.request({ type: "answers", caller: "replaced-session" }).catch(() => {});
			const error: unknown = await replaced.catch((cause: unknown) => cause);
			expect(String(error)).toContain("A newer answers request of the same caller replaced this one");
			expect(hostStopped(error)).toBe(false);
		} finally {
			older?.close();
			newer?.close();
		}
	});

	it("gives a reply again when its socket closes before its ack, to the next answers request of the caller", async () => {
		const caller = "unacked-session";
		const first = await openAnswers(caller);
		const { handle } = await spawnAs(caller, "Task:\nUnacked", { notify: true });
		const delivery = { source: "child", handle, text: "Answer to Task:\nUnacked", failed: false };
		expect(await first.reply).toEqual([delivery]);
		first.client.close();
		const next = await openAnswers(caller);

		try {
			expect(await within(next.reply, 5000)).toEqual([delivery]);
			await next.client.request({ type: "busy", caller, busy: false });
			const after = await openAnswers(caller);
			expect(await within(after.reply, 1000)).toBeUndefined();
			after.client.close();
		} finally {
			next.client.close();
		}
	});

	it("settles a reply at the next line on its socket, and not at an answers request on another socket of the caller", async () => {
		const caller = "acked-session";
		const first = await openAnswers(caller);
		const acked = (await spawnAs(caller, "Task:\nAcked", { notify: true })).handle;
		expect((await first.reply).map(handleOf)).toEqual([acked]);
		const renamed = await openAnswers(caller);
		let waited = false;

		const wait = request({ type: "wait", handle: acked, timeout: 10 }, { start: false }).finally(() => {
			waited = true;
		});

		try {
			// The answers request on the other socket is not the ack of the reply.
			await sleep(300);
			expect(waited).toBe(false);
			await first.client.request({ type: "busy", caller, busy: false });
			first.client.close();
			expect(await wait).toEqual({ answer: "No new answers: the last answer came as a message." });
			expect(await within(renamed.reply, 1000)).toBeUndefined();

			// A close of the socket of the reply with no line leaves the reply unread for the other request.
			const closed = (await spawnAs(caller, "Task:\nClosed before ack", { notify: true })).handle;
			const delivered = await within(renamed.reply, 5000);
			expect(delivered?.map(handleOf)).toEqual([closed]);
			const third = await openAnswers(caller);
			await sleep(100);
			renamed.client.close();
			expect((await within(third.reply, 5000))?.map(handleOf)).toEqual([closed]);
			await third.client.request({ type: "busy", caller, busy: false });
			const after = await openAnswers(caller);
			expect(await within(after.reply, 1000)).toBeUndefined();
			third.client.close();
			after.client.close();
		} finally {
			first.client.close();
			renamed.client.close();
		}
	});

	it("gives a reply that comes to a replaced connection once, over a rename", async () => {
		const caller = "replaced-reply-session";
		const { id: parentId } = await spawnWithId("replaced-reply-root");
		// oxlint-disable-next-line typescript/unbound-method -- the spy calls the method with its receiver.
		const send = Client.prototype.request;
		const told = Promise.withResolvers<void>();
		const opens = Promise.withResolvers<void>();

		// The first `answers` request comes on the old connection. The new connection tells the host first, and its
		// `answers` request waits for `opens`, so the host still has the old one open for the caller.
		const requests = vi.spyOn(Client.prototype, "request").mockImplementation(function (this: Client, sent) {
			const old = oldClient();

			if (old === undefined || this === old) return send.call(this, sent);

			if (sent.type === "answers") return opens.promise.then(() => send.call(this, sent));
			const reply = send.call(this, sent);

			if (sent.type === "busy") void reply.then(() => told.resolve());

			return reply;
		});

		// The client of the first `answers` request, once it sent one.
		const oldClient = () => {
			const first = requests.mock.calls.findIndex(([line]) => line.type === "answers");

			return first === -1 ? undefined : requests.mock.contexts[first];
		};

		const answers = listenAnswers(caller, { start: false, session: { cwd: root } });

		try {
			// An older notify child of a hosted caller, and a younger one of the caller of the listener.
			gates.set("Replaced reply held", Promise.withResolvers());
			await spawnAs(parentId, "Replaced reply held", { notify: true });
			await until(() => called("Replaced reply held") === 1);
			gates.set("Replaced reply child", Promise.withResolvers());
			const { handle } = await spawnAs(caller, "Replaced reply child", { notify: true });
			await until(() => called("Replaced reply child") === 1);
			await until(() => oldClient() !== undefined);

			// The hook holds the push to the hosted caller, so the reply to the listener waits for the sweep.
			holdNext(parentId);
			gates.get("Replaced reply held")?.resolve();
			await until(() => shared.holding);
			gates.get("Replaced reply child")?.resolve();
			await untilState(handle, "idle");

			// A rename replaces the connection while the sweep stalls.
			answers.listener.identify({ cwd: root, name: "Renamed" });
			await told.promise;

			// The reply goes to the old connection, which the rename replaced.
			shared.release.resolve();
			await until(() => answers.deliveries.length === 1);
			expect(handleOf(answers.deliveries[0])).toBe(handle);
			const { calls, contexts } = requests.mock;
			const old = oldClient();
			const sentOnOld = () => calls.flatMap(([line], index) => (contexts[index] === old ? [line.type] : []));
			await vi.waitFor(() => expect(sentOnOld()).toEqual(["hello", "busy", "answers", "busy"]), { timeout: 5000 });

			opens.resolve();
			await sleep(1000);
			expect(answers.deliveries).toHaveLength(1);
			expect(answers.errors).toEqual([]);
		} finally {
			opens.resolve();
			requests.mockRestore();
			answers.listener.close();
		}
	});

	it("gives the answer of a notify child to a wait of a hosted caller in the same turn, and pushes nothing after it", async () => {
		const prompt = "Task:\nWait in turn";
		const child = "Wait in turn child";
		const go = join(root, "wait-in-turn-go");
		const handleFile = join(root, "wait-in-turn-handle");
		const wait = `"${process.execPath}" "${CLI}" wait "$h"`;
		scripts.set(prompt, [{ name: "bash", arguments: { command: spawnThenRun(child, handleFile, go, wait) } }]);
		const parent = (await spawnAs("wait-in-turn-session", prompt, { notify: false })).handle;
		const handle = await handleIn(handleFile);
		await untilState(handle, "idle");
		// The own turn of the parent runs, so the answer of its child stays unread for the wait.
		await sleep(300);
		await writeFile(go, "");
		await untilState(parent, "idle");
		await sleep(300);
		expect(cellResults.get(prompt)?.[0]).toContain(`${handle} finished\n\nAnswer to Task:\n${child}`);
		expect(calls.some((call) => call.prompt.startsWith(`subagent nested (${handle})`))).toBe(false);
	});

	it("keeps the answers of a hosted caller over an abort of its turn", async () => {
		const prompt = "Task:\nAbort in turn";
		const child = "Abort in turn child";
		const handleFile = join(root, "abort-in-turn-handle");
		const command = spawnThenRun(child, handleFile, join(root, "abort-in-turn-go"), "true");
		scripts.set(prompt, [{ name: "bash", arguments: { command } }]);
		const parent = (await spawnAs("abort-in-turn-session", prompt, { notify: false })).handle;
		const handle = await handleIn(handleFile);
		await untilState(handle, "idle");
		await sleep(300);
		await request({ type: "abort", handle: parent }, { start: false });
		await until(() => called(`subagent nested (${handle}) finished\n\nAnswer to Task:\n${child}`) === 1);
	});

	it("gives a hosted caller that works its deliveries as one input once its turn ends", async () => {
		const { handle: parent, id: parentId } = await spawnWithId("push-group-session");
		const go = join(root, "push-group-go");
		scripts.set("Push group turn", [{ name: "bash", arguments: { command: waitFor(go) } }]);
		await sendTo("push-group-session", parent, "Push group turn", "push-group-turn");
		await until(() => called("Push group turn") === 1);

		// Two children answer and an entry delivers while the own turn of the parent runs.
		const one = (await spawnAs(parentId, "Push group one", { notify: true })).handle;
		const two = (await spawnAs(parentId, "Push group two", { notify: true })).handle;
		await shared.deliver?.({ key: "push-group", to: parentId, text: "Push group delivery" });
		await untilState(one, "idle");
		await untilState(two, "idle");
		await sleep(300);
		await writeFile(go, "");

		const input = [
			`subagent ${one} finished\n\nAnswer to Push group one`,
			`subagent ${two} finished\n\nAnswer to Push group two`,
			"Push group delivery",
		].join("\n\n");

		await until(() => called(input) === 1);
		await sleep(500);

		// No part of the input came alone, before or after it.
		const parts = calls.flatMap(({ prompt }) =>
			/Answer to Push group|Push group delivery/.test(prompt) ? [prompt] : [],
		);

		expect(parts).toEqual([input]);
	});

	it("holds a push whose caller started a turn after the take, and gives it after an abort of that turn", async () => {
		const { handle: parent, id: parentId } = await spawnWithId("push-abort-session");
		gates.set("Push abort child", Promise.withResolvers());
		const child = (await spawnAs(parentId, "Push abort child", { notify: true })).handle;
		await until(() => called("Push abort child") === 1);

		// The sweep takes the answer of the child while the parent is idle, and the hook holds its push.
		holdNext(parentId);
		gates.get("Push abort child")?.resolve();
		await until(() => shared.holding);

		// The parent starts a turn after the take, and the push goes on during that turn.
		scripts.set("Push abort turn", [{ name: "bash", arguments: { command: waitFor(join(root, "push-abort-go")) } }]);
		await sendTo("push-abort-session", parent, "Push abort turn", "push-abort-turn");
		await until(() => called("Push abort turn") === 1);
		shared.release.resolve();
		await sleep(300);

		// The abort of the turn keeps the answer for the next turn of the parent.
		await request({ type: "abort", handle: parent }, { start: false });
		await until(() => called(`subagent ${child} finished\n\nAnswer to Push abort child`) === 1);
	});

	it("gives `was aborted` for a turn that the end of its session aborted", async () => {
		const caller = "end-abort-session";
		await host?.close();
		host = await startHost(MAIN_HOST, { sessionEndMs: 500 });

		try {
			gates.set("Task:\nEnd abort", Promise.withResolvers());
			const first = listenAnswers(caller);
			const { handle } = await spawnAs(caller, "Task:\nEnd abort", { notify: true });
			await until(() => called("Task:\nEnd abort") === 1);
			first.listener.close();
			await untilState(handle, "ended");
			const resumed = listenAnswers(caller);

			try {
				await until(() => resumed.deliveries.length === 1);
				expect(resumed.deliveries[0]).toEqual({
					source: "child",
					handle,
					text: `${handle} was aborted`,
					failed: true,
				});
			} finally {
				resumed.listener.close();
			}
		} finally {
			await host?.close();
			host = await startHost();
		}
	});

	it("exits when idle with only an answers request open", async () => {
		const dir = realpathSync(await mkdtemp(join(root, "idle-")));
		expect((await cli(["create", "idle", "--cwd", dir])).code).toBe(0);

		const idle = await runHost({
			host: "idle",
			cwd: dir,
			models,
			idleExitMs: 100,
		});

		if (idle === undefined) throw new Error("no host");

		const client = await connect({ start: false, host: "idle" });

		try {
			if (client === undefined) throw new Error("no host");
			const pending = client.request({ type: "answers", caller: "idle-session" });
			await idle.closed;
			const closing: unknown = await pending.catch((cause: unknown) => cause);
			expect(String(closing)).toContain("The host is closing");
			expect(hostStopped(closing)).toBe(true);

			await until(() => client.ended);

			const closed: unknown = await client
				.request({ type: "list", caller: "idle-session" })
				.catch((cause: unknown) => cause);

			expect(String(closed)).toContain("The harness host closed the connection");
			expect(hostStopped(closed)).toBe(true);
		} finally {
			client?.close();
			await idle.close();
		}
	});
});

/** The handle of the child of `delivery`, or nothing for another delivery. */
function handleOf(delivery: Delivery | undefined): string | undefined {
	return delivery?.source === "child" ? delivery.handle : undefined;
}

/**
 * A bash command that spawns the child `child` with the CLI, writes its handle to `handleFile`, waits until the file
 * `go` exists, then runs `then`, where `$h` is the handle.
 */
function spawnThenRun(child: string, handleFile: string, go: string, then: string): string {
	const spawn = `"${process.execPath}" "${CLI}" spawn --name nested --prompt "${child}"`;
	const handle = `h=$(${spawn} | sed -n 's/^Spawned nested (\\([a-z0-9]*\\))$/\\1/p')`;
	const write = `echo "$h" > ${handleFile}.tmp && mv ${handleFile}.tmp ${handleFile}`;

	return `${handle}; ${write}; ${waitFor(go)}; ${then}`;
}

/** The handle that a command of `spawnThenRun` wrote to `handleFile`. */
async function handleIn(handleFile: string): Promise<string> {
	return vi.waitFor(
		async () => {
			const handle = (await readFile(handleFile, "utf8")).trim();
			expect(handle).not.toBe("");

			return handle;
		},
		{ timeout: 10_000 },
	);
}

/** A bash command that waits until the file `go` exists. */
function waitFor(go: string): string {
	return `while [ ! -f ${go} ]; do sleep 0.05; done`;
}

/** A raw client with an open `answers` request of `caller`, and the reply of that request. */
async function openAnswers(caller: string): Promise<{ client: Client; reply: Promise<readonly Delivery[]> }> {
	const client = await connect({ start: false });

	if (client === undefined) throw new Error("no host");
	const reply = client.request({ type: "answers", caller });
	// The close of the client in a test rejects the reply.
	reply.catch(() => {});

	return { client, reply };
}

/** What `promise` gives within `ms` milliseconds, or nothing. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	return Promise.race([promise, sleep(ms).then(() => undefined)]);
}

/** Waits `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
