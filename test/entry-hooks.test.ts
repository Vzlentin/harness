import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { Children, Place } from "../src/children/library.ts";
import { connect, request, requestEntry } from "../src/client/client.ts";
import { addAsks, answerAsks } from "../src/host/asks.ts";
import type { Host } from "../src/host/run.ts";
import { entriesPath, readEntries, setEntry } from "../src/protocol/entries.ts";
import { MAIN_HOST } from "../src/protocol/hosts.ts";
import { statePaths } from "../src/protocol/paths.ts";
import { askGroup, type Delivery } from "../src/protocol/requests.ts";
import {
	answer,
	called,
	contexts,
	inputAgent,
	listenAnswers,
	openAnswers,
	openDurableHost,
	root,
	round,
	setSettings,
	setUp,
	spawnAs,
	startHost,
	tearDown,
	until,
	within,
} from "./helpers.ts";

const TYPEBOX = import.meta.resolve("typebox");
const CHORD_CONTEXT = import.meta.resolve("@earendil-works/chord/context");

/** The module of the entry that serves the parley asks. */
const PARLEY_ASKS_MODULE = fileURLToPath(new URL("fixtures/parley-asks.ts", import.meta.url));

/** What the entry of the tests shares with them, through `globalThis`, since it runs in this process. */
type Shared = {
	/** The conversations that the input hook saw, in order. */
	inputs: string[];
	/** The heads that the input hook saw, in order. */
	heads: (string | undefined)[];
	/** Whether the input hook writes a second entry, which fails. */
	twice: boolean;
	/** The children library and the place of the host, from the handles of the entry. */
	handles?: { readonly children: Children; readonly place: Place };
	/** The events that the handler of the answered asks got, in order. */
	events: { key: string; ask: { id: number } }[];
	/** What the handler does with an event after it records it. */
	handle: (event: { key: string; ask: { id: number } }, options: { signal: AbortSignal }) => Promise<void>;
	/** The error of a delivery before the host opens. */
	beforeOpen: string;
};

const shared: Shared = { inputs: [], heads: [], twice: false, events: [], handle: async () => {}, beforeOpen: "" };

Object.assign(globalThis, { harnessEntryHooks: shared });

/** The entry of the tests: an input hook, a handler of the answered asks, and a request type that delivers. */
const HOOKS_ENTRY = `import { Type } from ${JSON.stringify(TYPEBOX)};
import { BACKGROUND_CONTEXT } from ${JSON.stringify(CHORD_CONTEXT)};
export default function hooksEntry(handles) {
	const shared = globalThis.harnessEntryHooks;
	shared.handles = handles;
	const inCommit = async (run) => {
		let value;
		await handles.place.store.commit(async (tx) => {
			value = await run(tx);
		}, BACKGROUND_CONTEXT);
		return value;
	};
	// Before the host opens, no commit gives a Tx, so the delivery gets a stand-in that it must not reach.
	handles
		.deliver({}, { key: "early", to: "1", text: "Early" })
		.catch((error) => (shared.beforeOpen = error.message));
	return {
		extensions: [],
		input: {
			kind: "fixture",
			run: async ({ conversation, head, write }) => {
				shared.inputs.push(conversation);
				shared.heads.push(head);
				const key = String(shared.inputs.length);
				await write({ key, kind: "fixture.note", text: "Hook for " + conversation });
				if (shared.twice) await write({ key: key + "b", kind: "fixture.note", text: "Twice for " + conversation });
			},
		},
		answeredAsk: async (event, options) => {
			shared.events.push(event);
			await shared.handle(event, options);
		},
		requests: [
			{
				type: "fixture.deliver",
				schema: Type.Object({ key: Type.String(), to: Type.String(), text: Type.String(), fail: Type.Boolean() }),
				passive: () => false,
				handle: ({ key, to, text, fail }) =>
					inCommit(async (tx) => {
						const queued = await handles.deliver(tx, { key, to, text });
						if (fail) throw new Error("The commit of the entry fails");
						return queued;
					}),
			},
			{
				type: "fixture.takeBack",
				schema: Type.Object({ key: Type.String(), to: Type.String() }),
				passive: () => false,
				handle: ({ key, to }) => inCommit((tx) => handles.takeBack(tx, key, to)),
			},
		],
		close: async () => {},
	};
}
`;

