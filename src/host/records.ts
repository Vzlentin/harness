/**
 * The `ChildRecords` of the host, one per child, with the labels of each child and their read marks: which requests a
 * `wait` or a push gives the answers of, their text, and whether a child holds its caller.
 */
import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	type ConversationId,
	defineDoc,
	type Harness,
	InboxDoc,
	type JsonObject,
	LiveDoc,
	type SubmissionId,
	type Tx,
} from "@earendil-works/pi-durable";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import type { Answer, Child } from "../children/library.ts";
import { cutAnswer } from "../protocol/answer-cut.ts";
import { boundedReplay } from "../protocol/checkpoint.ts";
import { AGENT_HANDLE } from "../protocol/target.ts";

const context = BACKGROUND_CONTEXT;

export type ChildRecord = {
	name?: string;
	/** `PI_SESSION_ID` of the spawner: a Pi session, the conversation ID of another child, or `cli`. */
	caller: string;
	createdAt: string;
	conversationId: ConversationId;
	/** The spawn and each `send` of the caller, in order. */
	requests: ChildRequest[];
	/** How many of `requests` a `wait` or a push gave the answer of. */
	read: number;
	/** The request whose answer the last push gave as the last answer, so a `wait` for it gives no new answer. */
	pushed?: string;
	/** The labels of the child, fixed at its spawn, such as `item:<id>`. */
	labels: string[];
	/** The request IDs whose turn an `abort` request of the user aborted. */
	abortedByUser?: string[];
};

/** A record of version 4, which has no labels. */
type RecordV4 = Omit<ChildRecord, "labels">;

type ChildrenV4 = { children: Record<string, RecordV4>; requests: Record<string, string> };

/** A request of the caller. Without `notify`, its answer is not pushed and does not hold the caller. */
export type ChildRequest = { id: string; notify: boolean };

export type ChildrenState = { children: Record<string, ChildRecord>; requests: Record<string, string> };

/** The error of a store from before the children library, whose children the library does not know. */
export class OldChildRecordsError extends Error {}

/** A record of version 2: the request IDs in `sent`, and those without `notify` in `quiet`. */
const RecordV2 = Type.Object({
	name: Type.Optional(Type.String()),
	caller: Type.String(),
	createdAt: Type.String(),
	conversationId: Type.Unsafe<ConversationId>(Type.Integer()),
	sent: Type.Optional(Type.Array(Type.String())),
	read: Type.Optional(Type.Number()),
	pushed: Type.Optional(Type.String()),
	quiet: Type.Optional(Type.Array(Type.String())),
});

const ChildrenV2 = Type.Object({
	children: Type.Record(Type.String(), RecordV2),
	requests: Type.Record(Type.String(), Type.String()),
});

/** The fields of a record of version 4, which versions 3, 5 and 6 also have. */
const RecordV4Fields = {
	name: Type.Optional(Type.String()),
	caller: Type.String(),
	createdAt: Type.String(),
	conversationId: Type.Unsafe<ConversationId>(Type.Integer()),
	requests: Type.Array(Type.Object({ id: Type.String(), notify: Type.Boolean() })),
	read: Type.Number(),
	pushed: Type.Optional(Type.String()),
};

/** A record of version 3: a child that a kernel spawned through `rlm` has `kind: "rlm"`. */
const RecordV3 = Type.Object({ ...RecordV4Fields, kind: Type.Optional(Type.String()) });

const ChildrenV3 = Type.Object({
	children: Type.Record(Type.String(), RecordV3),
	requests: Type.Record(Type.String(), Type.String()),
});

/**
 * A record of version 5 or 6: what the child served in place of its labels, such as its spawner, a parley or a contract
 * by slug, an item, or a todo of the list of the host, and the end of what it served.
 */
const RecordV6 = Type.Object({
	...RecordV4Fields,
	serves: Type.Object({ kind: Type.String(), slug: Type.Optional(Type.String()) }),
	servedEnd: Type.Optional(Type.String()),
});

const ChildrenV6 = Type.Object({
	children: Type.Record(Type.String(), RecordV6),
	requests: Type.Record(Type.String(), Type.String()),
});

