/**
 * The answers of children, and the answers of the user to asks, that the host pushes to a caller that is not a
 * conversation of the host, such as a Pi session, and what the session says of itself in its requests. This module
 * has no runtime import of Pi, chord or pi-durable, so the Pi extension can load it.
 */

import { type Delivery, errorMessage, type Request, sameSession, type SessionIdentity } from "../protocol/requests.ts";
import { type Client, connect, RETRY_DELAYS_MS, request, SHORT_CONNECTION_MS, tryEach } from "./client.ts";

export type AnswersOptions = {
	/** Whether the first try to connect starts the host when none runs. The later tries never do. */
	readonly start: boolean;
	/**
	 * The waits before the tries to connect again after a connection closed. The last one repeats until a try connects.
	 * Default 0, 2 and 5 s.
	 */
	readonly retryDelaysMs?: readonly number[];
	/** Gets the error of each reply that `onDeliveries` threw. The next replies still come. */
	readonly onError: (error: Error) => void;
	/** What the caller says of itself in each `answers` request, which makes it a session node of the tree. */
	readonly session?: SessionIdentity | undefined;
};

type AnswersRequest = Extract<Request, { type: "answers" }>;

/**
 * What the caller did with the deliveries of a reply: nothing to say, so they are taken, or a promise of whether they
 * are taken. Deliveries that are not taken come again in a later reply.
 */
export type Taken = Promise<boolean> | undefined;

/**
 * How a connection of the listener ended: it closed, a connection with a new identity replaced it, or the caller did
 * not take the deliveries of its reply.
 */
type ConnectionEnd = "closed" | "replaced" | "refused";

/**
 * One open `answers` request of `caller`, on a connection of its own, that gives the deliveries of each reply to
 * `onDeliveries`, and each error that `onDeliveries` throws or rejects with to `onError`. When `onDeliveries` gives a
 * promise, the listener acks the reply only once the promise resolves to true. On false, it closes the connection
 * without the ack, so the host gives the deliveries again, and connects again at once. Until `close()`, it connects
 * again after each closed connection, and keeps trying while no host runs. Only the first try can start a host.
 * `busy()` tells the host whether the caller works, and each connection tells it first. Each `answers` request carries
 * the identity that `identify()` last gave. The host marks the deliveries of a reply read at its ack, the next line on
 * its connection. The next `answers` request is that line.
 */
export class AnswerListener {
	readonly #caller: string;
	readonly #onDeliveries: (deliveries: readonly Delivery[]) => Taken;
	readonly #onError: (error: Error) => void;
	readonly #retryDelaysMs: readonly number[];
	readonly #closing = new AbortController();
	#client: Client | undefined;
	/** The connections that a newer one replaced, until their open request gets its reply. */
	readonly #draining = new Set<Client>();
	/** Ends the wait of the current connection as replaced, while one is open. */
	#replace: (() => void) | undefined;
	/** What the caller says of itself, as the option `session` or the last call of `identify()` gives it. */
	#session: SessionIdentity | undefined;
	/** Whether the caller works, as the last call of `busy()` says. */
	#busy = false;
	/** The `busy` requests in progress, which go one at a time, so the host gets them in order. */
	#told: Promise<void> = Promise.resolve();

	constructor(caller: string, onDeliveries: (deliveries: readonly Delivery[]) => Taken, options: AnswersOptions) {
		this.#caller = caller;
		this.#onDeliveries = onDeliveries;
		this.#onError = options.onError;
		this.#retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
		this.#session = options.session;
		void this.#run(caller, options.start);
	}