let host: Host | undefined;

/** Stops the host, and starts it again. */
async function restart(): Promise<void> {
	await host?.close();
	host = await startHost();
}

/**
 * Asks the entry to deliver `text` to `to` once for `key`, in a commit that fails after the delivery when `fail` is true.
 * It gives whether the entry queued it, and throws the error of the reply.
 */
async function deliver(key: string, to: string, text: string, fail = false): Promise<JsonValue | undefined> {
	return requestEntry({ type: "fixture.deliver", key, to, text, fail }, { start: false });
}

/** Asks the entry to take the delivery `key` of `to` back, and gives whether it took it. */
async function takeBack(key: string, to: string): Promise<JsonValue | undefined> {
	return requestEntry({ type: "fixture.takeBack", key, to }, { start: false });
}

/** Sends `message` to the child `handle` of `caller`, with no push of its answers. */
async function sendTo(caller: string, handle: string, message: string): Promise<void> {
	const send = {
		type: "send",
		requestId: `${caller}:${message}`,
		caller,
		handle,
		message,
		followUp: false,
		notify: false,
	} as const;

	await request(send, { start: false });
}

/** The conversation `id` of the host, through the handles of the entry. */
async function hostedConversation(id: string): Promise<Conversation> {
	if (shared.handles === undefined) throw new Error("the entry did not load");
	const found = await shared.handles.children.inspect(shared.handles.place, id, BACKGROUND_CONTEXT);

	if (found === undefined) throw new Error(`no conversation ${id}`);

	return found.conversation;
}

/** The ID of the newest entry of `conversation` that starts a context, a compaction or a reset. */
async function newestHead(conversation: Conversation): Promise<string | undefined> {
	const page = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
	const marker = page.items.find((entry) => entry.head !== undefined);

	return marker === undefined ? undefined : String(marker.id);
}

/** Sends `message` to the host agent, and gives its conversation ID, which the input hook saw. */
async function agentConversation(message: string): Promise<string> {
	const client = await connect({ start: false });

	if (client === undefined) throw new Error("no host");

	try {
		await inputAgent(client, message);
	} finally {
		client.close();
	}

	await until(() => contexts.has(message));

	return shared.inputs.at(-1) ?? "";
}

/** Writes a new ask of the caller `pi-asker`, answers it as the user, and gives its ID. */
async function answeredAsk(title: string): Promise<number> {
	const written = await round("pi-asker", undefined, [{ title }]);
	const id = written.asks[0]?.id ?? 0;
	await answer([{ id, answer: "own", label: "Yes", words: ["yes"] }]);

	return id;
}

/** Runs `write` on the store of the main host while the host is closed, and starts the host again. */
async function offline(write: (harness: Awaited<ReturnType<typeof openDurableHost>>) => Promise<void>): Promise<void> {
	await host?.close();
	host = undefined;
	const harness = await openDurableHost(join(statePaths(MAIN_HOST).dir, "durable.sqlite"), []);

	try {
		await write(harness);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}

	host = await startHost();
}

// SAFETY: with no vault, the answers add no todo, so they never read the conversation of the host agent.
const NO_ROOT = 1 as ConversationId;

/** The keys of the events that the handler got for the ask `id`. */
function keysOf(id: number): string[] {
	return shared.events.filter((event) => event.ask.id === id).map((event) => event.key);
}

beforeAll(async () => {
	await setUp();
	// A compaction keeps no recent message, so the short transcript of a child has one to make.
	await setSettings({ compaction: { keepRecentTokens: 0 } });
	const module = join(root, "hooks-entry.mjs");
	await writeFile(module, HOOKS_ENTRY);
	setEntry("hooks", module);
	host = await startHost();
});

afterAll(async () => {
	await host?.close();
	await tearDown();
});

