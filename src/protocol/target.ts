import { type Static, type TProperties, Type } from "typebox";

/**
 * The handle of the host agent, the host's root conversation, in `watch`, `input`, `send`, `note`, `abort`,
 * `configure` and `todo`. It is not hex, so no child has it.
 */
export const AGENT_HANDLE = "agent";

/**
 * The target of `watch`, `input`, `note`, `abort`, `configure` and `todo`: a child by handle, the host agent, or a
 * conversation that the children library opened, such as a child of a task.
 */
export type Target =
	| { readonly kind: "child"; readonly handle: string }
	| { readonly kind: "agent" }
	| { readonly kind: "conversation"; readonly id: string };

/** The prefix of the handle of a Pi session, `session:<caller>`. */
const SESSION_PREFIX = "session:";

/** The prefix of the handle of a conversation of the children library, `conversation:<id>`. */
const CONVERSATION_PREFIX = "conversation:";

/** The handle of the Pi session `caller`, which is also the ID of its node in the tree. */
export function sessionHandle(caller: string): string {
	return `${SESSION_PREFIX}${caller}`;
}

/** The handle of the conversation `id` of the children library, which is also the ID of its node in the tree. */
export function conversationHandle(id: string | number): string {
	return `${CONVERSATION_PREFIX}${id}`;
}

/**
 * The target of a handle, as `send` takes it and a sender line names it: a target, or a Pi session by the caller of
 * its `answers` request.
 */
export type HandleTarget = Target | { readonly kind: "session"; readonly caller: string };

/**
 * The target of `handle`: `agent`, a child by its handle of lowercase letters and digits, `session:<caller>` or
 * `conversation:<id>`. Nothing for another text.
 */
export function parseHandle(handle: string): HandleTarget | undefined {
	if (handle === AGENT_HANDLE) return { kind: "agent" };

	if (/^[a-z0-9]+$/.test(handle)) return { kind: "child", handle };
	const session = afterPrefix(handle, SESSION_PREFIX);

	if (session !== undefined) return { kind: "session", caller: session };
	const conversation = afterPrefix(handle, CONVERSATION_PREFIX);

	return conversation === undefined ? undefined : { kind: "conversation", id: conversation };
}

/** The text of `handle` after `prefix`, when it has one and it has no white space. */
function afterPrefix(handle: string, prefix: string): string | undefined {
	const rest = handle.startsWith(prefix) ? handle.slice(prefix.length) : "";

	return /^\S+$/.test(rest) ? rest : undefined;
}

/** The title of the agent of `target` of the host `host` before the host gives its info. */
export function targetTitle(host: string, target: Target): string {
	switch (target.kind) {
		case "agent":
			return `${host} agent`;
		case "child":
			return target.handle;
		case "conversation":
			return target.id;
	}
}

/**
 * The two objects with `fields` and a target on the wire: one with `handle`, one with `conversation`. Each refuses the
 * other key, because an object schema accepts extra keys. A caller that needs one schema wraps them in a union.
 */
export function withTarget<F extends TProperties>(fields: F) {
	const handle = Type.Object({ ...fields, handle: Type.String(), conversation: Type.Optional(Type.Never()) });
	const conversation = Type.Object({ ...fields, conversation: Type.String(), handle: Type.Optional(Type.Never()) });
	const branches: [typeof handle, typeof conversation] = [handle, conversation];

	return branches;
}

/**
 * The four objects with `fields` and the target of a list on the wire: one with `handle`, one with `conversation`, one
 * with the `key` of a started task, and one with none of them. Each refuses the keys of the others. A line that matches
 * no branch gets the error of the branch with the fewest errors, the first one on a tie, so this order sets the error
 * text: a line with two targets gets the error of the branch of the first target, which refuses the second one.
 */
export function withListTarget<F extends TProperties>(fields: F) {
	const absent = Type.Optional(Type.Never());
	const refused = { ...fields, handle: absent, conversation: absent, key: absent };
	const handle = Type.Object({ ...refused, handle: Type.String() });
	const conversation = Type.Object({ ...refused, conversation: Type.String() });
	const key = Type.Object({ ...refused, key: Type.String() });
	const none = Type.Object(refused);
	const branches: [typeof handle, typeof conversation, typeof key, typeof none] = [handle, conversation, key, none];

	return branches;
}

/**
 * The target of a list on the wire, as `withListTarget` gives it: a handle, which can be `AGENT_HANDLE`, a conversation
 * ID, the key of a started task, or none of them (`{}`) for the list of the caller.
 */
export const ListTarget = Type.Union(withListTarget({}));

export type ListTarget = Static<typeof ListTarget>;

const [listHandle, listConversation, listKey] = withListTarget({});

/**
 * A list on the wire, as `classify-todos` takes it: the list of a handle, which can be `AGENT_HANDLE`, of a conversation
 * ID, or of the key of a started task.
 */
export const ListRef = Type.Union([listHandle, listConversation, listKey]);

export type ListRef = Static<typeof ListRef>;

/** A target on the wire: a handle, which can be `AGENT_HANDLE`, or a conversation ID. */
export const TargetRef = Type.Union(withTarget({}));

export type TargetRef = Static<typeof TargetRef>;

/** The target of a wire reference. */
export function parseTarget(ref: TargetRef): Target {
	if (ref.conversation !== undefined) return { kind: "conversation", id: ref.conversation };

	return ref.handle === AGENT_HANDLE ? { kind: "agent" } : { kind: "child", handle: ref.handle };
}

/** The wire reference of `target`. A child and the host agent have a handle. */
export function targetRef(target: Exclude<Target, { kind: "conversation" }>): { handle: string };
export function targetRef(target: Target): TargetRef;
export function targetRef(target: Target): TargetRef {
	switch (target.kind) {
		case "child":
			return { handle: target.handle };
		case "agent":
			return { handle: AGENT_HANDLE };
		case "conversation":
			return { conversation: target.id };
	}
}
