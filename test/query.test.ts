import { mkdir, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Host } from "../src/host/run.ts";
import { MAX_QUERY, QUERY_CUT_LINE } from "../src/protocol/query.ts";
import type { Request } from "../src/protocol/requests.ts";
import { runTool, sendToHost, type ToolScope } from "../src/tool.ts";
import {
	answerOf,
	calls,
	cli,
	handleOf,
	openWatch,
	QUERIED,
	QUERIED_CALL,
	root,
	setSettings,
	setUp,
	spawnAs,
	spawnWithId,
	startHost,
	tearDown,
} from "./helpers.ts";

let host: Host | undefined;

beforeAll(async () => {
	await setUp();
	await setSettings({ queryModel: "faux/faux-2" });
	host = await startHost();
});

afterAll(async () => {
	await host?.close();
	await tearDown();
});

/** The scope of a call of the tool by a Pi session with no working directory. */
const toolScope: ToolScope = {
	caller: "a",
	callKey: "query-call",
	provider: "faux",
	model: "faux-1",
	thinking: "medium",
	cwd: undefined,
	send: sendToHost,
	signal: undefined,
};

/** The folder of the Pi sessions of `dir`, as Pi names it. */
function sessionFolder(dir: string): string {
	return join(root, "agent", "sessions", `--${dir.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
}

/**
 * The lines of a Pi session file: a header, then the messages of a branch that the user left, then the messages of the
 * current branch, with thinking and a tool output.
 */
function sessionLines(dir: string, last = "Last words"): string {
	const time = "2026-01-01T00:00:00.000Z";

	const message = (id: string, parentId: string | null, body: Message) => ({
		type: "message",
		id,
		parentId,
		timestamp: time,
		message: body,
	});

	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };

	const assistant: AssistantMessage = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Secret thinking" },
			{ type: "text", text: "I list them" },
			{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
		],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	};

	const output = [{ type: "text" as const, text: "421234" }];

	const lines = [
		{ type: "session", version: 3, id: "s1", timestamp: time, cwd: dir },
		message("u1", null, { role: "user", content: "Left branch", timestamp: 0 }),
		message("u2", null, { role: "user", content: "List the files", timestamp: 0 }),
		message("a1", "u2", assistant),
		message("r1", "a1", {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "bash",
			content: output,
			isError: false,
			timestamp: 0,
		}),
		message("u3", "r1", { role: "user", content: last, timestamp: 0 }),
	];

	return lines.map((line) => JSON.stringify(line)).join("\n");
}

/** The transcript that the query model got in the answer `answer`, which the faux model gives as `Answer to <prompt>`. */
function transcriptOf(answer: string): string {
	return /<transcript>\n([\s\S]*)\n<\/transcript>/.exec(answer)?.[1] ?? "";
}

describe("query", { timeout: 30_000 }, () => {
	it("answers with the messages and the tool calls of an own child, and no thinking and no tool output", async () => {
		const child = await spawnAs("a", QUERIED, { notify: false });
		expect(await answerOf(child.handle)).toBe("Listed the files");

		const result = await cli(["query", child.handle, "What did it do?"], { PI_SESSION_ID: "a" });
		expect(result.stderr).toBe("");
		expect(result.stdout.startsWith("Answer to <transcript>\n")).toBe(true);
		expect(result.stdout.endsWith("\n\nQuestion: What did it do?\n")).toBe(true);
		expect(transcriptOf(result.stdout)).toBe(
			[
				`User: ${QUERIED}`,
				"Assistant: I list the files",
				`Tool call bash: ${JSON.stringify(QUERIED_CALL)}`,
				"Assistant: Listed the files",
			].join("\n\n"),
		);
		expect(result.stdout).not.toContain("Secret thinking");
		expect(result.stdout).not.toContain("421234");
		expect(calls.at(-1)).toMatchObject({ provider: "faux", model: "faux-2" });
	});

	it("lets any caller query a child of another caller, the host agent and any conversation by ID", async () => {
		const child = await spawnAs("a", "Mine", { notify: false });
		await answerOf(child.handle);
		const { id } = await spawnWithId("a", { requestId: "query-any-caller" });
		const env = { PI_SESSION_ID: "b" };

		expect(transcriptOf((await cli(["query", child.handle, "Why?"], env)).stdout)).toBe(
			"User: Mine\n\nAssistant: Answer to Mine",
		);
		expect(transcriptOf((await cli(["query", child.handle, "Why?"])).stdout)).toBe(
			"User: Mine\n\nAssistant: Answer to Mine",
		);
		const agent = await cli(["query", "agent", "Why?"], env);
		expect(agent.stderr).toBe("");
		expect(agent.stdout).toContain("Question: Why?");
		expect(transcriptOf((await cli(["query", `conversation:${id}`, "Why?"], env)).stdout)).toContain("Tool call bash:");
		// The root conversation, the host agent, is the first one of a new store, and has no record of a child.
		expect((await cli(["query", "--conversation", "1", "Why?"], env)).stderr).toBe("");
		expect((await cli(["query", "conversation:999999", "Why?"], env)).stderr).toBe("Unknown conversation: 999999\n");
	});

	it("takes conversation:<id> and refuses session:<id> and two targets in the tool", async () => {
		const { id } = await spawnWithId("a", { requestId: "query-tool-conversation" });
		const scope = { ...toolScope, caller: "b" };

		expect(
			transcriptOf((await runTool({ action: "query", handle: `conversation:${id}`, question: "Why?" }, scope)).text),
		).toContain("Tool call bash:");
		await expect(runTool({ action: "query", handle: "session:a", question: "Why?" }, scope)).rejects.toThrow(
			"Invalid subagent handle: session:a",
		);
		await expect(
			runTool({ action: "query", handle: "agent", file: "s.jsonl", question: "Why?" }, scope),
		).rejects.toThrow("query takes handle or file, not both");
		await expect(runTool({ action: "query", question: "Why?" }, scope)).rejects.toThrow(
			"query requires handle or file",
		);
	});

	it("queries the target of a request that also has a file", async () => {
		const child = await spawnAs("a", "Target", { notify: false });
		await answerOf(child.handle);

		const line: Extract<Request, { type: "query" }> & { file: number } = {
			type: "query",
			caller: "b",
			question: "Why?",
			handle: child.handle,
			file: 123,
		};

		const { answer } = await sendToHost(line, AbortSignal.timeout(20_000));
		expect(transcriptOf(answer)).toBe("User: Target\n\nAssistant: Answer to Target");
	});

	it("answers the agent that stopped its own child, by handle and by conversation ID", async () => {
		const { handle, id } = await spawnWithId("c");
		const env = { PI_SESSION_ID: "c" };

		expect((await cli(["stop", handle], env)).stderr).toBe("");
		expect(transcriptOf((await cli(["query", handle, "Why?"], env)).stdout)).toContain("Tool call bash:");
		expect(transcriptOf((await cli(["query", "--conversation", id, "Why?"], env)).stdout)).toContain("Tool call bash:");
	});

	it("reaches a conversation by its ID, also when it is ended", async () => {
		const { handle, id } = await spawnWithId("a", { requestId: "query-ended-conversation" });
		const ask = (env: NodeJS.ProcessEnv = {}) => cli(["query", "--conversation", id, "What ran?"], env);

		expect(transcriptOf((await ask()).stdout)).toContain("Tool call bash:");
		expect(transcriptOf((await ask({ PI_SESSION_ID: "a" })).stdout)).toContain("Tool call bash:");
		expect(transcriptOf((await ask({ PI_SESSION_ID: "b" })).stdout)).toContain("Tool call bash:");

		expect((await cli(["stop", handle], { PI_SESSION_ID: "a" })).stderr).toBe("");
		const ended = await ask();
		expect(ended.stderr).toBe("");
		expect(transcriptOf(ended.stdout)).toContain("Tool call bash:");
	});

	it("reads the last part of a conversation over the bound, and says so in the first line", async () => {
		// Two prompts and their answers pass the bound together. The wide model does not compact them. Linux refuses an
		// argument of 128 KiB or more, so each prompt stays under it.
		const big = `Big start ${"x".repeat(MAX_QUERY.bytes / 4 + 10_000)}`;
		const env = { PI_SESSION_ID: "a" };
		const handle = handleOf(await cli(["spawn", "--model", "faux-wide", "--prompt", big], env));
		await answerOf(handle);
		await cli(["send", handle, big], env);
		await answerOf(handle);
		await cli(["send", handle, "Last words"], env);
		await answerOf(handle);

		const answer = (await cli(["query", handle, "What came last?"])).stdout;
		expect(answer.startsWith(`${QUERY_CUT_LINE}\nAnswer to <transcript>\n`)).toBe(true);
		const transcript = transcriptOf(answer);
		expect(
			transcript.endsWith(
				"User: [from Pi session (session:a)]\nLast words\n\nAssistant: Answer to [from Pi session (session:a)]\nLast words",
			),
		).toBe(true);
		expect(transcript).not.toContain("User: Task:\nBig start");
		expect(Buffer.byteLength(transcript, "utf8")).toBe(MAX_QUERY.bytes);
	});

	it("leaves the entries of the conversation as they were", async () => {
		const child = await spawnAs("a", "Unchanged", { notify: false });
		await answerOf(child.handle);
		const before = await openWatch({ kind: "child", handle: child.handle });

		try {
			await cli(["query", child.handle, "Anything?"]);
			const after = await openWatch({ kind: "child", handle: child.handle });
			after.client.close();
			expect(after.view.entries).toEqual(before.view.entries);
			expect(after.child.state).toBe("idle");
			expect(before.lines).toEqual([]);
		} finally {
			before.client.close();
		}
	});

	it("takes subagentModel without queryModel, and fails with one line for an unknown model", async () => {
		const child = await spawnAs("a", "Models", { notify: false });
		await answerOf(child.handle);

		try {
			await setSettings({ subagentModel: "faux/faux-1" });
			expect((await cli(["query", child.handle, "Which?"])).stderr).toBe("");
			expect(calls.at(-1)).toMatchObject({ provider: "faux", model: "faux-1" });

			await setSettings({ queryModel: "faux/nope" });
			expect((await cli(["query", child.handle, "Which?"])).stderr).toBe("Unknown model: faux/nope\n");

			await setSettings();
			expect((await cli(["query", child.handle, "Which?"])).stderr).toBe(
				"No model for a query: set queryModel, subagentModel or a default model in Pi\n",
			);
		} finally {
			await setSettings({ queryModel: "faux/faux-2" });
		}
	});
});

describe("query of a Pi session file", { timeout: 30_000 }, () => {
	it("answers from the current branch of a session of the host directory, with no thinking and no tool output", async () => {
		const folder = sessionFolder(homedir());
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, "s.jsonl"), sessionLines(homedir()));

		const expected = [
			"User: List the files",
			"Assistant: I list them",
			'Tool call bash: {"command":"ls"}',
			"User: Last words",
		].join("\n\n");

		const result = await cli(["query", "--file", "s.jsonl", "What ran?"], { PI_SESSION_ID: "b" }, folder);
		expect(result.stderr).toBe("");
		expect(transcriptOf(result.stdout)).toBe(expected);
		expect(calls.at(-1)).toMatchObject({ provider: "faux", model: "faux-2" });

		const tool = await runTool(
			{ action: "query", file: "s.jsonl", question: "What ran?" },
			{ ...toolScope, cwd: folder },
		);

		expect(transcriptOf(tool.text)).toBe(expected);
	});

	it("reads the last part of a session over the bound", async () => {
		const folder = sessionFolder(homedir());
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, "big.jsonl"), sessionLines(homedir(), `Big ${"x".repeat(MAX_QUERY.bytes)} end`));

		const answer = (await cli(["query", "--file", join(folder, "big.jsonl"), "What?"])).stdout;
		expect(answer.startsWith(`${QUERY_CUT_LINE}\nAnswer to <transcript>\n`)).toBe(true);
		const transcript = transcriptOf(answer);
		expect(transcript.endsWith("x end")).toBe(true);
		expect(Buffer.byteLength(transcript, "utf8")).toBe(MAX_QUERY.bytes);
	});

	it("refuses a path out of the Pi session folder of the host directory", async () => {
		const folder = sessionFolder(homedir());
		const other = sessionFolder(join(root, "other"));
		const outside = join(root, "outside.jsonl");
		await mkdir(folder, { recursive: true });
		await mkdir(other, { recursive: true });
		await mkdir(join(folder, "dir.jsonl"), { recursive: true });
		await writeFile(join(other, "o.jsonl"), sessionLines(join(root, "other")));
		await writeFile(outside, sessionLines(homedir()));
		await writeFile(join(folder, "notes.txt"), sessionLines(homedir()));
		await symlink(outside, join(folder, "link.jsonl"));
		const refused = (file: string) => `Not a Pi session file of this host: ${file}\n`;

		for (const file of [
			join(other, "o.jsonl"),
			outside,
			join(folder, "link.jsonl"),
			join(folder, "notes.txt"),
			join(folder, "dir.jsonl"),
			join(folder, "missing.jsonl"),
		]) {
			expect((await cli(["query", "--file", file, "What?"])).stderr).toBe(refused(file));
		}

		const up = `../${other.split("/").at(-1)}/o.jsonl`;
		const traversal = await cli(["query", "--file", up, "What?"], {}, folder);
		expect(traversal.stderr.startsWith("Not a Pi session file of this host: /")).toBe(true);
		expect(traversal.stderr.endsWith(`${up.slice(2)}\n`)).toBe(true);
		// A tool call with no working directory sends the relative path, which the host resolves in the session folder.
		await expect(runTool({ action: "query", file: up, question: "What?" }, toolScope)).rejects.toThrow(
			refused(up).trim(),
		);
	});
});
