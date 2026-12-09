import { once } from "node:events";
import { Socket } from "node:net";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import * as durable from "@earendil-works/pi-durable";
import { type ConversationId, Harness, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { Owner, Place } from "../src/children/library.ts";
import { Degraded } from "../src/host/degraded.ts";
import { type Connection, Push } from "../src/host/push.ts";
import { type ChildRecord, ChildRecords, markRead } from "../src/host/records.ts";
import { type SavedSession, Sessions, SessionsDoc, savedSessions } from "../src/host/sessions.ts";
import { library, target } from "../src/host/targets.ts";
import { models, root, setUp, tearDown } from "./helpers.ts";

const faux = { provider: "faux", model: "faux-1" } as const;

let storage: Storage;
let harness: Harness;
let place: Place;
let owner: Extract<Owner, { kind: "detached" }>;

beforeAll(async () => {
	await setUp();
	const registry = durable.createRegistry();
	registry.install(library.extension);
	registry.install(library.answerExtension);
	storage = await openNodeSqliteStorage(join(root, "targets.sqlite"));
	harness = await Harness.open(storage, { models, registry }, context);
	harness.resume();
	place = { store: harness, models, registry: registry.snapshot(), uninherited: [] };
	owner = { kind: "detached", root: await harness.root(context) };
});

afterAll(async () => {
	await harness.close(context);
	await tearDown();
});

/** Writes the record of `handle` in the `ChildRecords` document. */
async function putRecord(handle: string, record: ChildRecord): Promise<void> {
	await harness.commit(async (tx) => {
		(await tx.doc(ChildRecords)).children[handle] = record;
	}, context);
}

async function recordOf(handle: string): Promise<ChildRecord | undefined> {
	return (await harness.snapshot(ChildRecords, context))?.children[handle];
}

describe("read marks", () => {
	it("never moves read back, and keeps the last pushed request", async () => {
		// SAFETY: the marks do not look up the conversation of the record.
		const conversationId = 999 as ConversationId;

		const requests = [
			{ id: "spawn:a", notify: true },
			{ id: "b", notify: true },
		];

		await putRecord("marks", {
			caller: "cli",
			createdAt: "",
			conversationId,
			requests,
			read: 0,
			labels: [],
		});
		await markRead(harness, "marks", 2, "push:marks:2");
		expect(await recordOf("marks")).toMatchObject({ read: 2, pushed: "push:marks:2" });
		await markRead(harness, "marks", 1, "spawn:a");
		expect(await recordOf("marks")).toMatchObject({ read: 2, pushed: "spawn:a" });
	});
});

describe("info", () => {
	it("refuses a conversation without a working directory or without a model", async () => {
		const host = { harness, place, owner, host: "main", agent: async () => owner.root };
		const child = await library.open(place, owner, "t:no-cwd", { root: "test", ...faux }, context);
		const found = await target(host, { kind: "conversation", id: String(child.id) });
		await expect(found.info()).rejects.toThrow(`The conversation ${child.id} has no working directory`);
		const agent = await target(host, { kind: "agent" });
		await expect(agent.info()).rejects.toThrow(`The conversation ${owner.root.id} has no model`);
	});
});

describe("push", () => {
	it("wakes a wait for a held child when it closes, and the wait fails", async () => {
		const child = await library.open(place, owner, "t:held", { root: "test", ...faux, cwd: root }, context);
		// A child of `child` with an unread answer holds it.
		const holder = await library.open(place, owner, "t:holder", { root: "test", ...faux, cwd: root }, context);

		await putRecord("holder", {
			caller: String(child.id),
			createdAt: "",
			conversationId: holder.id,
			requests: [{ id: "never", notify: true }],
			read: 0,
			labels: [],
		});

		const push = new Push({
			harness,
			place,
			owner,
			root: owner.root,
			host: "main",
			agent: async () => owner.root,
			warn: () => {},
			degraded: new Degraded(() => undefined),
			storage,
			inputHooks: [],
		});

		const done = push.done(child, new AbortController().signal);
		await new Promise((resolve) => setTimeout(resolve, 200));
		const closed = push.close();
		const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("still waiting")), 2_000));
		await expect(Promise.race([done, timeout])).rejects.toThrow("The host is closing");
		await closed;
	});
});

/** Runs each commit of the test store through `around`, which gets the real commit, until `mockRestore()`. */
function withCommit(around: <T>(commit: () => Promise<T>) => Promise<T>) {
	const real = harness.commit.bind(harness);

	return vi
		.spyOn(harness, "commit")
		.mockImplementation((change, at, options) => around(() => real(change, at, options)));
}

/** A Push of the test store. */
function pushOn(): Push {
	return new Push({
		harness,
		place,
		owner,
		root: owner.root,
		host: "main",
		agent: async () => owner.root,
		warn: () => {},
		degraded: new Degraded(() => undefined),
		storage,
		inputHooks: [],
	});
}

/**
 * A fake `answers` connection: `written()` says once that the host wrote the reply, and `ack()` sends the next line.
 */
function fakeConnection(push: Push) {
	const socket = new Socket();
	let afterReply: ((written: Promise<boolean>) => void) | undefined;

	return {
		connection: { socket, afterReply: (run) => (afterReply = run) } satisfies Connection,
		written: () => {
			afterReply?.(Promise.resolve(true));
			afterReply = undefined;
		},
		ack: () => push.lineOn(socket),
	};
}