/**
 * The children by handle, and the handle of each spawn request ID. Version 7 has the labels of each child. Versions 5
 * and 6 had what each child serves instead, which the migration turns into labels (`migrateV6`). The children of an
 * older version have no label. Version 6 has no child that serves a todo. Version 4 has no kind of a child; version 3
 * marked the children of a kernel with `kind: "rlm"`. Version 3 keeps the requests of a child in one list; version 2
 * kept their IDs in `sent` and those without `notify` in `quiet`. Version 2 leaves each child's last request to the
 * children library; a store with version 1 has children that the library does not know.
 */
export const ChildRecords = defineDoc<ChildrenState>({
	kind: "subagent.children",
	version: 7,
	scope: "session",
	checkpointWhen: boundedReplay,
	initial: () => ({ children: {}, requests: {} }),
	migrate: (value, fromVersion) => {
		if (fromVersion < 2) throw new OldChildRecordsError(`subagent.children has version ${fromVersion}`);

		if (fromVersion === 5 || fromVersion === 6) return migrateV6(parseRecords(ChildrenV6, value, fromVersion));

		if (fromVersion === 2) return migrateV4(migrateV2(parseRecords(ChildrenV2, value, fromVersion)));

		// A record of version 4 is a record of version 3 without a kind.
		return migrateV4(migrateV3(parseRecords(ChildrenV3, value, fromVersion)));
	},
});

/**
 * `value`, the records of version `version`, parsed with `schema`. A value that does not match fails with
 * `subagent.children of version <version> is invalid: <path> <message>` for its first error.
 */
function parseRecords<S extends TSchema>(schema: S, value: JsonObject, version: number): Static<S> {
	if (Value.Check(schema, value)) return Value.Parse(schema, value);
	const [error] = Value.Errors(schema, value);

	throw new Error(`subagent.children of version ${version} is invalid: ${error?.instancePath} ${error?.message}`);
}

/**
 * Gives each child of `state` the labels of what it served: `parley:<slug>` for a parley or a contract, and no label
 * for its spawner and for what the record does not name, a todo or an item. An entry adds the labels of what it keeps
 * elsewhere with `labelChild`.
 */
function migrateV6(state: Static<typeof ChildrenV6>): ChildrenState {
	const children = Object.fromEntries(
		Object.entries(state.children).map(([handle, { serves, servedEnd: _servedEnd, ...record }]) => [
			handle,
			{ ...record, labels: servedLabels(serves) },
		]),
	);

	return { children, requests: state.requests };
}

/** The labels of what a record of version 5 or 6 served, `serves`: `parley:<slug>` for a parley or a contract. */
function servedLabels(serves: Static<typeof RecordV6>["serves"]): string[] {
	const parley = serves.kind === "parley" || serves.kind === "contract";

	return parley && serves.slug !== undefined ? [`parley:${serves.slug}`] : [];
}

/** Gives each child of `state` no label. */
function migrateV4(state: ChildrenV4): ChildrenState {
	const children = Object.fromEntries(
		Object.entries(state.children).map(([handle, record]) => [handle, { ...record, labels: [] }]),
	);

	return { children, requests: state.requests };
}

/** Drops the kind of each child of `state`. */
function migrateV3(state: Static<typeof ChildrenV3>): ChildrenV4 {
	for (const record of Object.values(state.children)) delete record.kind;

	return state;
}

function migrateV2(state: Static<typeof ChildrenV2>): ChildrenV4 {
	const children = Object.fromEntries(
		Object.entries(state.children).map(([handle, { sent = [], quiet = [], read = 0, ...rest }]) => [
			handle,
			{ ...rest, requests: sent.map((id) => ({ id, notify: !quiet.includes(id) })), read },
		]),
	);

	return { children, requests: state.requests };
}

export async function childRecord(harness: Harness, handle: string): Promise<ChildRecord> {
	const state = await harness.snapshot(ChildRecords, context);
	const record = recordOf(state, handle);

	if (record === undefined) throw new Error(`Unknown subagent: ${handle}`);

	return record;
}