describe("the input hook of an entry", { timeout: 30_000 }, () => {
	it("writes its entry before the prompt of a spawn, of a send to a child, and of an input to the agent", async () => {
		const child = await spawnAs("pi-hooks", "Hooked spawn", { notify: false });
		await until(() => contexts.has("Hooked spawn"));
		const conversation = shared.inputs.at(-1);
		expect(contexts.get("Hooked spawn")?.slice(-2)).toEqual([`Hook for ${conversation}`, "Hooked spawn"]);

		const send = {
			type: "send",
			requestId: "pi-hooks:send",
			caller: "pi-hooks",
			handle: child.handle,
			message: "Hooked send",
			followUp: false,
			notify: false,
		} as const;

		await request(send, { start: false });
		await until(() => contexts.has("[from Pi session (session:pi-hooks)]\nHooked send"));
		expect(shared.inputs.at(-1)).toBe(conversation);

		expect(contexts.get("[from Pi session (session:pi-hooks)]\nHooked send")?.slice(-2)).toEqual([
			`Hook for ${conversation}`,
			"[from Pi session (session:pi-hooks)]\nHooked send",
		]);

		const agent = await agentConversation("Hooked input");
		expect(agent).not.toBe(conversation);
		expect(contexts.get("Hooked input")?.slice(-2)).toEqual([`Hook for ${agent}`, "Hooked input"]);
	});

	it("gets the newest head after a compaction and a reset, and writes at most one entry", async () => {
		const child = await spawnAs("pi-heads", "Heads spawn", { notify: false });
		await until(() => called("Heads spawn") === 1);
		const id = shared.inputs.at(-1) ?? "";
		expect(shared.heads.at(-1)).toBeUndefined();
		const conversation = await hostedConversation(id);

		await conversation.compact(undefined, BACKGROUND_CONTEXT);

		const compacted = await vi.waitFor(
			async () => (await newestHead(conversation)) ?? Promise.reject(new Error("no head")),
		);

		await sendTo("pi-heads", child.handle, "After the compaction");
		await until(() => called("[from Pi session (session:pi-heads)]\nAfter the compaction") === 1);
		expect(shared.heads.at(-1)).toBe(compacted);

		await conversation.reset(undefined, BACKGROUND_CONTEXT);

		const reset = await vi.waitFor(async () => {
			const head = await newestHead(conversation);

			return head !== undefined && head !== compacted ? head : Promise.reject(new Error("no new head"));
		});

		await sendTo("pi-heads", child.handle, "After the reset");
		await until(() => called("[from Pi session (session:pi-heads)]\nAfter the reset") === 1);
		expect(shared.heads.at(-1)).toBe(reset);

		shared.twice = true;

		try {
			await sendTo("pi-heads", child.handle, "Write twice");
			await until(() => called("[from Pi session (session:pi-heads)]\nWrite twice") === 1);
		} finally {
			shared.twice = false;
		}

		expect(contexts.get("[from Pi session (session:pi-heads)]\nWrite twice")?.slice(-2)).toEqual([
			`Hook for ${id}`,
			"[from Pi session (session:pi-heads)]\nWrite twice",
		]);
	});
});

