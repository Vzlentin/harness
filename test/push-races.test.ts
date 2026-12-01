/**
 * The races of the push between the take of a sweep and the commit of its input. A test entry has an input hook that
 * holds one push to one conversation: that is the slow step between the take and the commit, as the input hooks of a
 * real entry, such as the digest of the projects entry, can make it.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { request } from "../src/client/client.ts";
import type { Host } from "../src/host/run.ts";
import { setEntry } from "../src/protocol/entries.ts";
import type { Delivery } from "../src/protocol/requests.ts";
import {
	called,
	gates,
	listenAnswers,
	root,
	setUp,
	spawnAs,
	spawnWithId,
	startHost,
	tearDown,
	until,
	untilState,
} from "./helpers.ts";

/** What the entry of the tests shares with them, through `globalThis`, since the host runs in this process. */
type Shared = {
	/** The conversation whose next input the hook holds, once it is set. */
	holdFor?: string;
	/** True while the hook holds an input. */
	holding: boolean;
	/** Releases the held input. */
	release: PromiseWithResolvers<void>;
};

const shared: Shared = { holding: false, release: Promise.withResolvers() };

Object.assign(globalThis, { pushRaces: shared });

/** The entry of the tests: an input hook that holds the next input of `holdFor` until the test releases it. */
const HOLD_ENTRY = `export default function holdEntry() {
	const shared = globalThis.pushRaces;
	return {
		extensions: [],
		input: {
			kind: "push-races-hold",
			run: async ({ conversation }) => {
				if (shared.holdFor !== conversation) return;
				shared.holdFor = undefined;
				shared.holding = true;
				await shared.release.promise;
				shared.holding = false;
			},
		},
		close: async () => {},
	};
}
`;

/** Holds the next input of `conversation` in the hook, with a new release. */
function holdNext(conversation: string): void {
	shared.release = Promise.withResolvers();
	shared.holdFor = conversation;
}

/** The texts of the deliveries of `deliveries` for the child `handle`, one on each line. */
function childText(deliveries: readonly Delivery[], handle: string): string {
	return deliveries
		.flatMap((delivery) => (delivery.source === "child" && delivery.handle === handle ? [delivery.text] : []))
		.join("\n");
}

let host: Host | undefined;

beforeAll(async () => {
	await setUp();
	const module = join(root, "push-races-entry.mjs");
	await writeFile(module, HOLD_ENTRY);
	setEntry("push-races", module);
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
			expect(text.split("Answer to Races final steer").length - 1).toBe(1);
		} finally {
			answers.listener.close();
		}
	});
});