/** Whether `promise` settled within `ms` milliseconds. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	const timeout = new Promise<false>((resolve) => setTimeout(() => resolve(false), ms));

	return Promise.race([
		promise.then(
			() => true,
			() => true,
		),
		timeout,
	]);
}

describe("push close", () => {
	it("waits for the settle of an acked reply, and the delivery is read and not given again", async () => {
		const child = await library.open(place, owner, "t:settle", { root: "test", ...faux, cwd: root }, context);
		await child.ask({ type: "input", content: "Settle me", requestId: "r1" }, context);

		await putRecord("settle", {
			caller: "settle-session",
			createdAt: "",
			conversationId: child.id,
			requests: [{ id: "r1", notify: true }],
			read: 0,
			labels: [],
		});

		// The reply makes its second look in a commit, and after the ack the next commit is the settle: hold each one.
		const releaseLook = Promise.withResolvers<void>();
		const holdingLook = Promise.withResolvers<void>();
		let holdLook = false;
		const release = Promise.withResolvers<void>();
		const holding = Promise.withResolvers<void>();
		let hold = false;

		const push = pushOn();
		const fake = fakeConnection(push);
		const signal = new AbortController();
		let closed: Promise<void> | undefined;
		let reopened: Push | undefined;

		const held = withCommit(async (commit) => {
			// The reply holds its keys while it calls the commit of its second look.
			if (holdLook && push.delivering()) {
				holdLook = false;
				holdingLook.resolve();
				await releaseLook.promise;
			} else if (hold) {
				hold = false;
				holding.resolve();
				await release.promise;
			}

			return commit();
		});

		try {
			expect(push.delivering()).toBe(false);
			holdLook = true;
			const listening = push.listen("settle-session", fake.connection, new AbortController().signal);
			await holdingLook.promise;
			expect(push.delivering()).toBe(true);
			releaseLook.resolve();
			const deliveries = await listening;
			expect(deliveries).toHaveLength(1);
			expect(push.delivering()).toBe(true);
			fake.written();
			hold = true;
			fake.ack();
			await holding.promise;
			expect(push.delivering()).toBe(true);

			closed = push.close();
			expect(await settlesWithin(closed, 200)).toBe(false);
			release.resolve();
			await closed;
			expect(push.delivering()).toBe(false);
			expect(await recordOf("settle")).toMatchObject({ read: 1 });

			reopened = pushOn();
			const again = reopened.listen("settle-session", fakeConnection(reopened).connection, signal.signal);
			expect(await settlesWithin(again, 500)).toBe(false);
			signal.abort();
			await again.catch(() => undefined);
		} finally {
			releaseLook.resolve();
			release.resolve();
			held.mockRestore();
			signal.abort();
			// A reply that waits for its ack ends at the close of its socket, so the close below does not hang.
			fake.written();
			fake.connection.socket.destroy();
			await (closed ?? push.close());
			await reopened?.close();
		}
	});
});

/** A socket that the host destroyed. */
async function destroyedSocket(): Promise<Socket> {
	const socket = new Socket();
	socket.destroy();
	await once(socket, "close");

	return socket;
}

/** The sessions of the test store, ended after `endMs`. */
function sessionsOn(endMs: number): Promise<Sessions> {
	return Sessions.open({ harness, place, owner, agentEnded: async () => {}, warn: () => {} }, endMs);
}

async function savedOf(caller: string): Promise<SavedSession | undefined> {
	return (await savedSessions(harness)).find((session) => session.caller === caller);
}

describe("sessions", () => {
	it("does not count a destroyed socket, so the caller ends after the delay", async () => {
		const sessions = await sessionsOn(100);

		try {
			await sessions.listen("destroyed-session", await destroyedSocket());
			expect(await savedOf("destroyed-session")).toBeDefined();
			await vi.waitFor(async () => expect(await savedOf("destroyed-session")).toBeUndefined(), { timeout: 2_000 });
		} finally {
			await sessions.close();
		}
	});

	it("commits a listen again after its commit failed", async () => {
		let fail = true;

		const failing = withCommit((commit) => {
			if (!fail) return commit();
			fail = false;

			return Promise.reject(new Error("commit failed"));
		});

		const sessions = await sessionsOn(60_000);
		const said = { cwd: "/rollback" };

		try {
			await expect(sessions.listen("rollback-session", new Socket(), said)).rejects.toThrow("commit failed");
			await sessions.listen("rollback-session", new Socket(), said);
			expect(await savedOf("rollback-session")).toEqual({ caller: "rollback-session", said });
		} finally {
			failing.mockRestore();
			await sessions.close();
		}
	});

	it("keeps a caller and what it said when it listens again during its removal", async () => {
		const release = Promise.withResolvers<void>();
		const holding = Promise.withResolvers<void>();
		// The end commits the read marks, then the removal: hold the removal.
		let commits: number | undefined;

		const held = withCommit(async (commit) => {
			if (commits !== undefined && ++commits === 2) {
				holding.resolve();
				await release.promise;
			}

			return commit();
		});

		// No other saved session ends during the test, so the commits that it counts are those of this end.
		await harness.commit(async (tx) => {
			(await tx.doc(SessionsDoc)).sessions = [];
		}, context);

		const sessions = await sessionsOn(100);
		const said = { cwd: "/removal" };

		try {
			const first = new Socket();
			await sessions.listen("removal-session", first, said);
			commits = 0;
			first.emit("close");
			await holding.promise;
			await sessions.listen("removal-session", new Socket(), said);
			release.resolve();
			await sessions.close();
			expect(await savedOf("removal-session")).toEqual({ caller: "removal-session", said });
		} finally {
			release.resolve();
			held.mockRestore();
			await sessions.close();
		}
	});
});