	/**
	 * Tells the host whether the caller works, with a `busy` request on a connection of its own that starts no host.
	 * While the caller works, the host keeps its answers unread, for a `wait` or for the reply after it stops to work. It
	 * resolves once the host took the request, or once the request failed: the next connection of the listener then
	 * tells the host.
	 */
	busy(busy: boolean): Promise<void> {
		if (busy === this.#busy) return this.#told;
		this.#busy = busy;
		const line = { type: "busy", caller: this.#caller, busy } as const;
		const signal = this.#closing.signal;

		this.#told = this.#told.then(() =>
			request(line, { start: false, signal }).then(
				() => {},
				() => {},
			),
		);

		return this.#told;
	}

	/**
	 * Gives what the caller says of itself from now on. The open `answers` request cannot carry it, because the host
	 * serves the lines of a connection one at a time. So a new connection opens at once with an `answers` request that
	 * carries it, and the host replaces the open request. The old connection stays until its request gets its reply,
	 * which delivers the answers that the host wrote in it, and then closes.
	 */
	identify(session: SessionIdentity): void {
		if (sameSession(session, this.#session)) return;
		this.#session = session;
		this.#replace?.();
	}

	/**
	 * Stops the listener. It drops the connections at once, so that the host does not write a reply that it would then
	 * count as given.
	 */
	close(): void {
		this.#closing.abort();
		const reason = new Error("The answers listener is closed");
		this.#client?.abort(reason);

		for (const client of this.#draining) client.abort(reason);
	}

	async #run(caller: string, start: boolean): Promise<void> {
		const { signal } = this.#closing;
		// The slowest retry, which repeats while no host runs or a host closes each connection at once.
		const slow = [this.#retryDelaysMs.at(-1) ?? 0];
		let delays: readonly number[] = [0];
		let starts = start;

		while (!signal.aborted) {
			const client = await tryEach(delays, signal, async () => {
				const opened = await connect({ start: starts, signal });

				if (opened === undefined) throw new Error("No harness host runs");

				return opened;
			});

			starts = false;

			if (client instanceof Error) {
				delays = slow;
				continue;
			}

			if (signal.aborted) {
				client.close();
				break;
			}

			const opened = Date.now();

			if ((await this.#serve(caller, client)) !== "closed") delays = [0];
			else delays = Date.now() - opened < SHORT_CONNECTION_MS ? slow : this.#retryDelaysMs;
		}
	}

	/**
	 * Receives on `client` until the connection closes, or until `identify()` replaces it. A replaced connection drains
	 * in the background: it delivers the reply of its open request, if one comes, acks it with one `busy` request, and
	 * then closes.
	 */
	async #serve(caller: string, client: Client): Promise<ConnectionEnd> {
		const replaced = Promise.withResolvers<ConnectionEnd>();
		let current = true;

		this.#replace = () => {
			current = false;
			replaced.resolve("replaced");
		};

		this.#client = client;
		const receiving = this.#receive(caller, client, () => current && !this.#closing.signal.aborted);
		const end = await Promise.race([receiving, replaced.promise]);
		this.#replace = undefined;
		this.#client = undefined;

		if (end !== "replaced") {
			client.close();

			return end;
		}

		this.#draining.add(client);
		void receiving.finally(() => {
			this.#draining.delete(client);
			client.close();
		});

		return end;
	}

	/**
	 * Tells the host on `client` whether the caller works, then gives the deliveries of each `answers` request on
	 * `client` until the connection closes, until the caller does not take a reply, or until `current` is false after a
	 * reply, which it then acks with one `busy` request.
	 */
	async #receive(caller: string, client: Client, current: () => boolean): Promise<ConnectionEnd> {
		const told = await client.request({ type: "busy", caller, busy: this.#busy }).then(
			() => true,
			() => false,
		);

		while (told && current()) {
			const line: AnswersRequest = { type: "answers", caller };

			if (this.#session !== undefined) line.session = this.#session;
			const deliveries = await client.request(line).catch(() => undefined);

			if (deliveries === undefined || this.#closing.signal.aborted) return "closed";

			// The host keeps the deliveries of a reply that the connection closes without an ack.
			if (!(await this.#give(deliveries)) || this.#closing.signal.aborted) return "refused";

			// The next `answers` request acks the reply. A connection that `identify()` replaced acks it with one `busy`.
			if (!current()) {
				await client.request({ type: "busy", caller, busy: this.#busy }).catch(() => undefined);

				return "closed";
			}
		}

		return "closed";
	}

	/** Gives `deliveries` to `onDeliveries`, and whether the caller took them. An error counts as taken. */
	async #give(deliveries: readonly Delivery[]): Promise<boolean> {
		try {
			return (await this.#onDeliveries(deliveries)) ?? true;
		} catch (error) {
			this.#onError(error instanceof Error ? error : new Error(errorMessage(error)));

			return true;
		}
	}
}