describe("the answered asks", { timeout: 30_000 }, () => {
	it("go to the handler with their key, and an event whose handler hangs comes again after a restart", async () => {
		const hung = Promise.withResolvers<void>();
		shared.handle = () => hung.promise;
		const id = await answeredAsk("Hang?");
		await until(() => keysOf(id).length === 1);
		expect(shared.events.at(-1)).toEqual({ key: expect.stringMatching(/^answer:\d+$/), ask: expect.anything() });
		expect(shared.events.at(-1)?.ask).toMatchObject({ id, state: "answered", answer: "own", words: ["yes"] });

		shared.handle = async () => {};

		await restart();
		await until(() => keysOf(id).length === 2);
		const [key, again] = keysOf(id);
		expect(again).toBe(key);
	});

	it("skip an event whose handler throws until the next start", async () => {
		shared.handle = async () => {
			throw new Error("Handler failed");
		};

		const failed = await answeredAsk("Fail?");
		await until(() => keysOf(failed).length === 1);

		shared.handle = async () => {};

		const later = await answeredAsk("Later?");
		await until(() => keysOf(later).length === 1);
		expect(keysOf(failed)).toHaveLength(1);

		await restart();
		await until(() => keysOf(failed).length === 2);
		expect(keysOf(later)).toHaveLength(1);
	});

	it("does not stop an answer of an ask whose parley the store does not have", async () => {
		let id = 0;

		await offline(async (harness) => {
			await harness.commit(async (tx) => {
				const [ask] = await addAsks(tx, [{ input: { title: "Orphan" }, parley: { id: 99, n: 1 } }], "pi-orphan", 1);
				id = ask?.id ?? 0;
				// The asks module does not read the parley: with no option, the ask takes only `own`.
				await expect(
					answerAsks(tx, [{ id, answer: "ok" }], new Set(), "user", { kind: "user" }, NO_ROOT, (answered) =>
						answered.map(askGroup),
					),
				).rejects.toThrow(`Ask ${id} takes own`);
				await answerAsks(
					tx,
					[{ id, answer: "own", label: "Mine" }],
					new Set(),
					"user",
					{ kind: "user" },
					NO_ROOT,
					(answered) => answered.map(askGroup),
				);
			}, BACKGROUND_CONTEXT);
		});

		await until(() => keysOf(id).length === 1);
		expect(shared.events.at(-1)?.ask).toMatchObject({ id, state: "answered", answer: "own", parley: { id: 99, n: 1 } });
	});
});

describe("the deliveries of an entry", { timeout: 30_000 }, () => {
	it("refuse a delivery before the host opens, and to a conversation that the host does not have", async () => {
		expect(shared.beforeOpen).toBe("The host is not open yet");
		await expect(deliver("unknown", "999999", "Nowhere")).rejects.toThrow(
			"999999 is not a conversation or a Pi session of the host",
		);
		await expect(deliver("unknown", "cli", "Nowhere")).rejects.toThrow(
			"cli is not a conversation or a Pi session of the host",
		);
	});

	it("queue a delivery in the commit of the entry, and nothing when that commit fails", async () => {
		const session = "pi-entry-commit";
		const delivery: Delivery = { source: "entry", key: "commit", text: "In the commit" };
		await expect(deliver("commit", session, "In the commit", true)).rejects.toThrow("The commit of the entry fails");
		expect(await deliver("commit", session, "In the commit")).toBe(true);
		expect(await deliver("commit", session, "In the commit")).toBe(false);
		expect(await answersOf(session, async () => {})).toEqual([delivery]);
	});

	it("keep a delivery to a Pi session that the host does not know, and give it when the session opens an answers request", async () => {
		const session = "pi-entry-later";
		expect(await deliver("later", session, "Waits for the session")).toBe(true);
		const delivery: Delivery = { source: "entry", key: "later", text: "Waits for the session" };
		expect(await answersOf(session, async () => {})).toEqual([delivery]);
	});

	it("take back a waiting delivery, which then never goes, and add nothing later for its key", async () => {
		const session = "pi-entry-take-back";
		expect(await deliver("back", session, "Taken back")).toBe(true);
		expect(await takeBack("back", session)).toBe(true);
		expect(await takeBack("back", session)).toBe(false);
		expect(await deliver("back", session, "Taken back")).toBe(false);

		const deliveries = await answersOf(session, async () => {
			await deliver("after", session, "After the take-back");
		});

		expect(deliveries).toEqual([{ source: "entry", key: "after", text: "After the take-back" }]);
	});

	it("wait while a Pi session works, also with a key that looks like a send", async () => {
		const session = "pi-entry-busy";
		const target = listenAnswers(session, { start: false, session: { cwd: root } });

		try {
			await target.listener.busy(true);
			expect(await deliver("send:forged", session, "Not a steer")).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(target.deliveries).toEqual([]);
			await target.listener.busy(false);
			await until(() => target.deliveries.length === 1);
			expect(target.deliveries).toEqual([{ source: "entry", key: "send:forged", text: "Not a steer" }]);
		} finally {
			target.listener.close();
		}
	});

	it("refuse to take back a delivery that a reply is writing", async () => {
		const session = "pi-entry-writing";
		const delivery: Delivery = { source: "entry", key: "writing", text: "Being written" };
		const first = await openAnswers(session);

		try {
			await deliver("writing", session, "Being written");
			expect(await within(first.reply, 5000)).toEqual([delivery]);
			expect(await takeBack("writing", session)).toBe(false);
		} finally {
			first.client.close();
		}

		// The socket closed before the ack of the reply, so the delivery stays for the next answers request.
		expect(await answersOf(session, async () => {})).toEqual([delivery]);
	});

	it("go once for each key to a child and to the agent, after their input hooks, also after a restart", async () => {
		await spawnAs("pi-deliver", "Delivery child", { notify: false });
		await until(() => called("Delivery child") === 1);
		const child = shared.inputs.at(-1) ?? "";
		const agent = await agentConversation("Find the agent");

		for (const to of [child, agent]) {
			await deliver("once", to, `Delivered to ${to}`);
			await deliver("once", to, `Delivered to ${to}`);
			await until(() => called(`Delivered to ${to}`) === 1);
			expect(contexts.get(`Delivered to ${to}`)?.slice(-2)).toEqual([`Hook for ${to}`, `Delivered to ${to}`]);
		}

		await restart();

		for (const to of [child, agent]) {
			await deliver("once", to, `Delivered to ${to}`);
			// The push sends the deliveries of a conversation in order, so the next one comes after the repeat.
			await deliver("after", to, `After ${to}`);
			await until(() => called(`After ${to}`) === 1);
			expect(called(`Delivered to ${to}`)).toBe(1);
		}
	});

	it("go once for each key to a Pi session, in the reply of its answers request, also after a restart", async () => {
		const session = "pi-entry-session";

		const first = await answersOf(session, async () => {
			await deliver("once", session, "To the session");
			await deliver("once", session, "To the session");
		});

		expect(first).toEqual([{ source: "entry", key: "once", text: "To the session" }]);

		const second = await answersOf(session, async () => {
			await deliver("once", session, "To the session");
			await deliver("after", session, "After the session");
		});

		expect(second).toEqual([{ source: "entry", key: "after", text: "After the session" }]);
		await restart();

		const third = await answersOf(session, async () => {
			await deliver("once", session, "To the session");
			await deliver("later", session, "Later to the session");
		});

		expect(third).toEqual([{ source: "entry", key: "later", text: "Later to the session" }]);
	});
});