/** The record of `handle`, which must belong to `caller`. */
export async function ownRecord(harness: Harness, handle: string, caller: string): Promise<ChildRecord> {
	const record = await childRecord(harness, handle);

	if (record.caller !== caller) throw new Error(`Subagent ${handle} belongs to another session`);

	return record;
}

/** The handle of the child that the spawn request `requestId` opened, if any. */
export async function spawnedHandle(harness: Harness, requestId: string): Promise<string | undefined> {
	return (await harness.snapshot(ChildRecords, context))?.requests[requestId];
}

/** Adds the record of a new child under a free handle in `tx`, and makes it the handle of the spawn request `requestId`. */
export async function addRecord(
	tx: Tx,
	requestId: string,
	child: {
		readonly caller: string;
		readonly conversationId: ConversationId;
		readonly name: string | undefined;
		readonly labels: readonly string[];
	},
): Promise<void> {
	const current = await tx.doc(ChildRecords);
	let fresh = randomBytes(3).toString("hex");

	while (Object.hasOwn(current.children, fresh)) fresh = randomBytes(3).toString("hex");

	let record: ChildRecord = {
		caller: child.caller,
		createdAt: new Date().toISOString(),
		conversationId: child.conversationId,
		requests: [],
		read: 0,
		labels: [...child.labels],
	};

	if (child.name !== undefined) record = { name: child.name, ...record };
	current.children[fresh] = record;
	current.requests[requestId] = fresh;
}

export async function renameRecord(harness: Harness, handle: string, name: string): Promise<void> {
	await harness.commit(async (tx) => {
		const record = (await tx.doc(ChildRecords)).children[handle];

		if (record !== undefined) record.name = name;
	}, context);
}

/**
 * Marks the requests that the turn of `handle` holds as aborted by the user: the inputs of its run, and its queued
 * inputs that an abort withdraws. Call it before the abort, while the run and the inbox still hold them.
 */
export async function markUserAbort(harness: Harness, handle: string): Promise<void> {
	await harness.commit(async (tx) => {
		const record = (await tx.doc(ChildRecords)).children[handle];

		if (record === undefined) return;
		const inputs = (await tx.doc(LiveDoc, record.conversationId)).run?.inputs ?? [];
		const items = (await tx.doc(InboxDoc, record.conversationId)).items;
		const queued = items.flatMap((item) => (item.mode !== "write" && item.onAbort !== "keep" ? [item.id] : []));
		const ids: SubmissionId[] = [...inputs, ...queued];
		const requestIds: string[] = [];

		for (const id of ids) {
			const requestId = (await tx.submission(id))?.requestId;

			if (requestId !== undefined) requestIds.push(requestId);
		}

		const known = new Set(record.abortedByUser ?? []);
		const added = [...new Set(requestIds)].filter((id) => !known.has(id));

		if (added.length > 0) record.abortedByUser = [...known, ...added];
	}, context);
}

/**
 * Marks read every request of the records of the children whose conversation ID is in `conversationIds`, so that a
 * stopped child holds no caller. An answer that was not pushed is not pushed.
 */
export async function markAllRead(harness: Harness, conversationIds: ReadonlySet<string>): Promise<void> {
	await harness.commit(async (tx) => {
		for (const record of Object.values((await tx.doc(ChildRecords)).children)) {
			if (conversationIds.has(String(record.conversationId))) record.read = record.requests.length;
		}
	}, context);
}

/**
 * Adds `label` to the labels of the child whose conversation ID is `conversation`, once, with no check of the label, and
 * gives whether the host has such a child.
 */
export async function labelChild(harness: Harness, conversation: string, label: string): Promise<boolean> {
	return harness.commit(async (tx) => {
		const record = Object.values((await tx.doc(ChildRecords)).children).find(
			(found) => String(found.conversationId) === conversation,
		);

		if (record === undefined) return false;

		if (!record.labels.includes(label)) record.labels.push(label);

		return true;
	}, context);
}

/** The labels of `record` for its info and its node: none when it has no label. */
export function recordLabels(record: Readonly<ChildRecord>): { readonly labels?: string[] } {
	return record.labels.length === 0 ? {} : { labels: [...record.labels] };
}

