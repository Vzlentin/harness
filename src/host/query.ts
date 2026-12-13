/**
 * The `query` request: a model of Pi's settings answers one question about a conversation of the host, or a Pi session
 * file of the host's directory, from its messages and tool calls. It writes nothing and starts no turn.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
	buildSessionContext,
	convertToLlm,
	migrateSessionEntries,
	parseSessionEntries,
	type SessionEntry,
	type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Conversation, Cursor, EntryRecord } from "@earendil-works/pi-durable";
import { conversationIdOf } from "../children/library.ts";
import { MAX_QUERY, QUERY_CUT_LINE } from "../protocol/query.ts";
import type { Replies, Request } from "../protocol/requests.ts";
import { parseTarget, type Target } from "../protocol/target.ts";
import { userText } from "../protocol/typed.ts";
import { settingModel } from "./model-choice.ts";
import { type TargetHost, targetConversation } from "./targets.ts";

const context = BACKGROUND_CONTEXT;

/** The number of entries that one page of the read of a conversation gives. */
const PAGE = 50;

const SYSTEM_PROMPT = `You answer one question about the conversation of an agent, from its transcript.
The transcript has the messages of the user, the text of the assistant, and each tool call with its arguments. It has no thinking and no tool output.
Answer from the transcript only. When it does not have the answer, say so.`;

/** What a query uses of the host. */
export type QueryHost = Pick<TargetHost, "harness" | "place"> & {
	readonly root: Conversation;
	/** The directory of the host. Its Pi sessions are the files that a query can read. */
	readonly cwd: string;
	/** Pi's agent directory, which holds the folders of the Pi sessions. */
	readonly agentDir: string;
	/** Pi's settings, for `queryModel` and the default model. */
	readonly settings: SettingsManager;
	readonly signal: AbortSignal;
};

/**
 * The answer of the query model to the question of `request` about its target, a conversation of the host, or about its
 * Pi session file. Any caller of the host can query any of them.
 */
export async function queryConversation(
	request: Extract<Request, { type: "query" }>,
	host: QueryHost,
): Promise<Replies["query"]> {
	const texts =
		request.handle !== undefined || request.conversation !== undefined
			? await conversationTexts(host, parseTarget(request))
			: await sessionTexts(host, request.file);

	const model = await settingModel(host.settings, host.place.models, "queryModel", "a query");
	const { text, cut } = await lastTexts(texts);
	const prompt = `<transcript>\n${text}\n</transcript>\n\nQuestion: ${request.question}`;
	const message: Message = { role: "user", content: prompt, timestamp: Date.now() };

	const reply = await host.place.models.completeSimple(
		model,
		{ systemPrompt: SYSTEM_PROMPT, messages: [message] },
		{ signal: host.signal },
	);

	if (reply.stopReason !== "stop") {
		throw new Error(`The query model ${model.provider}/${model.id} failed: ${reply.errorMessage ?? reply.stopReason}`);
	}

	const answer = answerText(reply);

	return { answer: cut ? `${QUERY_CUT_LINE}\n${answer}` : answer };
}

/** The texts of the entries of the conversation of `ref`, newest first. A conversation ID can be of any conversation. */
async function conversationTexts(host: QueryHost, ref: Target): Promise<AsyncIterable<string>> {
	const id = ref.kind === "conversation" ? conversationIdOf(ref.id) : await targetConversation(host, ref);
	const conversation = id === undefined ? undefined : await host.harness.conversation(id, context);

	if (conversation === undefined) throw new Error(`Unknown conversation: ${ref.kind === "conversation" ? ref.id : id}`);

	return entryTexts(conversation);
}

async function* entryTexts(conversation: Conversation): AsyncGenerator<string> {
	let cursor: Cursor | undefined;

	do {
		const page = await conversation.entries({}, PAGE, cursor, context);

		for (const entry of page.items) yield entryText(entry);
		cursor = page.next;
	} while (cursor !== undefined);
}

/**
 * The texts of the messages of the Pi session file `file`, newest first: the messages of its current branch, as Pi gives
 * them to its model. A relative path is in the Pi session folder of the host directory. The file must be a `.jsonl` file
 * in that folder, after the links are followed.
 */
async function sessionTexts(host: QueryHost, file: string): Promise<string[]> {
	const folder = sessionFolder(host);
	const path = resolve(folder, file);
	const refused = new Error(`Not a Pi session file of this host: ${file}`);
	const real = await Promise.all([realpath(folder), realpath(path)]).catch(() => undefined);

	if (real === undefined) throw refused;
	const [root, found] = real;

	if (!found.startsWith(root + sep) || !found.endsWith(".jsonl") || !(await stat(found)).isFile()) throw refused;
	const entries = parseSessionEntries(await readFile(found, "utf8"));

	migrateSessionEntries(entries);
	const session = entries.filter((entry): entry is SessionEntry => entry.type !== "session");

	return convertToLlm(buildSessionContext(session).messages)
		.map((message) => messageLines(message).join("\n\n"))
		.reverse();
}

/** The folder of the Pi sessions of the host directory, as Pi names it from the directory, with no folder made. */
function sessionFolder(host: Pick<QueryHost, "cwd" | "agentDir">): string {
	const name = `--${resolve(host.cwd)
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;

	return resolve(host.agentDir, "sessions", name);
}

/**
 * The last `MAX_QUERY` of the transcript of `texts`, newest first, in UTF-8 on a character boundary, oldest first, and
 * whether it is cut. The read stops once it has more than the bound.
 */
async function lastTexts(texts: AsyncIterable<string> | Iterable<string>): Promise<{ text: string; cut: boolean }> {
	const parts: string[] = [];
	let size = 0;

	for await (const text of texts) {
		if (text === "") continue;
		parts.push(text);
		size += Buffer.byteLength(text, "utf8") + 2;

		if (size > MAX_QUERY.bytes) return { text: lastPart(parts.reverse().join("\n\n")), cut: true };
	}

	return { text: parts.reverse().join("\n\n"), cut: false };
}

/** The last `MAX_QUERY` of `text` in UTF-8, from a character boundary. */
function lastPart(text: string): string {
	const bytes = Buffer.from(text, "utf8");
	let start = Math.max(0, bytes.length - MAX_QUERY.bytes);

	// A UTF-8 continuation byte is `10xxxxxx`: the character starts after it.
	while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;

	return bytes.subarray(start).toString("utf8");
}

/** The text of the model messages of `entry`: the user messages, and the text and tool calls of the assistant. */
function entryText(entry: EntryRecord): string {
	return (entry.model ?? []).flatMap(messageLines).join("\n\n");
}

function messageLines(message: Message): string[] {
	switch (message.role) {
		case "user": {
			const text = userText(message.content);

			return text === "" ? [] : [`User: ${text}`];
		}

		case "assistant":
			return message.content.flatMap((part) => {
				if (part.type === "text") return part.text === "" ? [] : [`Assistant: ${part.text}`];

				if (part.type === "toolCall") return [`Tool call ${part.name}: ${JSON.stringify(part.arguments)}`];

				return [];
			});

		default:
			return [];
	}
}

/** The text parts of `reply`, joined. */
function answerText(reply: AssistantMessage): string {
	return reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}