describe("the ask handler of an entry", { timeout: 30_000 }, () => {
	it("serves a round with a parley frame, which a host with no such handler refuses", async () => {
		const parley = { slug: "fixture-plan", title: "Fixture plan", goal: "Reach the entry." };
		const asks = [{ title: "Where" }, { title: "When" }];
		await expect(round("pi-parley", parley, asks)).rejects.toThrow("no loaded entry serves parley asks");

		// The entry serves every `ask` request of the host, so the test removes it again at its end.
		const entries = readEntries();
		setEntry("parley-asks", PARLEY_ASKS_MODULE);
		await restart();

		try {
			expect(await round("pi-parley", parley, asks)).toMatchObject({
				parleys: [
					{
						parley: { slug: "fixture-plan", title: "Fixture plan", status: "open", by: "pi-parley" },
						asks: [
							{ title: "Where", state: "open", asker: "pi-parley", parley: { n: 1 } },
							{ title: "When", state: "open", asker: "pi-parley", parley: { n: 2 } },
						],
					},
				],
				asks: [],
			});
		} finally {
			await writeFile(entriesPath(), JSON.stringify(entries));
			await restart();
		}
	});
});

/** Opens an `answers` request of the Pi session `caller`, runs `deliver`, and gives the reply once it acked it. */
async function answersOf(caller: string, deliver: () => Promise<void>): Promise<readonly Delivery[]> {
	const client = await connect({ start: false });

	if (client === undefined) throw new Error("no host");

	try {
		const pending = client.request({ type: "answers", caller });
		await deliver();
		const deliveries = await pending;
		// The next line on the socket acks the reply, so the host settles its deliveries.
		await client.request({ type: "busy", caller, busy: false });

		return deliveries;
	} finally {
		client.close();
	}
}
