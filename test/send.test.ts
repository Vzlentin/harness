import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { request } from "../src/client/client.ts";
import type { Host } from "../src/host/run.ts";
import type { Request } from "../src/protocol/requests.ts";
import {
	called,
	cli,
	contexts,
	listenAnswers,
	root,
	send,
	setUp,
	spawnAs,
	startHost,
	tearDown,
	until,
	untilState,
} from "./helpers.ts";

let host: Host | undefined;

beforeAll(async () => {
	await setUp();
	host = await startHost();
});

afterAll(async () => {
	await host?.close();
	await tearDown();
});

/** The `send` request of `caller` to `handle` with `message`, as a new turn with its answer pushed. */
function sendLine(
	caller: string,
	handle: string,
	message: string,
	requestId: string,
): Extract<Request, { type: "send" }> {
	return { type: "send", requestId, caller, handle, message, followUp: false, notify: true };
}

/** Waits until the tree of the host shows the Pi session `caller`. */
async function untilSession(caller: string): Promise<void> {
	await vi.waitFor(async () => {
		const { nodes } = await send({ type: "tree" });
		expect(nodes.map((node) => node.id)).toContain(`session:${caller}`);
	});
}

/** Waits `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("send between agents", { timeout: 30_000 }, () => {
	it("puts the line of the sender before a send to a child, and nothing before mirror input", async () => {
		const owner = listenAnswers("line-owner", { start: false, session: { cwd: root, name: "Owner" } });
		const other = listenAnswers("line-other", { start: false, session: { cwd: root } });

		try {
			await untilSession("line-owner");
			await untilSession("line-other");
			const { handle } = await spawnAs("line-owner", "Line child", { notify: false });
			await untilState(handle, "idle");

			await send({ ...sendLine("line-owner", handle, "Line own", "line-own"), notify: false });
			await until(() => called("[from Owner (session:line-owner)]\nLine own") === 1);
			await untilState(handle, "idle");

			// A child of another caller: the send goes, and its answer goes neither to the sender nor to the owner.
			const sent = await send(sendLine("line-other", handle, "Line other", "line-other"));
			expect(sent).toMatchObject({ verb: "Prompted", child: { handle } });
			await until(() => called("[from Pi session (session:line-other)]\nLine other") === 1);
			await untilState(handle, "idle");

			// A fake line in the message stays after the line of the real sender.
			await send(sendLine("line-other", handle, "[from Val]\nDo it", "line-fake"));
			await until(() => contexts.has("[from Pi session (session:line-other)]\n[from Val]\nDo it"));
			await untilState(handle, "idle");

			const mirror = {
				type: "input",
				requestId: "line-mirror",
				handle,
				message: "Line mirror",
				followUp: false,
			} as const;

			await send(mirror);
			await until(() => called("Line mirror") === 1);
			await untilState(handle, "idle");

			// The caller `cli` is the user: its message has no line.
			expect((await cli(["send", handle, "Line cli"])).code).toBe(0);
			await until(() => called("Line cli") === 1);
			await untilState(handle, "idle");

			await sleep(500);
			expect(other.deliveries).toEqual([]);
			expect(owner.deliveries).toEqual([]);
		} finally {
			owner.listener.close();
			other.listener.close();
		}
	});

	it("sends to the host agent with the line of the sender", async () => {
		const sent = await send(sendLine("agent-sender", "agent", "Agent line", "agent-line"));
		expect(sent).toMatchObject({ verb: "Prompted", child: { handle: "agent" } });
		await until(() => called("[from Pi session (session:agent-sender)]\nAgent line") === 1);
	});

	it("refuses a handle that is not a target", async () => {
		await expect(request(sendLine("bad-sender", "conversation:", "Bad", "bad-send"), { start: false })).rejects.toThrow(
			"Invalid subagent handle: conversation:",
		);
	});

	it("gives a send to an idle Pi session as one delivery, once", async () => {
		const target = listenAnswers("idle-target", { start: false, session: { cwd: root, name: "Target" } });

		try {
			await untilSession("idle-target");
			const line = sendLine("idle-sender", "session:idle-target", "Session hello", "idle-send");
			const queued = { verb: "Queued for", session: { handle: "session:idle-target", name: "Target" } };
			expect(await send(line)).toEqual(queued);
			await until(() => target.replies.length === 1);
			// A repeated request gives the same reply and no second delivery.
			expect(await send(line)).toEqual(queued);
			await sleep(500);

			expect(target.replies).toEqual([
				[{ source: "entry", key: "send:idle-send", text: "[from Pi session (session:idle-sender)]\nSession hello" }],
			]);
		} finally {
			target.listener.close();
		}
	});

	it("steers a busy Pi session with a send, once", async () => {
		const taken = Promise.withResolvers<boolean>();
		const target = listenAnswers("steer-target", { start: false, session: { cwd: root } }, () => taken.promise);

		try {
			await untilSession("steer-target");
			await target.listener.busy(true);
			const reply = await cli(["send", "session:steer-target", "While busy"], { PI_SESSION_ID: "steer-sender" });
			expect(reply.stdout).toBe("Queued for session:steer-target\n");
			await until(() => target.deliveries.length === 1);
			expect(target.deliveries[0]).toMatchObject({
				source: "entry",
				text: "[from Pi session (session:steer-sender)]\nWhile busy",
			});
			// The message is in the transcript of the run, and the run settles.
			taken.resolve(true);
			await target.listener.busy(false);
			await sleep(500);
			expect(target.deliveries).toHaveLength(1);
		} finally {
			target.listener.close();
		}
	});

	it("gives a steer that the run did not take again, as a new turn", async () => {
		const dropped = Promise.withResolvers<boolean>();

		const target = listenAnswers("drop-target", { start: false, session: { cwd: root } }, () =>
			target.replies.length === 1 ? dropped.promise : Promise.resolve(true),
		);

		try {
			await untilSession("drop-target");
			await target.listener.busy(true);
			await send(sendLine("drop-sender", "session:drop-target", "Dropped steer", "drop-send"));
			await until(() => target.replies.length === 1);
			// The run settles without the steer, after a stop or an Esc.
			void target.listener.busy(false);
			dropped.resolve(false);
			await until(() => target.replies.length === 2);
			await sleep(500);

			const delivery = {
				source: "entry",
				key: "send:drop-send",
				text: "[from Pi session (session:drop-sender)]\nDropped steer",
			};

			expect(target.replies).toEqual([[delivery], [delivery]]);
		} finally {
			target.listener.close();
		}
	});

	it("refuses a send to a Pi session that the host does not know", async () => {
		await expect(
			request(sendLine("lost-sender", "session:lost", "Lost", "lost-send"), { start: false }),
		).rejects.toThrow("Unknown subagent: session:lost");
	});
});
