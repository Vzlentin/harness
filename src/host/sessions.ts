/**
 * The Pi sessions of the host: the callers that opened an `answers` request, each with what it said of itself in its
 * newest request. A session ends when it has no open `answers` socket for `SESSION_END_MS`, and its end ends its
 * children and unserves its folders. The document of the sessions keeps them over a restart of the host, so a session
 * whose listener does not come back after a restart ends too, and the tree shows its node at once.
 */
import type { Socket } from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type Tx } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { boundedReplay } from "../protocol/checkpoint.ts";
import { sameSession, type SessionIdentity } from "../protocol/requests.ts";
import { ChildRecords } from "./records.ts";
import { type EndHost, endChildren } from "./targets.ts";

const context = BACKGROUND_CONTEXT;

/** How long a session may have no open `answers` socket before it ends. */
export const SESSION_END_MS = 30_000;

/** A Pi session of the host, and what it said of itself in its newest `answers` request, when it said it. */
export type SavedSession = { caller: string; said?: SessionIdentity };

/** Version 1 of the document of the sessions: the callers only. */
const SessionsV1 = Type.Object({ callers: Type.Array(Type.String()) });

/**
 * The callers that opened an `answers` request and whose end did not run yet, in the order the host first saw them.
 * The migration from version 1 gives each caller no `said`.
 */
export const SessionsDoc = defineDoc<{ sessions: SavedSession[] }>({
	kind: "subagent.sessions",
	version: 2,
	scope: "session",
	checkpointWhen: boundedReplay,
	initial: () => ({ sessions: [] }),
	migrate: (value) => ({ sessions: Value.Parse(SessionsV1, value).callers.map((caller) => ({ caller })) }),
});

/** The Pi session `caller` of the host, as the document of the sessions says in `tx`, or nothing. */
export async function savedSession(tx: Tx, caller: string): Promise<SavedSession | undefined> {
	return (await tx.doc(SessionsDoc)).sessions.find((session) => session.caller === caller);
}

/** The Pi sessions of the store of `harness`, in the order the host first saw them. */
export async function savedSessions(harness: Harness): Promise<readonly SavedSession[]> {
	return (await harness.snapshot(SessionsDoc, context))?.sessions ?? [];
}

/**
 * What the sessions need of the host: the end of children, a warning, and `sessionEnded`, which unserves the folders of
 * an ended session.
 */
type SessionsHost = EndHost & {
	readonly warn: (cause: unknown) => void;
	readonly sessionEnded: (caller: string) => Promise<void>;
};

/**
 * The sessions of the host and the timers of their ends. The end of a session closes its children and their subtrees,
 * and marks read the records of the subtrees only, so the session gets the answers of its own children when it comes
 * back.
 */
export class Sessions {
	readonly #host: SessionsHost;
	readonly #endMs: number;
	/** The callers of the document, each with what it said of itself. */
	readonly #saids: Map<string, SessionIdentity | undefined>;
	/** The open `answers` sockets of each caller. */
	readonly #sockets = new Map<string, Set<Socket>>();
	/** The number of the newest listen of each caller, so an end removes a caller only when no listen came after its start. */
	readonly #gen = new Map<string, number>();
	/** The count of all the listens, which numbers each listen. */
	#listens = 0;
	readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
	/** The ends in progress, which `close()` awaits. */
	readonly #ending = new Set<Promise<void>>();
	#closed = false;

	private constructor(host: SessionsHost, endMs: number, sessions: readonly SavedSession[]) {
		this.#host = host;
		this.#endMs = endMs;
		this.#saids = new Map(sessions.map(({ caller, said }) => [caller, said]));

		// The delay of a saved session counts from the start of the host.
		for (const { caller } of sessions) this.#startTimer(caller);
	}

	/** The sessions of the store of `host`, each with a timer that ends it after `endMs`, unless its listener is back. */
	static async open(host: SessionsHost, endMs: number): Promise<Sessions> {
		return new Sessions(host, endMs, await savedSessions(host.harness));
	}

