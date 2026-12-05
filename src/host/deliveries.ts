/**
 * The deliveries of the entries and of the sends to Pi sessions: texts that wait to go to hosted conversations as input, or to Pi sessions in the reply
 * of their `answers` request, once for each key. The push sends each one, then removes it from the queue and keeps its
 * key as sent.
 */
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type Harness, type Tx } from "@earendil-works/pi-durable";
import { boundedReplay } from "../protocol/checkpoint.ts";
import { CLI_CALLER } from "../protocol/env.ts";
import { EntryDelivery, UnknownDeliveryTarget } from "./entries.ts";
import { savedSession } from "./sessions.ts";
import { library } from "./targets.ts";

/** The key of a delivery and its destination. */
type Sent = { key: string; to: string };

/**
 * A delivery that waits in the queue. Only `queueSend` sets `steers`, for a `send` to a Pi session, which steers its run
 * while it works; an entry or the web cannot set it.
 */
export type QueuedDelivery = EntryDelivery & { readonly steers?: true };

/**
 * The deliveries that wait, oldest first, and the deliveries that went to their conversations. A Pi session keeps no
 * request ID, and the input of a hosted conversation can hold more than one delivery under one request ID, so `sent`
 * keeps the key of each delivery that went.
 */
const Deliveries = defineDoc<{ deliveries: QueuedDelivery[]; sent: Sent[] }>({
	kind: "harness.deliveries",
	version: 1,
	scope: "session",
	checkpointWhen: boundedReplay,
	initial: () => ({ deliveries: [], sent: [] }),
});

/** The kind of the document of the queue. */
export const DELIVERIES_KIND = Deliveries.definition.kind;

/** The key of the delivery of the `send` request `requestId` to a Pi session. */
export function sendDeliveryKey(requestId: string): string {
	return `send:${requestId}`;
}

/** The request ID of the input of the delivery `key`. The conversation takes a request ID once. */
export function deliveryRequest(key: string): string {
	return `delivery:${key}`;
}

/**
 * The strict target of a delivery to `to` in `tx`, for the root conversation `root`, as the web and the folders use it:
 * the conversation of `to` when it is the root or a conversation that the children library opened, or undefined when it
 * is a Pi session that the host knows. It throws `UnknownDeliveryTarget` for another `to`.
 */
export async function deliveryTarget(tx: Tx, root: ConversationId, to: string): Promise<ConversationId | undefined> {
	const id = await hostConversation(tx, root, to);

	if (id === undefined && (await savedSession(tx, to)) === undefined) throw new UnknownDeliveryTarget(to);

	return id;
}

/**
 * The target of a delivery of an entry to `to` in `tx`, for the root conversation `root`: the conversation of `to` when
 * it is the root or a conversation that the children library opened, or undefined for a Pi session, also one that the
 * host does not know now: its delivery waits until a caller with that ID opens an `answers` request. It throws
 * `UnknownDeliveryTarget` for another `to` of digits, and for `CLI_CALLER`.
 */
export async function entryDeliveryTarget(
	tx: Tx,
	root: ConversationId,
	to: string,
): Promise<ConversationId | undefined> {
	const id = await hostConversation(tx, root, to);

	if (id === undefined && (/^[0-9]+$/.test(to) || to === CLI_CALLER)) throw new UnknownDeliveryTarget(to);

	return id;
}

/**
 * Queues `delivery` for the push in `tx`. `id` is the target of its `to` from `deliveryTarget` or
 * `entryDeliveryTarget`: the conversation of `to`, or undefined for a Pi session. It does nothing when the key waits for
 * `to`, or when `to` took it, and gives whether it queued the delivery.
 */
export async function queueDelivery(tx: Tx, id: ConversationId | undefined, delivery: EntryDelivery): Promise<boolean> {
	const { key, to, text } = delivery;

	return queue(tx, id, { key, to, text });
}

/**
 * Queues `delivery`, a `send` to a Pi session, in `tx`, marked to steer the run of the session while it works. It does
 * nothing when the key waits for its `to`, or when its `to` took it, and gives whether it queued the delivery.
 */
export async function queueSend(tx: Tx, delivery: EntryDelivery): Promise<boolean> {
	const { key, to, text } = delivery;

	return queue(tx, undefined, { key, to, text, steers: true });
}

/** Queues `delivery` in `tx`, as `queueDelivery` says. */
async function queue(tx: Tx, id: ConversationId | undefined, delivery: QueuedDelivery): Promise<boolean> {
	const { key, to } = delivery;
	const queued = await tx.doc(Deliveries);
	const same = (each: Sent) => each.key === key && each.to === to;

	if (queued.deliveries.some(same) || queued.sent.some(same)) return false;

	if (id !== undefined && (await tx.submissionByRequest(id, deliveryRequest(key))) !== undefined) return false;
	queued.deliveries.push(delivery);

	return true;
}

/** The conversation of `to` in `tx` when it is the root `root` or a conversation that the children library opened. */
async function hostConversation(tx: Tx, root: ConversationId, to: string): Promise<ConversationId | undefined> {
	return to === String(root) ? root : await library.opened(tx, to);
}

/** The deliveries that wait, oldest first. */
export async function readDeliveries(harness: Pick<Harness, "snapshot">, context: Context): Promise<QueuedDelivery[]> {
	return (await harness.snapshot(Deliveries, context))?.deliveries ?? [];
}

/** Whether the delivery `key` of `to` waits in the queue in `tx`. */
export async function waitsDelivery(tx: Tx, key: string, to: string): Promise<boolean> {
	return (await tx.doc(Deliveries)).deliveries.some((each) => each.key === key && each.to === to);
}

/**
 * Removes the delivery `key` of `to` from the queue in `tx` when it waits there, and keeps its key in `sent`, so that a
 * later delivery of the key adds nothing. It gives whether it removed it.
 */
export async function takeBackDelivery(tx: Tx, key: string, to: string): Promise<boolean> {
	if (!(await waitsDelivery(tx, key, to))) return false;
	await removeDelivery(tx, key, to);

	return true;
}

/**
 * Removes the delivery `key` of `to` from the queue in `tx`, after its input or after the reply to the `answers` request
 * of the Pi session `to`, and keeps the key in `sent`.
 */
export async function removeDelivery(tx: Tx, key: string, to: string): Promise<void> {
	const queue = await tx.doc(Deliveries);
	queue.deliveries = queue.deliveries.filter((each) => each.key !== key || each.to !== to);
	queue.sent = [...queue.sent, { key, to }];
}
