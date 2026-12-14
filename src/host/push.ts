/**
 * The push of the answers of children to their callers, of the answers of the user to their askers, and of the
 * deliveries of the entries to their conversations: a caller in the host gets them as one input after its own turn
 * ends, admitted in the commit that settles them, and another caller as the reply to its open `answers` request.
 */
import type { Socket } from "node:net";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { CommitChange, Conversation, Tx } from "@earendil-works/pi-durable";
import type { Answer, Child, Input, Write } from "../children/library.ts";
import { deliveryText } from "../protocol/labels.ts";
import { type Delivery, errorMessage, HOST_CLOSING } from "../protocol/requests.ts";
import type { Degraded } from "./degraded.ts";
import {
	DELIVERIES_KIND,
	DELIVERY_TTL_MS,
	deliveryRequest,
	expireDeliveries,
	type QueuedDelivery,
	readDeliveries,
	removeDelivery,
	takeBackDelivery,
	waitsDelivery,
} from "./deliveries.ts";
import { beforeInput, type InputHooksHost } from "./input-hooks.ts";
import { CommitPasses } from "./passes.ts";
import {
	type ChildRecord,
	ChildRecords,
	conversationEntry,
	isHeld,
	isPushRequest,
	markReadIn,
	pushRequest,
	recordOf,
	recordsByAge,
	unreadAnswers,
	unreadNotify,
} from "./records.ts";
import {
	agentTurn,
	childOf,
	type Found,
	library,
	type TargetHost,
	turnEnded,
	turnRunning,
	turnRunningIn,
} from "./targets.ts";
import {
	readUserAnswers,
	removeUserAnswer,
	USER_ANSWERS_KIND,
	type UserAnswer,
	waitsUserAnswer,
} from "./user-answers.ts";

const context = BACKGROUND_CONTEXT;

/** What the push uses of the host. */
export type PushHost = TargetHost &
	InputHooksHost & {
		/** The root conversation, which is the host agent. */
		readonly root: Conversation;
		readonly warn: (cause: unknown) => void;
		readonly degraded: Degraded;
		/** How long a delivery to a Pi session waits before it expires. Default `DELIVERY_TTL_MS`. */
		readonly deliveryTtlMs?: number;
	};

/**
 * The socket of a request, and a hook that runs `run` once the reply goes to the socket. `written` resolves once the
 * write ends, with false when it failed.
 */
export type Connection = {
	readonly socket: Socket;
	afterReply(run: (written: Promise<boolean>) => void): void;
};

/** An open `answers` request. */
type Listener = {
	readonly socket: Socket;
	/** Resolves with true at the ack of the reply, or with false when the write failed or the socket closed first. */
	readonly acked: Promise<boolean>;
	readonly resolve: (deliveries: readonly Delivery[]) => void;
	readonly reject: (cause: Error) => void;
};

/**
 * One delivery that a sweep pushes to a caller: the answers of a child, a queued answer of the user, or a delivery of
 * an entry. `key` is the handle of the child, the request ID of the user answer, or the key of the entry delivery and
 * its conversation. Its part of the input has the text `content` and the request ID `requestId`. `stays(tx)` says
 * whether the delivery is still as the sweep took it, and reads documents only. `settle(tx)` marks the answers of the
 * child read, or removes the user answer or the entry delivery from its queue.
 */
type InputPush = {
	readonly key: string;
	readonly content: string;
	readonly requestId: string;
	readonly stays: (tx: Tx) => Promise<boolean>;
	readonly settle: (tx: Tx) => Promise<void>;
};

/** A delivery that also goes in the reply of an `answers` request, as `delivery`. */
type Pending = InputPush & { readonly delivery: Delivery };

/**
 * Where the answers of a caller go: its open `answers` request, or the input of a conversation of the host. `steer` is a
 * Pi session that works (its last `busy` request) with an open `answers` request: only its `send` deliveries go, in the
 * reply, and the others wait for the end of its work. `held` is a conversation of the host whose own turn runs: all its
 * deliveries wait.
 */
type Destination =
	| { readonly kind: "reply" }
	| { readonly kind: "steer" }
	| { readonly kind: "held" }
	| { readonly kind: "input"; readonly found: HostedInput };

/** The end of the next sweep, and a function that stops waiting for it. */
type NextSweep = { readonly ended: Promise<void>; readonly cancel: () => void };