	/**
	 * Counts `socket` as an open `answers` socket of `caller`, until it closes, and keeps `said`, what the caller says of
	 * itself in this request, in place of what it said before. It commits only a new caller or a change of `said`.
	 */
	async listen(caller: string, socket: Socket, said?: SessionIdentity): Promise<void> {
		if (this.#closed) return;
		this.#gen.set(caller, ++this.#listens);
		const sockets = this.#sockets.get(caller) ?? new Set<Socket>();

		// A destroyed socket is closed: it does not count, and its `close` event can be gone already.
		if (!socket.destroyed && !sockets.has(socket)) {
			sockets.add(socket);
			socket.once("close", () => this.#socketClosed(caller, socket));
		}

		if (sockets.size > 0) {
			this.#sockets.set(caller, sockets);
			clearTimeout(this.#timers.get(caller));
			this.#timers.delete(caller);
		} else if (!this.#timers.has(caller)) this.#startTimer(caller);

		const known = this.#saids.has(caller);
		const earlier = this.#saids.get(caller);

		if (known && sameSession(earlier, said)) return;
		this.#saids.set(caller, said);

		try {
			await this.#host.harness.commit(async (tx) => {
				const doc = await tx.doc(SessionsDoc);
				// The newest value, when listens of the caller commit out of order. The open socket of this listen keeps the
				// caller in the map.
				const newest = this.#saids.get(caller);
				const session: SavedSession = newest === undefined ? { caller } : { caller, said: newest };
				const index = doc.sessions.findIndex((saved) => saved.caller === caller);

				if (index === -1) doc.sessions.push(session);
				else doc.sessions[index] = session;
			}, context);
		} catch (cause) {
			if (this.#saids.get(caller) === said) {
				if (known) this.#saids.set(caller, earlier);
				else this.#saids.delete(caller);
			}

			throw cause;
		}
	}

	/** Stops the timers, ignores the later socket closes, and waits for the ends in progress. */
	async close(): Promise<void> {
		this.#closed = true;

		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		await Promise.allSettled(this.#ending);
	}

	#socketClosed(caller: string, socket: Socket): void {
		const sockets = this.#sockets.get(caller);
		sockets?.delete(socket);

		if (this.#closed || (sockets?.size ?? 0) > 0) return;
		this.#sockets.delete(caller);
		this.#startTimer(caller);
	}

	#startTimer(caller: string): void {
		clearTimeout(this.#timers.get(caller));
		const timer = setTimeout(() => this.#fire(caller), this.#endMs);
		// The timer alone does not keep the host running.
		timer.unref();
		this.#timers.set(caller, timer);
	}

	#fire(caller: string): void {
		this.#timers.delete(caller);

		if (this.#closed || this.#sockets.has(caller)) return;

		const ending: Promise<void> = this.#end(caller)
			.catch(this.#host.warn)
			.finally(() => this.#ending.delete(ending));

		this.#ending.add(ending);
	}

	/**
	 * Ends the children of `caller` and unserves its folders, then removes it from the document, unless its listener
	 * came back during the end: an end that started finishes. The only guard is the listen number: a listen after the
	 * start of the end keeps the caller and what it said.
	 */
	async #end(caller: string): Promise<void> {
		const { harness } = this.#host;
		const gen = this.#gen.get(caller);
		const state = await harness.snapshot(ChildRecords, context);
		const records = Object.values(state?.children ?? {}).filter((record) => record.caller === caller);

		await endChildren(this.#host, records, { keepAnswers: true });
		await this.#host.sessionEnded(caller);

		await harness.commit(async (tx) => {
			if (this.#gen.get(caller) !== gen) return;
			const doc = await tx.doc(SessionsDoc);
			doc.sessions = doc.sessions.filter((saved) => saved.caller !== caller);
			this.#saids.delete(caller);
			this.#gen.delete(caller);
		}, context);
	}
}