/** The `[handle, record]` entries of `state`, oldest child first. */
export function recordsByAge(state: Readonly<ChildrenState> | null | undefined): [string, ChildRecord][] {
	return Object.entries(state?.children ?? {}).sort(([, a], [, b]) => a.createdAt.localeCompare(b.createdAt));
}

/** The `[handle, record]` entry of `entries` whose child has the conversation ID `conversationId`, if any. */
export function conversationEntry<E extends readonly [string, ChildRecord]>(
	entries: readonly E[],
	conversationId: string,
): E | undefined {
	return entries.find(([, record]) => String(record.conversationId) === conversationId);
}

/**
 * The handle of `caller`, a conversation ID: `agent` for `rootId`, the conversation of the host agent, or the handle
 * of the child of `entries` whose conversation it is. Nothing for another caller.
 */
export function callerHandle(
	rootId: ConversationId,
	entries: readonly (readonly [string, ChildRecord])[],
	caller: string,
): string | undefined {
	if (caller === String(rootId)) return AGENT_HANDLE;

	return conversationEntry(entries, caller)?.[0];
}

/**
 * Adds `requestId` to the requests of `handle` that a `wait` gives the answers of, in `tx`, the commit that makes it the
 * child's last request. Without `notify`, its answer is not pushed. A repeated request is not added. It is the only
 * writer of `requests` of a record.
 */
export async function addRequest(
	tx: Tx,
	handle: string,
	requestId: string,
	options: { readonly notify: boolean },
): Promise<void> {
	const record = (await tx.doc(ChildRecords)).children[handle];

	if (record === undefined || record.requests.some((request) => request.id === requestId)) return;
	record.requests.push({ id: requestId, notify: options.notify });
}

/**
 * Marks the requests of `handle` up to `read` as read; `read` never moves back. After a push, `pushed` is the request
 * whose answer the push gave last, so that a `wait` for it gives no new answer.
 */
export async function markRead(harness: Harness, handle: string, read: number, pushed?: string): Promise<void> {
	await harness.commit((tx) => markReadIn(tx, handle, read, pushed), context);
}

/** Marks the requests of `handle` up to `read` as read in `tx`, as `markRead` does. */
export async function markReadIn(tx: Tx, handle: string, read: number, pushed?: string): Promise<void> {
	const record = (await tx.doc(ChildRecords)).children[handle];

	if (record === undefined) return;
	record.read = Math.max(record.read, read);

	if (pushed !== undefined) record.pushed = pushed;
}

const PUSH_PREFIX = "push:";

/** The request ID of the push input that gives the answers of `handle` up to `read`. */
export function pushRequest(handle: string, read: number): string {
	return `${PUSH_PREFIX}${handle}:${read}`;
}

/** Whether `requestId` is the input of a push, which a conversation gets from its children. */
export function isPushRequest(requestId: string): boolean {
	return requestId.startsWith(PUSH_PREFIX);
}

/** The record of `handle` in the `ChildRecords` value `state`. */
export function recordOf(state: Readonly<ChildrenState> | null | undefined, handle: string): ChildRecord | undefined {
	return state != null && Object.hasOwn(state.children, handle) ? state.children[handle] : undefined;
}

/** The `detail` of a failed turn that is an error object. */
const ErrorDetail = Type.Object({ message: Type.String() });

/** Whether `record` has a request with `notify` whose answer no `wait` and no push gave. */
export function unreadNotify(record: Readonly<ChildRecord>): boolean {
	return record.requests.slice(record.read).some((request) => request.notify);
}

/**
 * Whether a child of `conversationId` holds it: the child has an answer to push that the conversation did not get yet.
 * A held conversation counts as busy.
 */
export function isHeld(state: Readonly<ChildrenState> | null | undefined, conversationId: ConversationId): boolean {
	const caller = String(conversationId);

	return Object.values(state?.children ?? {}).some((record) => record.caller === caller && unreadNotify(record));
}

/**
 * The text of the unread answers, and the new `read` of the record. `failed` is true when the last answer is a
 * failure; the text is then the error of the wait.
 */
export type UnreadAnswers = { readonly text: string; readonly failed: boolean; readonly read: number };