type Entry = readonly [handle: string, record: ChildRecord];

/**
 * A conversation of the host that a push sends input to, and where the input hooks write. `admit` admits an input in
 * the caller's commit, before its first table write.
 */
type HostedInput = Pick<Found, "conversation" | "write"> & {
	readonly admit: (tx: Tx, input: Input) => Promise<void>;
};

/** The failed pushes of a delivery in a row, and when the next try may run. */
type Failure = { readonly count: number; readonly retryAt: number };

/** The wait after the first failed push of a delivery. It doubles after each other failure, up to `MAX_RETRY_MS`. */
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;

/**
 * Pushes the unread answers of each child that is done to its caller. A child is done when its own turn ended and no
 * child of its own holds it. A sweep runs at the start, after each commit that can end a turn or change a record, at
 * the end of each `wait` and `send`, and when an `answers` request opens or its reply is acked or not. Calls for a sweep
 * while one runs give one more sweep. After a push of a child fails, the sweeps skip that child for a time that doubles
 * with each failure, and a timer sweeps again when it ends. The answers of the user go to their askers in the same
 * sweeps, after the answers of the children of the same caller, oldest first, with the same waits, and the deliveries
 * of the entries go after them, oldest first, as input only. A caller in the host gets nothing while its own turn runs:
 * its answers stay unread, so a `wait` gives them, and the sweep at the end of the turn sends them as a new turn. It
 * gets the deliveries of a sweep as one input, which one commit admits and settles, after a second look: no turn of the
 * caller runs, and each delivery is still as the sweep took it. A caller that works, as its last `busy` request says,
 * gets only its `send` deliveries in the reply to its `answers` request, which steer its run, and the others once it
 * stops to work. Another caller gets its deliveries in the reply to its
 * `answers` request, after the same second look, and they become read at the ack of the reply: the next line on its
 * socket. A delivery whose last push failed is the degraded
 * state `push-failed` until a push of it succeeds or it goes, and an asker with answers of the user and no destination
 * is the degraded state `answer-waits` until it gets one or no answer waits for it. Each sweep first removes, in one
 * commit, the deliveries to Pi sessions that waited longer than their time to live and that no reply holds, and a timer
 * sweeps again when the next one expires.
 */
export class Push {
	readonly #host: PushHost;
	/** The number of waits and sends in progress for each handle. A sweep does not push the answers of such a child. */
	readonly #active = new Map<string, number>();
	/**
	 * The deliveries in a reply that its client did not ack yet, by key. A sweep skips them, and a wait waits for those of
	 * its child.
	 */
	readonly #unacked = new Map<string, Promise<void>>();
	/**
	 * The keys of a reply during the commit of its second look, before `#unacked` holds them: the outcome of that commit
	 * can come after a later commit, such as a take-back, ran.
	 */
	readonly #replying = new Set<string>();
	/** The ack of the reply that waits for the next line on each socket. */
	readonly #acks = new Map<Socket, () => void>();
	/** The open `answers` request of each caller that is not a conversation of the host. */
	readonly #listeners = new Map<string, Listener>();
	/** The callers that said with a `busy` request that they work: their `answers` requests get no reply. */
	readonly #busy = new Set<string>();
	/** Called at the end of the next sweep. */
	readonly #sweepEnds = new Set<() => void>();
	/** The deliveries whose last pushes failed, by key. */
	readonly #failures = new Map<string, Failure>();
	readonly #passes: CommitPasses;
	/** The timer of the sweep at the end of the earliest wait of `#failures`, or at the next expiry of a delivery. */
	#retry: ReturnType<typeof setTimeout> | undefined;
	/** The time at which the next delivery to a Pi session expires, as the last sweep saw it. */
	#nextExpiry: number | undefined;
	/** Whether an expiry commit of this push stored the queue, with the `queuedAt` that its migration gave. */
	#stored = false;
	#closed = false;

	/** Writes `cause` as a warning, and gives nothing. */
	readonly #warn = (cause: unknown): undefined => {
		this.#host.warn(cause);

