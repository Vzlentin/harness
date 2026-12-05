/**
 * The sender of a message between agents: the node of its caller in the tree, with its handle and its name, and the
 * sender line that the host puts before a `send` message, so the target knows who wrote it.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { CLI_CALLER } from "../protocol/env.ts";
import { runDisplayName } from "../protocol/labels.ts";
import { AGENT_HANDLE, conversationHandle, sessionHandle } from "../protocol/target.ts";
import { callerHandle, type ChildRecord, ChildRecords, recordsByAge } from "./records.ts";
import { savedSessions } from "./sessions.ts";
import { library, type TargetHost } from "./targets.ts";

const context = BACKGROUND_CONTEXT;

/** The handle and the name of the sender of a message. */
export type Sender = { readonly handle: string; readonly name?: string };

/** What `callerNode` reads of the host. */
export type CallerHost = Pick<TargetHost, "place" | "host"> & { readonly root: Pick<Conversation, "id"> };

/** What `senderOf` reads of the host. */
export type SenderHost = CallerHost & Pick<TargetHost, "harness">;

/**
 * The node of `caller` in the tree, with its name: the host agent, a child by handle, or a conversation of the
 * children library; none for another caller, such as a Pi session or `cli`.
 */
export async function callerNode(
	host: CallerHost,
	entries: readonly (readonly [string, ChildRecord])[],
	caller: string,
): Promise<Sender | undefined> {
	const handle = callerHandle(host.root.id, entries, caller);

	if (handle === AGENT_HANDLE) return { handle, name: `${host.host} agent` };

	if (handle !== undefined) {
		const name = entries.find(([each]) => each === handle)?.[1].name;

		return name === undefined ? { handle } : { handle, name };
	}

	const lineage = await library.lineage(host.place.store, caller, context);

	return lineage === undefined ? undefined : { handle: conversationHandle(caller), name: lineage.key };
}

/**
 * The sender `caller`: the host agent, a child by handle, a conversation of the children library, or else a Pi session,
 * also one that opened no `answers` request yet, so the handle of each sender is a target of `send`. `cli`, a terminal
 * that is not an agent, is the user, so it has no sender.
 */
export async function senderOf(host: SenderHost, caller: string): Promise<Sender | undefined> {
	if (caller === CLI_CALLER) return undefined;
	const entries = recordsByAge(await host.harness.snapshot(ChildRecords, context));
	const node = await callerNode(host, entries, caller);

	if (node !== undefined) return node;
	const session = (await savedSessions(host.harness)).find((saved) => saved.caller === caller);

	return { handle: sessionHandle(caller), name: session?.said?.name ?? "Pi session" };
}

/** `message` after the line that names `sender`, or `message` alone without a sender. */
export function withSenderLine(sender: Sender | undefined, message: string): string {
	return sender === undefined ? message : `[from ${runDisplayName(sender)}]\n${message}`;
}
