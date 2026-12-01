/**
 * The deliveries of the entries: texts that wait to go to hosted conversations as input, or to Pi sessions in the reply
 * of their `answers` request, once for each key. The push sends each one, then removes it from the queue and keeps its
 * key as sent.
 */
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineDoc, type Harness, type Tx } from "@earendil-works/pi-durable";
import { Value } from "typebox/value";
import { boundedReplay } from "../protocol/checkpoint.ts";
import { EntryDelivery, UnknownDeliveryTarget } from "./entries.ts";
import { knownSession } from "./sessions.ts";
import { library } from "./targets.ts";

/** The key of a delivery and its destination. */
type Sent = { key: string; to: string };

/**
 * The deliveries that wait, oldest first, and the deliveries that went to their conversations. A Pi session keeps no
 * request ID, and the input of a hosted conversation can hold more than one delivery under one request ID, so `sent`
 * keeps the key of each delivery that went.
 */
const Deliveries = defineDoc<{ deliveries: EntryDelivery[]; sent: Sent[] }>({
	kind: "harness.deliveries",
	version: 1,
	scope: "session",
	checkpointWhen: boundedReplay,
	initial: () => ({ deliveries: [], sent: [] }),
});

/** The kind of the document of the queue. */
export const DELIVERIES_KIND = Deliveries.definition.kind;

/** The request ID of the input of the delivery `key`. The conversation takes a request ID once. */
export function deliveryRequest(key: string): string {
	return `delivery:${key}`;
}

/**
 * The target of a delivery to `to` in `tx`, for the root conversation `root`: the conversation of `to` when it is the
 * root or a conversation that the children library opened, or undefined when it is a Pi session of the host. It throws
 * `UnknownDeliveryTarget` for another `to`.
 */
export async function deliveryTarget(tx: Tx, root: ConversationId, to: string): Promise<ConversationId | undefined> {
	const id = to === String(root) ? root : await library.opened(tx, to);

	if (id === undefined && !(await knownSession(tx, to))) throw new UnknownDeliveryTarget(to);

	return id;
}

/**
 * Queues `delivery` for the push, in the store of `harness` whose root conversation is `root`. Its `to` must be a
 * target of `deliveryTarget`. It does nothing when the key
 * waits for `to`, or when `to` took it, and gives whether it queued the delivery. It throws for an invalid delivery,
 * and for another `to`.
 */
export async function queueDelivery(
	harness: Pick<Harness, "commit">,
	root: ConversationId,
	delivery: EntryDelivery,
	context: Context,
): Promise<boolean> {
	if (!Value.Check(EntryDelivery, delivery)) throw new Error("Invalid delivery: it needs a key, a to and a text");
	const { key, to, text } = delivery;

	return harness.commit(async (tx) => {
		const id = await deliveryTarget(tx, root, to);
		const queue = await tx.doc(Deliveries);
		const same = (each: Sent) => each.key === key && each.to === to;

		if (queue.deliveries.some(same) || queue.sent.some(same)) return false;

		if (id !== undefined && (await tx.submissionByRequest(id, deliveryRequest(key))) !== undefined) return false;
		queue.deliveries.push({ key, to, text });

		return true;
	}, context);
}

/** The deliveries that wait, oldest first. */
export async function readDeliveries(harness: Pick<Harness, "snapshot">, context: Context): Promise<EntryDelivery[]> {
	return (await harness.snapshot(Deliveries, context))?.deliveries ?? [];
}

/** Whether the delivery `key` of `to` waits in the queue in `tx`. */
export async function waitsDelivery(tx: Tx, key: string, to: string): Promise<boolean> {
	return (await tx.doc(Deliveries)).deliveries.some((each) => each.key === key && each.to === to);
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