		return undefined;
	};

	constructor(host: PushHost) {
		this.#host = host;
		this.#passes = new CommitPasses(host.harness, endsTurn, () => this.#pass());
	}

	/** Schedules a sweep. */
	schedule(): void {
		this.#passes.request();
	}

	/** Runs `run` while `handle` counts as active, then sweeps: a sweep does not push the answers of an active child. */
	async whileActive<T>(handle: string, run: () => Promise<T>): Promise<T> {
		this.#active.set(handle, (this.#active.get(handle) ?? 0) + 1);

		try {
			return await run();
		} finally {
			const count = (this.#active.get(handle) ?? 1) - 1;

			if (count > 0) this.#active.set(handle, count);
			else this.#active.delete(handle);
			this.schedule();
		}
	}

	/**
	 * The last request of `child` and its answer, once the child is done: its own turn ended and none of its children
	 * holds it. While its children hold it, the child gets their pushes, and the input of each push becomes its last
	 * request. It throws once the push closes.
	 */
	async done(child: Child, signal: AbortSignal): Promise<{ readonly main: string | null; readonly answer: Answer }> {
		const waiting = withAbortSignal(signal, context);
		let main = await child.lastRequest(waiting);
		let answer = await child.settled(waiting, main ?? undefined);

		for (;;) {
			// Listen before the checks, so that a sweep that ends during them is not missed.
			const sweep = this.#nextSweep(signal);

			try {
				const latest = await child.lastRequest(waiting);

				if (latest !== null && latest !== main && isPushRequest(latest)) {
					main = latest;
					answer = await child.settled(waiting, main);
					continue;
				}

				if (!isHeld(await this.#host.harness.snapshot(ChildRecords, waiting), child.id)) return { main, answer };
				await sweep.ended;
			} finally {
				sweep.cancel();
			}

			signal.throwIfAborted();

			if (this.#closed) throw new Error(HOST_CLOSING);
		}
	}

	/**
	 * `ended` resolves at the end of the next sweep, when `signal` aborts, or when the push closes, at once after it.
	 * `cancel()` stops listening.
	 */
	#nextSweep(signal: AbortSignal): NextSweep {
		const { promise, resolve } = Promise.withResolvers<void>();

		if (this.#closed) {
			resolve();

			return { ended: promise, cancel: () => {} };
		}

		const end = () => {
			signal.removeEventListener("abort", end);
			this.#sweepEnds.delete(end);
			resolve();
		};

		this.#sweepEnds.add(end);
		signal.addEventListener("abort", end, { once: true });

		return { ended: promise, cancel: end };
	}

	/**
	 * Resolves once the reply with the answers of `handle` that a push gives is acked or its socket closed, or at once
	 * without one. It rejects with the reason of `signal` when `signal` aborts first.
	 */
	acked(handle: string, signal: AbortSignal): Promise<void> {
		const unacked = this.#unacked.get(handle);

		if (unacked === undefined) return Promise.resolve();
		signal.throwIfAborted();
		const aborted = Promise.withResolvers<void>();
		const abort = () => aborted.reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });

		return Promise.race([unacked, aborted.promise]).finally(() => signal.removeEventListener("abort", abort));
	}

	/**
	 * Settles the reply that waits for its ack on `socket`, if one does: a line that the host reads on the socket of a
	 * reply after the reply is its ack, whatever its type.
	 */
	lineOn(socket: Socket): void {
		this.#acks.get(socket)?.();
	}

	/**
	 * Opens the `answers` request of `caller` on `reply`, in place of an older one, and sweeps. The reply comes with the
	 * next answers that a sweep pushes to the caller. Those answers become read only at the ack of the reply: the next
	 * line that the host reads on its socket. When the write fails, or the socket closes before the ack, they stay unread
	 * for the next request or a `wait`. The older request gets an error reply.
	 */
	listen(caller: string, reply: Connection, signal: AbortSignal): Promise<readonly Delivery[]> {
		const deliveries = Promise.withResolvers<readonly Delivery[]>();
		const ack = Promise.withResolvers<boolean>();
		reply.afterReply((written) => void this.#awaitAck(reply.socket, written).then(ack.resolve));

		const listener: Listener = {
			socket: reply.socket,
			acked: ack.promise,
			resolve: deliveries.resolve,
			reject: deliveries.reject,
		};

		this.#listeners.get(caller)?.reject(new Error("A newer answers request of the same caller replaced this one"));
		this.#listeners.set(caller, listener);
		signal.addEventListener(
			"abort",
			() => {
				if (this.#listeners.get(caller) === listener) this.#listeners.delete(caller);
				// The host aborts with its reason when it closes.
				deliveries.reject(signal.reason instanceof Error ? signal.reason : new Error("The connection closed"));
			},
			{ once: true },
		);
		this.schedule();

		return deliveries.promise;
	}

	/**
	 * Keeps whether `caller` works, as its last `busy` request says. While it works, its open `answers` request gets only
	 * its `send` deliveries, so the others stay unread for a `wait`. When it stops to work, a sweep gives them in one
	 * reply.
	 */
	busy(caller: string, busy: boolean): void {
		if (busy) this.#busy.add(caller);
		else {
			this.#busy.delete(caller);
			this.schedule();
		}
	}

	/** Whether `caller` works, as its last `busy` request says. */
	works(caller: string): boolean {
		return this.#busy.has(caller);
	}

	/**
	 * Waits for the ack of the reply that the host wrote on `socket`: true at the next line on the socket, or false when
	 * the write failed or the socket closed first. A line before the write is not an ack, because the client could not
	 * read the reply yet.
	 */
	#awaitAck(socket: Socket, written: Promise<boolean>): Promise<boolean> {
		const acked = Promise.withResolvers<boolean>();

		const end = (ok: boolean) => {
			if (this.#acks.get(socket) !== ack) return;
			this.#acks.delete(socket);
			socket.off("close", closed);
			acked.resolve(ok);
		};

		const ack = () => end(true);
		const closed = () => end(false);
		this.#acks.set(socket, ack);
		socket.once("close", closed);
		void written.then((ok) => {
			if (!ok) closed();
		});

		return acked.promise;
	}

	/** Whether a reply is in its second look, waits for its ack, or settles its deliveries. */
	delivering(): boolean {
		return this.#unacked.size > 0 || this.#replying.size > 0;
	}

	/** Whether `socket` has an open `answers` request. */
	listens(socket: Socket): boolean {
		return [...this.#listeners.values()].some((listener) => listener.socket === socket);
	}

	/**
	 * Stops the sweeps, and wakes each `done()` that waits for one, which then throws. It resolves once the sweep in
	 * progress ends, and each reply in `#unacked` gets its ack or the close of its socket, and its settle commits end.
	 */
	async close(): Promise<void> {
		this.#closed = true;
		const closed = this.#passes.close();
		clearTimeout(this.#retry);
		const ends = [...this.#sweepEnds];
		this.#sweepEnds.clear();

		for (const end of ends) end();
		await closed;

		while (this.#unacked.size > 0) await Promise.allSettled(this.#unacked.values());
	}

	/**
	 * Sweeps, sets the timer of the next retry, and calls the functions that wait for the end of the sweep. The sweep and
	 * the timer use one reading of the clock, so each child that the sweep skips after a failed push gets a timer.
	 */
	async #pass(): Promise<void> {
		const now = Date.now();
		await this.#sweep(now).catch(this.#warn);
		this.#setRetry(now);
		const ends = [...this.#sweepEnds];
		this.#sweepEnds.clear();

		for (const end of ends) end();
	}

	/**
	 * Pushes the answers of the children that are done, oldest child first, then the user answers, oldest first, then the
	 * deliveries of the entries, oldest first, for each caller with a destination.
	 */
	async #sweep(now: number): Promise<void> {
		const state = await this.#host.harness.snapshot(ChildRecords, context);
		const entries: Entry[] = recordsByAge(state);
		const queued = await readUserAnswers(this.#host.harness, context);
		const delivered = await this.#expire(await readDeliveries(this.#host.harness, context), now);

		const keys = new Set([
			...Object.keys(state?.children ?? {}),
			...queued.map(({ id }) => userAnswerRequest(id)),
			...delivered.map(entryDeliveryKey),
		]);

		for (const key of this.#failures.keys()) {
			if (!keys.has(key)) this.#succeed(key);
		}

		// The callers with a delivery that waits after a failed push: their later deliveries wait too, to keep the order.
		const blocked = new Set<string>();
		const done = new Map<string, Entry[]>();

		for (const entry of entries) {
			const [handle, record] = entry;

			if (!unreadNotify(record) || this.#waits(handle, record.caller, blocked, now)) continue;

			if (!this.#active.has(handle) && !this.#unacked.has(handle) && !isHeld(state, record.conversationId))
				done.set(record.caller, [...(done.get(record.caller) ?? []), entry]);
		}

		const asked = new Map<string, UserAnswer[]>();

		for (const answer of queued) {
			const key = userAnswerRequest(answer.id);

			if (this.#waits(key, answer.asker, blocked, now) || this.#unacked.has(key)) continue;
			asked.set(answer.asker, [...(asked.get(answer.asker) ?? []), answer]);
		}

		const fromEntries = new Map<string, QueuedDelivery[]>();

		for (const delivery of delivered) {
			const key = entryDeliveryKey(delivery);

			if (this.#waits(key, delivery.to, blocked, now) || this.#unacked.has(key)) continue;
			fromEntries.set(delivery.to, [...(fromEntries.get(delivery.to) ?? []), delivery]);
		}

		// The askers whose answers of the user wait with no destination; an asker that has one this sweep leaves.
		const waiting = new Set(queued.map(({ asker }) => asker));

		for (const caller of new Set([...done.keys(), ...asked.keys(), ...fromEntries.keys()])) {
			const children = done.get(caller) ?? [];
			const answers = asked.get(caller) ?? [];
			const others = fromEntries.get(caller) ?? [];
			let destination: Destination | undefined;

			try {
				destination = await this.#destination(caller, entries);
			} catch (cause) {
				this.#fail(
					[
						...children.map(([handle]) => handle),
						...answers.map(({ id }) => userAnswerRequest(id)),
						...others.map(entryDeliveryKey),
					],
					cause,
				);

				continue;
			}

			if (destination === undefined) {
				const line = `The answers of the user wait for ${caller}, which has no answers request open`;

				if (answers.length > 0) this.#host.degraded.start("answer-waits", caller, line);
				continue;
			}

			waiting.delete(caller);

			// A held caller has a place for its deliveries: the reply or the input after it stops to work.
			if (destination.kind === "held") continue;

			if (destination.kind === "steer") {
				// A send steers the run of a Pi session, and the other deliveries wait for its end.
				const sends = others.filter((other) => other.steers === true);

				if (sends.length > 0) await this.#reply(caller, sends.map(entryPending));
				continue;
			}

			const reply = destination.kind === "reply";
			const handles = children.map(([handle]) => handle);
			const { pending, stopped } = await this.#pending(handles, answers, reply);
			// The entry deliveries go after the children and the user answers, and wait when one of them stopped.
			const pushes = stopped ? pending : [...pending, ...others.map(entryPending)];

			if (pushes.length === 0) continue;

			if (destination.kind === "reply") await this.#reply(caller, pushes);
			else await this.#push(destination.found, pushes);
		}

		this.#host.degraded.keepOnly("answer-waits", waiting);
	}

	/**
	 * Removes the deliveries of `delivered` that waited longer than the TTL at `now` and that no reply holds, in one commit
	 * that keeps the deliveries to conversations of the host, and keeps the time of the next expiry in `#nextExpiry`. The
	 * first sweep that sees a delivery commits also when none expired, so the store keeps the `queuedAt` that the
	 * migration of the queue gave. A commit that fails is a warning, and the sweep goes on with `delivered`. It gives the
	 * deliveries that stay.
	 */
	async #expire(delivered: QueuedDelivery[], now: number): Promise<QueuedDelivery[]> {
		const ttlMs = this.#host.deliveryTtlMs ?? DELIVERY_TTL_MS;
		const expiring: QueuedDelivery[] = [];

		this.#nextExpiry = undefined;

		for (const delivery of delivered) {
			if (this.#inFlight(entryDeliveryKey(delivery))) continue;

			if (now - delivery.queuedAt > ttlMs) expiring.push(delivery);
			else this.#nextExpiry = Math.min(this.#nextExpiry ?? Infinity, delivery.queuedAt + ttlMs + 1);
		}

		if (expiring.length === 0 && (this.#stored || delivered.length === 0)) return delivered;

		try {
			const removed = await this.#host.harness.commit(
				(tx) => expireDeliveries(tx, this.#host.root.id, expiring),
				context,
			);

			const gone = new Set(removed.map(entryDeliveryKey));
			this.#stored = true;

			return delivered.filter((delivery) => !gone.has(entryDeliveryKey(delivery)));
		} catch (error) {
			this.#warn(error);

			return delivered;
		}
	}

	/** Whether a reply holds the delivery `key`: from the commit of its second look until its ack or the close of its socket. */
	#inFlight(key: string): boolean {
		return this.#replying.has(key) || this.#unacked.has(key);
	}

	/**
	 * Whether the delivery `key` of `caller` waits at `now`: `caller` has an earlier delivery that waits after a failed
	 * push, or this one does, which then holds the later deliveries of `caller` in `blocked`.
	 */
	#waits(key: string, caller: string, blocked: Set<string>, now: number): boolean {
		if ((this.#failures.get(key)?.retryAt ?? 0) > now) blocked.add(caller);

		return blocked.has(caller);
	}

	/**
	 * The deliveries of the children `handles`, oldest child first, then of the user answers `answers`. It stops at the first child
	 * whose answers cannot be taken, and then gives `stopped`, so the later deliveries of the caller keep their order.
	 * Only a `reply` takes the answers of an ended child.
	 */
	async #pending(
		handles: readonly string[],
		answers: readonly UserAnswer[],
		reply: boolean,
	): Promise<{ pending: Pending[]; stopped: boolean }> {
		const pending: Pending[] = [];

		for (const handle of handles) {
			let one: Pending | undefined;

			try {
				one = await this.#take(handle, reply);
			} catch (cause) {
				this.#fail([handle], cause);

				return { pending, stopped: true };
			}

			if (one === undefined) this.#succeed(handle);
			else pending.push(one);
		}

		for (const { id, delivery } of answers) {
			const requestId = userAnswerRequest(id);

			pending.push({
				key: requestId,
				content: deliveryText(delivery),
				delivery,
				requestId,
				stays: (tx) => waitsUserAnswer(tx, id),
				settle: (tx) => removeUserAnswer(tx, id),
			});
		}

		return { pending, stopped: false };
	}

	/**
	 * Where the answers for `caller` go: its open `answers` request, else the input of a conversation of the host (a
	 * child, the host agent, or another conversation of the children library, such as a child of a task), which resumes
	 * an ended one. `steer` for a Pi session that works with an open request, and `held` for a conversation of the host
	 * whose own turn runs. Nothing for another caller, such as a Pi session without an open request: its deliveries
	 * wait.
	 */
	async #destination(caller: string, entries: readonly Entry[]): Promise<Destination | undefined> {
		if (this.#listeners.has(caller)) return this.#busy.has(caller) ? { kind: "steer" } : { kind: "reply" };
		const found = await this.#found(caller, entries);

		if (found === undefined) return undefined;

		if (await turnRunning(this.#host.harness, found.conversation.id)) return { kind: "held" };

		return { kind: "input", found };
	}

	/**
	 * Gives `pushes` to the conversation `found` as one input, after the input hooks. One commit admits the input and
	 * settles its deliveries, so the input and the settles are stored together or not at all. That commit admits nothing
	 * while a turn of `found` runs: the sweep at its end pushes again. It leaves out each delivery that changed since
	 * the take, such as the answers of a child that a `wait` read: the next sweep takes it again. The parts keep their
	 * order, joined by a blank line, and the request ID of the input is the request IDs of the parts, joined by a space.
	 * The input steers a turn that starts before the admission, and stays queued when that turn is aborted.
	 */
	async #push(found: HostedInput, pushes: readonly InputPush[]): Promise<void> {
		const keys = pushes.map(({ key }) => key);
		let held: boolean;

		try {
			await beforeInput(this.#host, found);
			held = await this.#host.harness.commit(async (tx) => {
				if (await turnRunningIn(tx, found.conversation.id)) return true;
				const staying = await stayingIn(tx, pushes);

				if (staying.length === 0) return false;

				await found.admit(tx, {
					type: "input",
					content: staying.map(({ content }) => content).join("\n\n"),
					whenBusy: "steer",
					onAbort: "keep",
					requestId: staying.map(({ requestId }) => requestId).join(" "),
				});

				for (const { settle } of staying) await settle(tx);

				return false;
			}, context);
		} catch (cause) {
			this.#fail(keys, cause);

			return;
		}

		if (!held) for (const key of keys) this.#succeed(key);
	}

	/** Forgets the failed pushes of the delivery `key`, and ends its degraded state `push-failed`. */
	#succeed(key: string): void {
		this.#failures.delete(key);
		this.#host.degraded.end("push-failed", key);
	}

	/**
	 * Counts a failed push of each of the deliveries `keys`, starts their degraded state `push-failed`, and writes `cause`
	 * as a warning.
	 */
	#fail(keys: readonly string[], cause: unknown): void {
		const now = Date.now();

		for (const key of keys) {
			const count = (this.#failures.get(key)?.count ?? 0) + 1;
			const wait = Math.min(FIRST_RETRY_MS * 2 ** (count - 1), MAX_RETRY_MS);
			this.#failures.set(key, { count, retryAt: now + wait });
			this.#host.degraded.start("push-failed", key, `The push of ${key} failed: ${errorMessage(cause)}`);
		}

		this.#host.warn(cause);
	}

	/**
	 * Sets the timer of a sweep at the earliest wait of `#failures` that had not ended at `now`, the time of the last
	 * sweep, or at the next expiry of a delivery, in place of the last timer.
	 */
	#setRetry(now: number): void {
		clearTimeout(this.#retry);
		this.#retry = undefined;
		const retries = [...this.#failures.values()].flatMap(({ retryAt }) => (retryAt > now ? [retryAt] : []));
		const next = Math.min(...retries, this.#nextExpiry ?? Infinity);

		if (!Number.isFinite(next) || this.#closed) return;
		this.#retry = setTimeout(() => this.schedule(), Math.max(0, next - Date.now()));
		// The timer alone does not keep the host running.
		this.#retry.unref();
	}

	/**
	 * Takes the entry delivery `key` of `to` back from the queue in `tx` when it waits there, and keeps its key as sent.
	 * It gives whether it took it. It takes nothing and gives false while a reply writes the delivery, until the ack of the
	 * reply or the close of its socket.
	 */
	async takeBack(tx: Tx, key: string, to: string): Promise<boolean> {
		if (this.#inFlight(entryDeliveryKey({ key, to }))) return false;

		return takeBackDelivery(tx, key, to);
	}

	/** The conversation of `caller` when it is a conversation of the host, with its input and its writes. */
	async #found(caller: string, entries: readonly Entry[]): Promise<HostedInput | undefined> {
		if (caller === String(this.#host.root.id)) {
			const root = await this.#host.agent();
			const turn = agentTurn(this.#host.place, root);

			return hostedInput(root, (tx, input) => turn.sendIn(tx, input));
		}

		const parent = conversationEntry(entries, caller);

		if (parent !== undefined) {
			const child = await childOf(this.#host, parent[1]);

			return hostedInput(child.conversation, (tx, input) => child.sendIn(tx, input));
		}

		const inspected = await library.inspect(this.#host.place, caller, context);

		if (inspected === undefined) return undefined;

		return hostedInput(inspected.conversation, (tx, input) => inspected.inputIn(tx, input));
	}

	/**
	 * Replies to the open `answers` request of `caller` with `pending`, in order, after a second look: it leaves out each
	 * delivery that changed since the take, as the commit of an input does, and a child whose `wait` or `send` started
	 * since. When nothing stays, the request stays open. Each delivery that goes settles in a commit of its own at the
	 * ack of the reply. Until the ack, or the close of the socket, which leaves it unread, it is in `#unacked`.
	 */
	async #reply(caller: string, pending: readonly Pending[]): Promise<void> {
		const keys = pending.map(({ key }) => key);
		let staying: Pending[];

		// The code after the commit is synchronous until `#unacked` holds the keys that go.
		for (const key of keys) this.#replying.add(key);

		try {
			staying = await this.#host.harness.commit((tx) => stayingIn(tx, pending), context);
		} catch (cause) {
			this.#fail(keys, cause);

			return;
		} finally {
			for (const key of keys) this.#replying.delete(key);
		}

		// A `wait` or a `send` that started after the commit reads the same answers: leave them to it.
		const sent = staying.filter(({ key }) => !this.#active.has(key) && !this.#unacked.has(key));
		const listener = this.#listeners.get(caller);

		if (sent.length === 0 || listener === undefined) return;
		this.#listeners.delete(caller);

		for (const { key } of sent) this.#succeed(key);

		const settled = listener.acked.then(async (ok) => {
			if (!ok) return;

			for (const { settle } of sent) await this.#host.harness.commit(settle, context).catch(this.#warn);
		});

		for (const { key } of sent) {
			const done: Promise<void> = settled.finally(() => {
				if (this.#unacked.get(key) === done) this.#unacked.delete(key);
				this.schedule();
			});

			this.#unacked.set(key, done);
		}

		listener.resolve(sent.map(({ delivery }) => delivery));
	}

	/**
	 * The unread answers of `handle` once its turn ended, as `wait` gives them, from its record at the take; nothing when
	 * no answer is new. Input from a mirror session sends nothing up: its turn is not the main request, the caller's last
	 * request is. The answers of an ended child go only in a `reply`, to a Pi session whose end ended it: as input, they
	 * would resume an ended parent. The push stays while the record keeps its `read` and its requests, the child keeps
	 * its last request, and no wait, send or reply of the child is in progress.
	 */
	async #take(handle: string, reply: boolean): Promise<Pending | undefined> {
		const record = recordOf(await this.#host.harness.snapshot(ChildRecords, context), handle);

		if (record === undefined) return undefined;
		const child = await childOf(this.#host, record);
		const state = await child.state(context);

		if (state === "busy" || (state === "ended" && !reply)) return undefined;
		const last = await child.lastRequest(context);
		const ids = record.requests.map((request) => request.id);

		if (last === null) return undefined;
		const main = ids.includes(last) || isPushRequest(last) ? last : ids.at(-1);

		if (main === undefined) return undefined;
		const answer = await child.settled(context, main);
		const { text, failed, read } = await unreadAnswers(child, handle, record, main, answer, record.requests, context);

		if (read <= record.read) return undefined;

		const delivery: Delivery =
			record.name === undefined
				? { source: "child", handle, text, failed }
				: { source: "child", handle, name: record.name, text, failed };

		return {
			key: handle,
			content: deliveryText(delivery),
			delivery,
			requestId: pushRequest(handle, read),
			stays: async (tx) => {
				if (this.#active.has(handle) || this.#unacked.has(handle)) return false;
				const now = recordOf(await tx.doc(ChildRecords), handle);

				// `addRequest` only appends to the requests, so the same length is the same requests.
				if (now?.read !== record.read || now.requests.length !== record.requests.length) return false;

				return (await child.lastRequestIn(tx)) === last;
			},
			settle: (tx) => markReadIn(tx, handle, read, main),
		};
	}
}

/** The deliveries of `all` that are still as the sweep took them, in order. */
async function stayingIn<T extends Pick<InputPush, "stays">>(tx: Tx, all: readonly T[]): Promise<T[]> {
	const staying: T[] = [];

	for (const one of all) if (await one.stays(tx)) staying.push(one);

	return staying;
}

/**
 * The request ID of the input of the user answer `id`. A repeated push has the same one, which the conversation takes
 * once.
 */
function userAnswerRequest(id: number): string {
	return `user-answer:${id}`;
}

/**
 * The push of the entry delivery `other`, which leaves its queue once it is sent and keeps its key as sent, also when it
 * goes in a `reply`.
 */
function entryPending(other: QueuedDelivery): Pending {
	const delivery: Delivery = { source: "entry", key: other.key, text: other.text };

	return {
		key: entryDeliveryKey(other),
		content: deliveryText(delivery),
		delivery,
		requestId: deliveryRequest(other.key),
		stays: (tx) => waitsDelivery(tx, other.key, other.to),
		settle: (tx) => removeDelivery(tx, other.key, other.to),
	};
}

/** The conversation `conversation` of the host, which `admit` gives input and the input hooks write to. */
function hostedInput(conversation: Conversation, admit: HostedInput["admit"]): HostedInput {
	return {
		conversation,
		admit,
		write: async (write: Write) => {
			await conversation.submit(write, context);
		},
	};
}

/** The key of the entry delivery `delivery` in the sweeps: its key is unique only for its conversation. */
function entryDeliveryKey(delivery: Pick<QueuedDelivery, "key" | "to">): string {
	return `${deliveryRequest(delivery.key)} to ${delivery.to}`;
}

/**
 * Whether `change` can end a turn or change a record: a live document without a run or retired, the `ChildRecords`
 * document, the queue of the user answers, or the queue of the entry deliveries.
 */
function endsTurn(change: CommitChange): boolean {
	if (change.type !== "document") return false;

	if ([ChildRecords.definition.kind, USER_ANSWERS_KIND, DELIVERIES_KIND].includes(change.record.kind)) return true;

	return turnEnded(change);
}
