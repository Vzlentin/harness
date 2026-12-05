/**
 * The races of the push between the take of a sweep and the commit of its input. A test entry has an input hook that
 * holds one push to one conversation: that is the slow step between the take and the commit, as the input hooks of a
 * real entry, such as the digest of the projects entry, can make it.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { request } from "../src/client/client.ts";
import type { Host } from "../src/host/run.ts";
import { setEntry } from "../src/protocol/entries.ts";
import type { Delivery } from "../src/protocol/requests.ts";
import { HOLD_MODULE, holdNext, holdShared } from "./fixtures/hold-entry.ts";
import {
	CLI,
	answerOf,
	called,
	calls,
	cellResults,
	gates,
	listenAnswers,
	root,
	scripts,
	sendTo,
	setUp,
	spawnAs,
	spawnWithId,
	startHost,
	tearDown,
	until,
	untilState,
} from "./helpers.ts";

const shared = holdShared();

/** The texts of the deliveries of `deliveries` for the child `handle`, one on each line. */
function childText(deliveries: readonly Delivery[], handle: string): string {
	return deliveries
		.flatMap((delivery) => (delivery.source === "child" && delivery.handle === handle ? [delivery.text] : []))
		.join("\n");
}

/** The CLI command, for a bash call of the model. */
const CLI_COMMAND = `"${process.execPath}" "${CLI}"`;

/** Waits `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

let host: Host | undefined;

beforeAll(async () => {
	await setUp();
	setEntry("push-races", HOLD_MODULE);
	host = await startHost();
});

afterAll(async () => {
	shared.release.resolve();
	await host?.close();
	await tearDown();
});

describe("the push and a pull of the caller between the take and the commit", { timeout: 60_000 }, () => {
	it("gives each answer once when a steer comes while the model writes its final text, during a held sweep", async () => {
		const { id: parent } = await spawnWithId("races-root");
		gates.set("Races held child", Promise.withResolvers());
		const held = (await spawnAs(parent, "Races held child", { notify: true })).handle;
		await until(() => called("Races held child") === 1);
		const answers = listenAnswers("races-session");

		try {
			// The model call of the child is held by a gate, so the steer comes while it writes its final text.
			gates.set("Races steered child", Promise.withResolvers());
			const steered = (await spawnAs("races-session", "Races steered child", { notify: true })).handle;
			await until(() => called("Races steered child") === 1);
			holdNext(parent);
			gates.get("Races held child")?.resolve();
			await until(() => shared.holding);

			const sent = await request(
				{
					type: "send",
					requestId: "races-final",
					caller: "races-session",
					handle: steered,
					message: "Races final steer",
					followUp: false,
					notify: true,
				},
				{ start: false },
			);

			expect(sent?.verb).toBe("Steered");
			gates.get("Races steered child")?.resolve();
			await untilState(steered, "idle");

			shared.release.resolve();
			await untilState(held, "idle");
			await new Promise((resolve) => setTimeout(resolve, 1500));

			// The spawn and the steer have answers of their own, and each comes once.
			const text = childText(answers.deliveries, steered);
			expect(text.split("Answer to Races steered child").length - 1).toBe(1);
			expect(text.split("Answer to [from Pi session (session:races-session)]\nRaces final steer").length - 1).toBe(1);
		} finally {
			answers.listener.close();
		}
	});

	it("gives the answer of a child once when a wait of its hosted caller runs while the push is held", async () => {
		const { handle: parent, id: parentId } = await spawnWithId("races-wait-session");
		const spawn = `${CLI_COMMAND} spawn --name nested --prompt "Races wait child"`;
		scripts.set("[from Pi session (session:races-wait-session)]\nRaces wait parent", [
			{ name: "bash", arguments: { command: spawn } },
		]);
		gates.set("Task:\nRaces wait child", Promise.withResolvers());
		await sendTo("races-wait-session", parent, "Races wait parent", "races-wait-parent");

		const child = await vi.waitFor(
			async () => {
				const handle = (await request({ type: "list", caller: parentId }, { start: false }))?.[0]?.handle;
				expect(handle).toBeDefined();

				return handle ?? "";
			},
			{ timeout: 10_000 },
		);

		// The bash call of the turn returned; the turn ends with the next model call.
		await until(
			() => cellResults.get("[from Pi session (session:races-wait-session)]\nRaces wait parent")?.length === 1,
		);
		await sleep(300);

		// The parent is idle. The child ends: the sweep takes its answer, and the hook holds the push to the parent.
		holdNext(parentId);
		gates.get("Task:\nRaces wait child")?.resolve();
		await until(() => shared.holding);

		// A turn of the parent, while the push is held: it calls `wait` for the child.
		scripts.set("[from Pi session (session:races-wait-session)]\nRaces wait call", [
			{ name: "bash", arguments: { command: `${CLI_COMMAND} wait ${child}` } },
		]);
		await sendTo("races-wait-session", parent, "Races wait call", "races-wait-call");
		const turn = await answerOf(parent);
		shared.release.resolve();
		await sleep(1500);

		// The wait gave the answer, so no input with it may reach the parent.
		expect(turn).toContain(`${child} finished\n\nAnswer to Task:\nRaces wait child`);
		expect(calls.filter((call) => call.prompt.startsWith(`subagent nested (${child})`))).toEqual([]);
	});

	it("gives the shared answer of a spawn and a steer once when the steer comes between the scan and the take", async () => {
		// A: a child of a hosted conversation. Its push goes through the input hook, which holds the sweep.
		const { id: parentA } = await spawnWithId("races-steer-root");
		gates.set("Races steer A child", Promise.withResolvers());
		const childA = (await spawnAs(parentA, "Races steer A child", { notify: true })).handle;
		await until(() => called("Races steer A child") === 1);

		// B: a younger child of a caller with an open answers request. Its turn runs a bash call until `go` exists.
		const answers = listenAnswers("races-steer-session");

		try {
			const childB = (await spawnAs("races-steer-session", "Task:\nUse a tool", { notify: true })).handle;
			await until(() => called("Task:\nUse a tool") === 1);
			await sleep(300);

			// A ends: a sweep scans both records, with B unread, and stalls on the push of A.
			holdNext(parentA);
			gates.get("Races steer A child")?.resolve();
			await until(() => shared.holding);

			// A send steers into the tool round of B, and B answers the spawn and the steer in one message.
			const sent = await request(
				{
					type: "send",
					requestId: "races-steer",
					caller: "races-steer-session",
					handle: childB,
					message: "Races steer",
					followUp: false,
					notify: true,
				},
				{ start: false },
			);

			expect(sent?.verb).toBe("Steered");
			await writeFile(join(root, "go"), "");
			await until(() => called("[from Pi session (session:races-steer-session)]\nRaces steer") === 1);
			await untilState(childB, "idle");

			shared.release.resolve();
			await untilState(childA, "idle");
			await sleep(1500);

			// One turn answered the spawn and the steer: its text comes once.
			expect(
				childText(answers.deliveries, childB).split(
					"Answer to [from Pi session (session:races-steer-session)]\nRaces steer",
				).length - 1,
			).toBe(1);
		} finally {
			answers.listener.close();
		}
	});
});