/**
 * The unread answers of `record` that a wait for `main` gives, oldest first. `answer` is the answer to `main`, and
 * `atStart` the requests of the record when the wait started. `cutAnswer` cuts the text of each answer and failure.
 */
export async function unreadAnswers(
	child: Child,
	handle: string,
	record: Readonly<ChildRecord>,
	main: string | null,
	answer: Answer,
	atStart: readonly ChildRequest[],
	waiting: Context,
): Promise<UnreadAnswers> {
	const unread = unreadBefore(record.requests, record.read, main, atStart);
	const byUser = new Set(record.abortedByUser ?? []);
	const last = answerText(handle, answer, byUser, main);
	const earlier: AnswerText[] = [];

	for (const requestId of unread.ids) {
		const before = await child.settled(waiting, requestId);
		const text = answerText(handle, before, byUser, requestId);

		// A steer goes into the turn that was running, so its request can share that turn's answer. The requests that one
		// abort of the user aborted share its text in the same way.
		const shared = "entry" in before && "entry" in answer && before.entry === answer.entry;

		if (!shared && !(text.kind === "userAbort" && last.kind === "userAbort")) earlier.push(text);
	}

	const texts = earlier.map((text) =>
		text.kind === "failure" ? `(no answer: ${cutAnswer(text.text)})` : cutAnswer(text.text),
	);

	const lastText = cutAnswer(last.text);
	const all = [...texts, lastText];
	const parts = all.map((text, index) => `--- Answer ${index + 1} of ${all.length} ---\n${text}`);

	const text = texts.length === 0 ? lastText : `${all.length} unread answers, oldest first.\n\n${parts.join("\n\n")}`;

	return { text, failed: last.kind === "failure", read: unread.read };
}

/** The requests whose answers a wait gives before its own, and the new `read` of the child record. */
type Unread = { readonly ids: readonly string[]; readonly read: number };

/**
 * The requests of `requests` from `read` on that a wait for `main` gives before the answer to `main`, and the new `read`.
 * When `main` is a request of the caller, they are the ones before it, and `main` counts as read; a send after it
 * stays unread. Otherwise, such as for the input of a mirror session, they are the caller's requests known when the wait started.
 */
function unreadBefore(
	requests: readonly ChildRequest[],
	read: number,
	main: string | null,
	atStart: readonly ChildRequest[],
): Unread {
	const index = main === null ? -1 : requests.findIndex((request) => request.id === main);

	if (index >= read) return { ids: requests.slice(read, index).map((request) => request.id), read: index + 1 };

	if (index >= 0) return { ids: [], read };

	return { ids: atStart.slice(read).map((request) => request.id), read: Math.max(read, atStart.length) };
}

/**
 * The text of an answer and its kind: an answer, a failure, or the abort of a turn by an `abort` request of the user,
 * which is not a failure.
 */
type AnswerText = { readonly text: string; readonly kind: "answer" | "failure" | "userAbort" };

/**
 * The text of `answer` to the request `requestId`, or the failure of a turn with no answer. A cut answer still gives
 * its text. `abortedByUser` holds the requests whose turn an `abort` request of the user aborted. `requestId` is null
 * when the answer has no request of the record.
 */
function answerText(
	handle: string,
	answer: Answer,
	abortedByUser: ReadonlySet<string>,
	requestId: string | null,
): AnswerText {
	if (answer.status === "ok" || answer.reason !== "unanswered") return { text: answer.text, kind: "answer" };

	if (answer.cause === "queued") {
		return { text: `${handle} stopped with queued messages after a failed turn`, kind: "failure" };
	}

	if (answer.cause === "aborted" && requestId !== null && abortedByUser.has(requestId)) {
		return { text: `The user aborted the turn of ${handle}.`, kind: "userAbort" };
	}

	return { text: failureText(handle, answer.cause, answer.detail), kind: "failure" };
}

function failureText(handle: string, reason: string, detail: JsonValue | undefined): string {
	if (reason === "aborted") return `${handle} was aborted`;

	const text = Value.Check(Type.String(), detail)
		? detail
		: Value.Check(ErrorDetail, detail)
			? detail.message
			: undefined;

	return text === undefined ? `${handle} failed: ${reason}` : `${handle} failed: ${text}`;
}
