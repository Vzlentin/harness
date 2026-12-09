import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { createModels } from "@earendil-works/pi-ai/models";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import * as durable from "@earendil-works/pi-durable";
import {
	type ConversationId,
	Harness,
	ROOT_CONVERSATION_ID,
	type Submission,
	type SubmissionDraft,
	type SubmissionId,
	type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createChildren } from "../src/children/library.ts";
import { type Client, connect, request, requestEntry } from "../src/client/client.ts";
import subagentEntry from "../src/host/durable-entry.ts";
import { Push } from "../src/host/push.ts";
import { ChildRecords, type ChildrenState } from "../src/host/records.ts";
import { type Host, runHost } from "../src/host/run.ts";
import { library } from "../src/host/targets.ts";
import { hostDir } from "../src/protocol/hosts.ts";
import { onLines } from "../src/protocol/lines.ts";
import { statePaths } from "../src/protocol/paths.ts";
import {
	type ChildInfo,
	type EntryRequestLine,
	PROTOCOL_VERSION,
	type Replies,
	type Request,
	RequestLine,
} from "../src/protocol/requests.ts";
import { AGENT_HANDLE } from "../src/protocol/target.ts";
import { TYPED_KIND } from "../src/protocol/typed.ts";
import { runTool, sendToHost, subagentTool, type ToolArgs } from "../src/tool.ts";
import {
	aborted,
	agentTurn,
	answerContent,
	answerOf,
	called,
	calls,
	cli,
	contexts,
	DEGRADED_MODULE,
	degradedStates,
	gates,
	handleOf,
	inputAgent,
	models,
	openDurableHost,
	openWatch,
	reports,
	requests,
	root,
	setSettings,
	setUp,
	startHost,
	spawnWithId,
	startHostProcess,
	tearDown,
	textOf,
	toolWaits,
	until,
	untilIdleAfterBusy,
} from "./helpers.ts";

/** The options of a `vi.waitFor` on the degraded states: up to 10 s, as `until`. */
const WAIT = { timeout: 10_000, interval: 50 };

/** The tools of the projects entry, which no child gets by default. */
const PROJECT_TOOLS = ["thread", "rule", "parley", "item", "memory"];

/** The names of `tools` that are tools of the projects entry. */
function projectTools(tools: readonly string[] | undefined): string[] {
	return (tools ?? []).filter((name) => PROJECT_TOOLS.includes(name));
}

/** The form of `Conversation.submit()` that the library uses, so a spy on it has the types of that form. */
type ContextSubmit = { submit(draft: SubmissionDraft, context: Context): Promise<Submission> };

/** `Conversation.admit()`, which a push calls in its commit, so a spy on it has its types. */
type TxAdmit = { admit(tx: Tx, draft: SubmissionDraft): Promise<SubmissionId> };

/**
 * Makes the next `store.commit` fail once a conversation of `store` submitted or admitted the input with `content`, as
 * a host that stops there. Gives the restore of its spies. The `submit` arm makes the test fail on a send path that
 * admits in its own commit and records the request in a later one.
 */
function failCommitAfterAdmission(store: Harness, content: string) {
	const conversation = store.conversation.bind(store);
	const spies: { mockRestore(): void }[] = [];
	let armed = true;

	const arm = (draft: SubmissionDraft) => {
		if (!armed || draft.type !== "input" || !JSON.stringify(draft.content).includes(content)) return;
		armed = false;

		spies.push(
			vi.spyOn(store, "commit").mockImplementationOnce(async () => {
				throw new Error("Store failed");
			}),
		);
	};

	const lookups = vi.spyOn(store, "conversation").mockImplementation(async (...args) => {
		const found = await conversation(...args);

		// oxlint-disable-next-line typescript/unbound-method -- the condition only reads whether `admit` is a spy.
		if (found === undefined || vi.isMockFunction(found.admit)) return found;
		const submitter: ContextSubmit = found;
		const admitter: TxAdmit = found;
		const submit = submitter.submit.bind(submitter);
		const admit = admitter.admit.bind(admitter);

		vi.spyOn(submitter, "submit").mockImplementation(async (draft, context) => {
			const submission = await submit(draft, context);
			arm(draft);

			return submission;
		});

		vi.spyOn(admitter, "admit").mockImplementation(async (tx, draft) => {
			const submission = await admit(tx, draft);
			arm(draft);

			return submission;
		});

		return found;
	});

	spies.push(lookups);

	return {
		restore() {
			for (const spy of spies) spy.mockRestore();
		},
	};
}

/** A pi-durable host over `store` with the `piDurable` entry of this package. */
function openDurable(store: string): Promise<Harness> {
	return openDurableHost(store, subagentEntry({ durable }).extensions);
}

/**
 * A pi-durable host over `store` with the `subagent` tool, where the caller is `durable-test:<conversation ID>`. With
 * `hangSpawn`, a spawn reaches the harness host, but the tool call never finishes.
 */
function openDurableTool(store: string, hangSpawn: boolean): Promise<Harness> {
	function send<T extends Request["type"]>(
		message: Extract<Request, { type: T }>,
		signal: AbortSignal,
	): Promise<Replies[T]>;
	function send(message: EntryRequestLine, signal: AbortSignal): Promise<JsonValue>;
	async function send(
		message: Request | EntryRequestLine,
		signal: AbortSignal,
	): Promise<Replies[Request["type"]] | JsonValue> {
		if (!Value.Check(RequestLine, message)) return requestEntry(message, { start: true, signal });
		const reply = await request(message, { start: true, signal });

		if (!hangSpawn || message.type !== "spawn") return reply;

		return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
	}

	const tool = subagentTool(durable, { Type }, { caller: async (api) => `durable-test:${api.conversationId}`, send });

	return openDurableHost(store, [tool]);
}

/** An error reply of a host. */
const ErrorReply = Type.Object({ ok: Type.Literal(false), error: Type.String() });

/** The error of the main host's reply to one raw request line, which the typed client cannot send. */
async function rawError(line: string): Promise<string> {
	const [reply] = await rawReplies([line]);

	if (Value.Check(ErrorReply, reply)) return reply.error;
	throw new Error(`Not an error reply: ${JSON.stringify(reply)}`);
}

/** The main host's replies to raw request lines, sent in order on one connection. */
function rawReplies(lines: readonly string[]): Promise<unknown[]> {
	const socket = createConnection(statePaths("main").socket);
	const replies: unknown[] = [];

	return new Promise((resolveReplies, rejectReplies) => {
		socket.once("error", rejectReplies);
		onLines(socket, (reply) => {
			replies.push(JSON.parse(reply));

			if (replies.length === lines.length) {
				socket.destroy();
				resolveReplies(replies);
			}
		});
		socket.write(lines.map((line) => `${line}\n`).join(""));
	});
}

let host: Host | undefined;

beforeAll(async () => {
	await setUp();
	host = await startHost();
});

afterAll(async () => {
	await host?.close();
	await tearDown();
});

/** The model and thinking level of a child that `harness spawn <args>` opens, as `status` gives them, after its answer. */
async function spawnedWith(args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
	const handle = handleOf(await cli(["spawn", ...args, "--prompt", "Defaults"], env));
	await cli(["wait", handle]);

	return /\((.+)\)\n$/.exec((await cli(["status", handle])).stdout)?.[1] ?? "";
}

describe("subagent defaults", { timeout: 30_000 }, () => {
	afterEach(() => setSettings());

	it("takes the spawn's model, else subagentModel, else the caller's", async () => {
		await setSettings({ subagentModel: "faux/faux-2" });
		expect(await spawnedWith([])).toBe("faux/faux-2, medium");
		expect(await spawnedWith(["--model", "faux-1"])).toBe("faux/faux-1, medium");
		expect(await spawnedWith(["--provider", "faux"])).toBe("faux/faux-1, medium");
		await setSettings();
		expect(await spawnedWith([])).toBe("faux/faux-1, medium");
	});

	it("takes the spawn's thinking level, else subagentThinkingLevel, else the caller's", async () => {
		await setSettings({ subagentThinkingLevel: "low" });
		expect(await spawnedWith([])).toBe("faux/faux-1, low");
		expect(await spawnedWith(["--thinking", "high"])).toBe("faux/faux-1, high");
		expect(await spawnedWith([], { PI_REASONING_LEVEL: "minimal" })).toBe("faux/faux-1, low");
		await setSettings();
		expect(await spawnedWith([], { PI_REASONING_LEVEL: "minimal" })).toBe("faux/faux-1, minimal");
	});

	it("uses both settings in the child's model call", async () => {
		await setSettings({ subagentModel: "faux/faux-2", subagentThinkingLevel: "low" });
		const handle = handleOf(await cli(["spawn", "--prompt", "Both defaults"]));
		await cli(["wait", handle]);
		expect(calls.find((call) => call.prompt === "Task:\nBoth defaults")).toEqual({
			provider: "faux",
			model: "faux-2",
			thinking: "low",
			prompt: "Task:\nBoth defaults",
		});
	});

	it("clamps subagentThinkingLevel to the model, and still refuses an explicit level that the model does not have", async () => {
		await setSettings({ subagentModel: "faux/faux-2", subagentThinkingLevel: "xhigh" });
		expect(await spawnedWith([])).toBe("faux/faux-2, high");
		expect((await cli(["spawn", "--thinking", "xhigh", "--prompt", "x"])).stderr).toBe(
			"faux/faux-2 has no thinking level xhigh\n",
		);
	});

	it("reads a changed settings file at the next spawn", async () => {
		await setSettings({ subagentModel: "faux/faux-2" });
		expect(await spawnedWith([])).toBe("faux/faux-2, medium");
		await setSettings({ subagentModel: "faux/faux-1", subagentThinkingLevel: "low" });
		expect(await spawnedWith([])).toBe("faux/faux-1, low");
	});

	it("refuses an unknown subagentModel, and ignores an invalid key alone", async () => {
		await setSettings({ subagentModel: "faux/nope" });
		expect((await cli(["spawn", "--prompt", "x"])).stderr).toBe("Unknown model: faux/nope\n");
		await setSettings({ subagentModel: "faux-2", subagentThinkingLevel: "low" });
		expect(await spawnedWith([])).toBe("faux/faux-1, low");
		await setSettings({ subagentModel: "faux/faux-2", subagentThinkingLevel: "huge" });
		expect(await spawnedWith([])).toBe("faux/faux-2, medium");
	});

	it("gives the setting to a nested spawn of a child that was spawned with an explicit model", async () => {
		await setSettings({ subagentModel: "faux/faux-2" });
		const handle = handleOf(await cli(["spawn", "--model", "faux-1", "--prompt", "Nest default"]));
		expect((await cli(["wait", handle])).stdout).toContain("Answer to Task:\nNest default child");
		const used = (prompt: string) => calls.find((call) => call.prompt === prompt)?.model;
		expect([used("Task:\nNest default"), used("Task:\nNest default child")]).toEqual(["faux-1", "faux-2"]);
	});

	it("lets a CLI caller without PI_PROVIDER and PI_MODEL spawn when subagentModel is set", async () => {
		const env = { PI_PROVIDER: undefined, PI_MODEL: undefined };
		expect((await cli(["spawn", "--prompt", "x"], env)).stderr).toBe(
			"No provider specified and the caller has no model\n",
		);
		await setSettings({ subagentModel: "faux/faux-2" });
		expect(await spawnedWith([], env)).toBe("faux/faux-2, medium");
	});
});

describe("subagent", { timeout: 30_000 }, () => {
	it("spawns, reports and waits for a child", async () => {
		// The gate keeps the child busy until the spawn output is in.
		gates.set("Task:\nSay hello", Promise.withResolvers());
		const spawned = await cli(["spawn", "--name", "greeter", "--prompt", "Say hello"]);
		gates.get("Task:\nSay hello")?.resolve();
		gates.delete("Task:\nSay hello");
		expect(spawned.stderr).toBe("");
		const handle = handleOf(spawned);
		expect(spawned.stdout).toBe(`Spawned greeter (${handle})\nState: busy\n`);

		const waited = await cli(["wait", handle]);
		expect(waited).toEqual({ code: 0, stdout: `${handle} finished\n\nAnswer to Task:\nSay hello\n`, stderr: "" });
		expect((await cli(["status", handle])).stdout).toBe(`greeter (${handle}): idle (faux/faux-1, medium)\n`);
		expect((await cli(["list"])).stdout).toContain(`greeter (${handle})  idle      faux/faux-1  medium\n`);
		expect(calls.find((call) => call.prompt === "Task:\nSay hello")).toEqual({
			provider: "faux",
			model: "faux-1",
			thinking: "medium",
			prompt: "Task:\nSay hello",
		});
	});

	it("passes the model, thinking level and files to the child", async () => {
		const file = join(root, "spec.md");
		await writeFile(file, "The spec.");

		const spawned = await cli([
			"spawn",
			"--provider",
			"faux",
			"--model",
			"faux-2",
			"--thinking",
			"high",
			"--file",
			file,
			"--prompt",
			"Read it",
		]);

		const handle = handleOf(spawned);
		const prompt = `<file name="${file}">\nThe spec.\n</file>\nTask:\nRead it`;
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to ${prompt}\n`);
		expect(calls.find((call) => call.prompt === prompt)).toEqual({
			provider: "faux",
			model: "faux-2",
			thinking: "high",
			prompt,
		});
		expect((await cli(["status", handle])).stdout).toBe(`${handle}: idle (faux/faux-2, high)\n`);
	});

	it("refuses unknown arguments, models and tools", async () => {
		const cases: [string[], string][] = [
			[["spawn", "--no-skills", "--prompt", "x"], "Unknown spawn argument: --no-skills\n"],
			[["spawn", "--model", "nope", "--prompt", "x"], "Unknown model: faux/nope\n"],
			[["spawn", "--tools", "read,web", "--prompt", "x"], "Unknown tool: web\n"],
			[["spawn", "--tools", "read,grep", "--prompt", "x"], "Unknown tool: grep\n"],
			[["spawn", "--tools", "find", "--prompt", "x"], "Unknown tool: find\n"],
			[["spawn", "--tools", "ls", "--prompt", "x"], "Unknown tool: ls\n"],
			[["status", "abcdef"], "Unknown subagent: abcdef\n"],
			[["spawn", "--thinking", "huge", "--prompt", "x"], "Invalid thinking level: huge\n"],
			[["spawn", "--thinking", "xhigh", "--prompt", "x"], "faux/faux-1 has no thinking level xhigh\n"],
			[["spawn", "--name", "x"], "spawn requires at least one prompt or file\n"],
			[["status", "ABC"], "Invalid subagent handle: ABC\n"],
		];

		const results = await Promise.all(cases.map(([args]) => cli(args)));
		expect(results.map(({ stderr }) => stderr)).toEqual(cases.map(([, error]) => error));
	});

	it("gives a child the project instructions, skills, tools and directory, as a Pi session there", async () => {
		const project = join(root, "project");

		const skill = async (dir: string, name: string) => {
			await mkdir(join(dir, name), { recursive: true });
			await writeFile(
				join(dir, name, "SKILL.md"),
				`---\nname: ${name}\ndescription: The ${name} skill.\n---\nDo it.\n`,
			);
		};

		await mkdir(project);
		await writeFile(join(project, "AGENTS.md"), "Use tabs.");
		await skill(join(project, ".pi", "skills"), "local");
		await skill(join(root, "agent", "skills"), "greet");

		// No decision is saved with `/trust`, so the project skill stays out.
		await cli(["wait", handleOf(await cli(["spawn", "--cwd", project, "--prompt", "Context"]))]);
		const seen = requests.get("Task:\nContext");
		expect(seen?.system).toContain(
			`<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="${join(project, "AGENTS.md")}">\nUse tabs.\n</project_instructions>\n</project_context>`,
		);
		expect(seen?.system).toContain("<name>greet</name>");
		expect(seen?.system).toContain("Use the read tool to load a skill's file");
		expect(seen?.system).not.toContain("<name>local</name>");
		expect(seen?.system).toContain(`<cwd>\n${project}\n</cwd>`);
		expect(seen?.tools).toEqual(["read", "write", "edit", "bash", "subagent", "todo", "codemode"]);
		expect(projectTools(requests.get("Task:\nContext")?.tools)).toEqual([]);

		// Once `/trust` saves the decision, the next request loads the project skill.
		new ProjectTrustStore(join(root, "agent")).set(project, true);
		await cli(["wait", handleOf(await cli(["spawn", "--cwd", project, "--prompt", "Trusted context"]))]);
		expect(requests.get("Task:\nTrusted context")?.system).toContain("<name>local</name>");

		// A child without `read` loads skills with bash.
		await cli(["wait", handleOf(await cli(["spawn", "--cwd", project, "--tools", "bash", "--prompt", "Bash only"]))]);
		expect(requests.get("Task:\nBash only")?.system).toContain("Use bash to load a skill's file");
		expect(requests.get("Task:\nBash only")?.tools).toEqual(["bash"]);
	});

	it("puts Pi's tool-use rules first in a child's system prompt, before the project instructions", async () => {
		const project = join(root, "rules-project");
		await mkdir(project);
		await writeFile(join(project, "AGENTS.md"), "Use spaces.");

		await cli(["wait", handleOf(await cli(["spawn", "--cwd", project, "--prompt", "Rules"]))]);
		const system = requests.get("Task:\nRules")?.system ?? "";
		expect(system).toContain(
			[
				"<rules>",
				"- Use read to examine files instead of cat or sed.",
				"- Use edit for targeted changes; batch changes to one file in a single call.",
				"- Use write only for new files or complete rewrites.",
				"- Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.",
				"</rules>",
			].join("\n"),
		);
		expect(system.indexOf("<rules>")).not.toBe(-1);
		expect(system.indexOf("<rules>")).toBeLessThan(system.indexOf("<project_context>"));
	});

	it("gives a child codemode, whose scripts call its other tools", async () => {
		const { stdout } = await cli(["wait", handleOf(await cli(["spawn", "--prompt", "Codemode"]))]);
		expect(stdout).toContain("Tool said: ");
		// The script changes the output of bash, so the answer has text that the script source does not have.
		expect(stdout).toContain("FROM THE SCRIPT");
	});

	it("gives the child's bash its session ID, provider, model and thinking level", async () => {
		const handle = handleOf(await cli(["spawn", "--thinking", "low", "--prompt", "Environment"]));
		const { stdout } = await cli(["wait", handle]);
		expect(stdout).toMatch(new RegExp(`^${handle} finished\n\nTool said: \\d+ faux faux-1 low main\n`));
	});

	it("gives the child's bash its new model and thinking level after a configure", async () => {
		const handle = handleOf(await cli(["spawn", "--thinking", "low", "--prompt", "Environment"]));
		expect((await cli(["wait", handle])).stdout).toContain(" faux faux-1 low main\n");
		await request({ type: "configure", handle, provider: "faux", model: "faux-2", thinking: "high" }, { start: false });
		await cli(["send", handle, "Task:\nEnvironment"]);
		expect((await cli(["wait", handle])).stdout).toContain(" faux faux-2 high main\n");
	});

	it("keeps a configure of the host agent that comes during its first set-up", async () => {
		const dir = realpathSync(await mkdtemp(join(root, "setup-")));
		expect((await cli(["create", "setup", "--cwd", dir])).code).toBe(0);
		const host = await startHost("setup");

		try {
			const options = { host: "setup", start: false } as const;
			// The first configure sets up the agent with faux-1 and then gives it faux-2.
			expect(
				await request({ type: "configure", handle: AGENT_HANDLE, provider: "faux", model: "faux-2" }, options),
			).toMatchObject({ model: "faux-2" });
			expect(await request({ type: "configure", handle: AGENT_HANDLE, thinking: "low" }, options)).toMatchObject({
				model: "faux-2",
				thinking: "low",
			});
		} finally {
			await host?.close();
		}
	});

	it("gives the children of a host its .optmem folder as MEMORY_DIR", async () => {
		const dir = realpathSync(await mkdtemp(join(root, "memory-")));
		await mkdir(join(dir, ".optmem"));
		expect((await cli(["create", "memory", "--cwd", dir])).code).toBe(0);
		// The spawn runs in root, outside the host directory.
		expect(await memoryOfChild("memory")).toBe(join(dir, ".optmem"));
	});

	it("gives no MEMORY_DIR to the children of a host without a .optmem folder", async () => {
		const dir = realpathSync(await mkdtemp(join(root, "nomemory-")));
		expect((await cli(["create", "nomemory", "--cwd", dir])).code).toBe(0);
		expect(await memoryOfChild("nomemory")).toBe("unset");
	});

	it("gives no MEMORY_DIR to the children of main, even with a .optmem folder in home", async () => {
		await mkdir(join(root, "home", ".optmem"), { recursive: true });
		expect(await memoryOfChild()).toBe("unset");
	});

	it("steers a busy child after its tool round", async () => {
		const cwd = await mkdtemp(join(root, "steer-"));
		const handle = handleOf(await cli(["spawn", "--cwd", cwd, "--prompt", "Use a tool"]));
		await until(() => called("Task:\nUse a tool") === 1);
		expect((await cli(["send", handle, "Focus on errors"])).stdout).toBe(`Steered ${handle}\n`);
		await writeFile(join(cwd, "go"), "");
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to Focus on errors\n`);
		expect((await cli(["send", handle, "Again"])).stdout).toBe(`Prompted ${handle}\n`);
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to Again\n`);
	});

	it("gives a note to an idle child without a turn, and the child reads it with the next input", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Note idle"]));
		await cli(["wait", handle]);
		const before = calls.length;
		const noted = await request({ type: "note", requestId: "idle", handle, text: "Remember blue" }, { start: false });
		expect(noted).toEqual({ child: expect.objectContaining({ handle, state: "idle" }) });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(calls.length).toBe(before);
		expect((await cli(["send", handle, "After note"])).stdout).toBe(`Prompted ${handle}\n`);
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to After note\n`);
		expect(contexts.get("After note")).toEqual(["Task:\nNote idle", "Remember blue", "After note"]);
	});

	it("gives a note to a busy child at its next boundary", async () => {
		const cwd = await mkdtemp(join(root, "note-"));
		const before = called("Task:\nUse a tool");
		const handle = handleOf(await cli(["spawn", "--cwd", cwd, "--prompt", "Use a tool"]));
		await until(() => called("Task:\nUse a tool") === before + 1);
		const noted = await request({ type: "note", requestId: "busy", handle, text: "Busy note" }, { start: false });
		expect(noted?.child.state).toBe("busy");
		await writeFile(join(cwd, "go"), "");
		await cli(["wait", handle]);
		expect(contexts.get("Busy note")).toEqual(["Task:\nUse a tool", "Busy note"]);
	});

	it("keeps a note of a busy child after an abort", async () => {
		gates.set("Task:\nNote gated", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--prompt", "Note gated"]));
		await until(() => called("Task:\nNote gated") === 1);
		await request({ type: "note", requestId: "aborted", handle, text: "Kept note" }, { start: false });
		expect((await request({ type: "abort", handle }, { start: false }))?.state).toBe("idle");
		gates.delete("Task:\nNote gated");
		expect((await cli(["send", handle, "After abort"])).stdout).toBe(`Prompted ${handle}\n`);
		await cli(["wait", handle]);
		expect(contexts.get("After abort")).toEqual(["Task:\nNote gated", "Kept note", "After abort"]);
	});

	it("adds a note with a repeated request ID once, also after a host restart", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Note twice"]));
		await cli(["wait", handle]);
		const note = { type: "note", requestId: "twice", handle, text: "Once" } as const;
		await request(note, { start: false });
		await host?.close();
		host = await startHost();
		await request(note, { start: false });
		await cli(["send", handle, "After twice"]);
		await cli(["wait", handle]);
		expect(contexts.get("After twice")).toEqual(["Task:\nNote twice", "Once", "After twice"]);
	});

	it("refuses a note kind that starts with pi.", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Note kind"]));
		await cli(["wait", handle]);
		const note = { type: "note", requestId: "kind", handle, text: "Bad", kind: "pi.user" } as const;
		await expect(request(note, { start: false })).rejects.toThrow(
			'Invalid note request: kind: must match pattern "^(?!pi\\.|harness\\.typed$)"',
		);
	});

	it("queues a follow-up for a busy child", async () => {
		gates.set("Task:\nHold on", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--prompt", "Hold on"]));
		await until(() => called("Task:\nHold on") === 1);
		expect((await cli(["send", handle, "--follow-up", "Then summarize"])).stdout).toBe(
			`Queued follow-up for ${handle}\n`,
		);
		expect((await cli(["status", handle])).stdout).toBe(`${handle}: busy (faux/faux-1, medium)\n`);
		gates.get("Task:\nHold on")?.resolve();
		expect((await cli(["wait", handle])).stdout).toBe(
			`${handle} finished\n\n2 unread answers, oldest first.\n\n` +
				"--- Answer 1 of 2 ---\nAnswer to Task:\nHold on\n\n--- Answer 2 of 2 ---\nAnswer to Then summarize\n",
		);
	});

	it("renames and stops a child, which a send resumes with its history", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Rename me"]));
		expect((await cli(["rename", handle, "summary"])).stdout).toBe(`Renamed summary (${handle})\n`);
		await cli(["wait", handle]);
		expect((await cli(["stop", handle])).stdout).toBe(`Stopped summary (${handle})\n`);
		expect((await cli(["status", handle])).stdout).toBe(`summary (${handle}): ended (faux/faux-1, medium)\n`);
		expect((await cli(["wait", handle])).stderr).toMatch(/^The child \d+ ended: send a message to resume it\n$/);
		expect((await cli(["send", handle, "After the stop"])).stdout).toBe(`Prompted summary (${handle})\n`);
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to After the stop\n`);
		expect(contexts.get("After the stop")).toEqual(["Task:\nRename me", "After the stop"]);
		expect((await cli(["status", handle])).stdout).toBe(`summary (${handle}): idle (faux/faux-1, medium)\n`);
	});

	it("gives an answer that no wait read with the answer to the next message", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "First"]));

		while ((await cli(["status", handle])).stdout !== `${handle}: idle (faux/faux-1, medium)\n`) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}

		expect((await cli(["send", handle, "Second"])).stdout).toBe(`Prompted ${handle}\n`);
		expect((await cli(["wait", handle])).stdout).toBe(
			`${handle} finished\n\n2 unread answers, oldest first.\n\n` +
				"--- Answer 1 of 2 ---\nAnswer to Task:\nFirst\n\n--- Answer 2 of 2 ---\nAnswer to Second\n",
		);
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to Second\n`);
	});

	it("keeps a message sent during a wait unread for the next wait", async () => {
		gates.set("Task:\nSlow", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--prompt", "Slow"]));
		await until(() => called("Task:\nSlow") === 1);
		const read = Promise.withResolvers<void>();
		// oxlint-disable-next-line typescript/unbound-method -- the spy calls the method with its receiver.
		const done = Push.prototype.done;

		// The wait reads the last request of the child in `done`: `read` resolves once it has.
		const spy = vi.spyOn(Push.prototype, "done").mockImplementation(function (this: Push, child, signal) {
			const lastRequest = async (context: Context) => {
				const last = await child.lastRequest(context);
				read.resolve();

				return last;
			};

			return done.call(this, { ...child, lastRequest }, signal);
		});

		try {
			const waiting = cli(["wait", handle]);
			await read.promise;
			expect((await cli(["send", handle, "--follow-up", "Late"])).stdout).toBe(`Queued follow-up for ${handle}\n`);
			gates.get("Task:\nSlow")?.resolve();
			expect((await waiting).stdout).toBe(`${handle} finished\n\nAnswer to Task:\nSlow\n`);
		} finally {
			spy.mockRestore();
		}

		await until(() => called("Late") === 1);

		while ((await cli(["status", handle])).stdout !== `${handle}: idle (faux/faux-1, medium)\n`) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}

		expect((await cli(["send", handle, "After"])).stdout).toBe(`Prompted ${handle}\n`);
		expect((await cli(["wait", handle])).stdout).toBe(
			`${handle} finished\n\n2 unread answers, oldest first.\n\n` +
				"--- Answer 1 of 2 ---\nAnswer to Late\n\n--- Answer 2 of 2 ---\nAnswer to After\n",
		);
	});

	it("gives an earlier failed turn as an unread answer", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Fail"]));

		while ((await cli(["status", handle])).stdout !== `${handle}: error (faux/faux-1, medium)\n`) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}

		expect((await cli(["send", handle, "Again"])).stdout).toBe(`Prompted ${handle}\n`);
		expect((await cli(["wait", handle])).stdout).toBe(
			`${handle} finished\n\n2 unread answers, oldest first.\n\n` +
				`--- Answer 1 of 2 ---\n(no answer: ${handle} failed: overloaded)\n\n--- Answer 2 of 2 ---\nAnswer to Again\n`,
		);
	});

	it("stops a busy child", async () => {
		gates.set("Task:\nNever", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--prompt", "Never"]));
		await until(() => called("Task:\nNever") === 1);
		expect((await cli(["stop", handle])).stdout).toBe(`Stopped ${handle}\n`);
		await until(() => aborted.has("Task:\nNever"));
		expect((await cli(["list"])).stdout).toMatch(new RegExp(`^${handle}  ended `, "m"));
	});

	it("reports a failed turn as an error", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Fail"]));
		const waited = await cli(["wait", handle]);
		expect(waited.code).toBe(1);
		expect(waited.stderr).toBe(`${handle} failed: overloaded\n`);
		expect((await cli(["status", handle])).stdout).toBe(`${handle}: error (faux/faux-1, medium)\n`);
	});

	it("times out a wait", async () => {
		gates.set("Task:\nSlow", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--prompt", "Slow"]));
		expect((await cli(["wait", handle, "--timeout", "1"])).stderr).toBe(`Timed out after 1s waiting for ${handle}\n`);
		gates.get("Task:\nSlow")?.resolve();
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to Task:\nSlow\n`);
	});

	it("keeps each caller's children apart", async () => {
		const other = { PI_SESSION_ID: "other-session" };
		gates.set("Task:\nMine", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--name", "mine", "--prompt", "Mine"], other));
		expect((await cli(["list"], other)).stdout).toBe(`mine (${handle})  busy      faux/faux-1  medium\n`);
		expect((await cli(["list"], { PI_SESSION_ID: "third" })).stdout).toBe("No subagents\n");
		expect((await cli(["stop", handle], { PI_SESSION_ID: "third" })).stderr).toBe(
			`Subagent ${handle} belongs to another session\n`,
		);
		gates.get("Task:\nMine")?.resolve();
		expect((await cli(["wait", handle], other)).stdout).toBe(`${handle} finished\n\nAnswer to Task:\nMine\n`);
		// Another caller may send to the child, and the child reads who sent it.
		expect((await cli(["send", handle, "Hi"], { PI_SESSION_ID: "third" })).stdout).toBe(`Prompted mine (${handle})\n`);
		expect((await cli(["wait", handle], other)).stdout).toBe(
			`${handle} finished\n\nAnswer to [from Pi session (session:third)]\nHi\n`,
		);
		// A mirror session may send to the child of any caller.
		const mirror = { type: "input", requestId: "mirror-input", handle, message: "From mirror" } as const;
		const sent = await request({ ...mirror, followUp: false }, { start: false });
		expect(sent?.verb).toBe("Prompted");
		expect((await cli(["wait", handle], other)).stdout).toBe(`${handle} finished\n\nAnswer to From mirror\n`);
	});

	it("lets a terminal that is not an agent stop the child of any caller", async () => {
		const other = { PI_SESSION_ID: "stopped-session" };
		gates.set("Task:\nAnyone", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--name", "mine", "--prompt", "Anyone"], other));

		try {
			expect((await cli(["stop", handle])).stdout).toBe(`Stopped mine (${handle})\n`);
			expect(aborted.has("Task:\nAnyone")).toBe(true);
			expect((await cli(["list"], other)).stdout).toBe(`mine (${handle})  ended     faux/faux-1  medium\n`);
		} finally {
			gates.get("Task:\nAnyone")?.resolve();
			gates.delete("Task:\nAnyone");
		}
	});

	it("stops a child by conversation ID, for its caller and for a terminal that is not an agent", async () => {
		const other = await spawnWithId("other-session");
		const third = { PI_SESSION_ID: "third" };
		expect((await cli(["stop", "--conversation", other.id], third)).stderr).toBe(
			`The conversation ${other.id} is not a child of this caller\n`,
		);
		expect((await cli(["stop", "--conversation", other.id])).stdout).toBe(`Stopped ${other.handle}\n`);
		expect((await cli(["status", other.handle])).stdout).toBe(`${other.handle}: ended (faux/faux-1, medium)\n`);

		const own = await spawnWithId("third");
		expect((await cli(["stop", "--conversation", own.id], third)).stdout).toBe(`Stopped ${own.handle}\n`);
		expect((await cli(["stop", "--conversation", "999999"])).stderr).toBe("Unknown conversation: 999999\n");
		expect((await cli(["stop", "--conversation", own.id, "extra"])).stderr).toContain("Usage:");

		// Both targets at once: the type refuses it, so the line goes through JSON.
		const both = JSON.parse(JSON.stringify({ type: "stop", caller: "cli", handle: own.handle, conversation: own.id }));
		await expect(request(both, { start: false })).rejects.toThrow("Invalid stop request: conversation: not allowed");
	});

	it("lets a child spawn a child, but not a third level, with agentDepthLimit 2", async () => {
		await setSettings({ agentDepthLimit: 2 });
		const handle = handleOf(await cli(["spawn", "--prompt", "Nest"]));
		const { stdout } = await cli(["wait", handle]);
		// A nested child that ends before its parent's wait comes also gives its answer as a message to the parent.
		expect(stdout).toContain("Tool said: Spawned nested (");
		expect(stdout).toContain("finished\n\nTool said: Nested subagents are disabled");
		expect(called("Task:\nNest")).toBe(2);
		// The nested child belongs to its parent, not to this caller.
		expect((await cli(["list"])).stdout).not.toContain("nested");
	});

	it("stops the children that a child spawned with it", async () => {
		await setSettings({ agentDepthLimit: 2 });
		const handle = handleOf(await cli(["spawn", "--prompt", "Nest"]));
		const nested = /Spawned nested \(([a-z0-9]+)\)/.exec((await cli(["wait", handle])).stdout)?.[1] ?? "";
		expect((await cli(["status", nested])).stdout).toContain(`nested (${nested})`);
		expect((await cli(["stop", handle])).stdout).toBe(`Stopped ${handle}\n`);
		expect((await cli(["status", nested])).stdout).toContain(`nested (${nested}): ended`);
	});

	it("lets a child spawn a child with the tool, and gives the child at agentDepthLimit 2 no subagent tool", async () => {
		await setSettings({ agentDepthLimit: 2 });
		const handle = handleOf(await cli(["spawn", "--prompt", "Nest tool"]));
		const { stdout } = await cli(["wait", handle]);
		expect(stdout).toMatch(
			new RegExp(
				`^${handle} finished\n\nTool said: [a-z0-9]+ finished\n\nTool said: <harness>\n\\[error\\] Tool subagent is not available\n`,
			),
		);
		expect(requests.get("Task:\nNest tool")?.tools).toEqual(["read", "write", "edit", "bash", "todo", "codemode"]);
		expect(projectTools(requests.get("Task:\nNest tool")?.tools)).toEqual([]);
		expect(called("Task:\nNest tool")).toBe(2);
	});

	it("nests subagents 4 levels deep without agentDepthLimit", async () => {
		await setSettings();
		const before = called("Task:\nNest");
		const { stdout } = await cli(["wait", handleOf(await cli(["spawn", "--prompt", "Nest"]))]);
		expect(stdout).toContain("Nested subagents are disabled");
		expect(called("Task:\nNest") - before).toBe(4);
	});

	it("runs a send and a wait in one message in order", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Send and wait"]));
		const { stdout } = await cli(["wait", handle]);
		expect(stdout).toMatch(
			new RegExp(
				`^${handle} finished\n\nTool said: [a-z0-9]+ finished\n\nAnswer to \\[from ${handle}\\]\nSent message\n`,
			),
		);
		// The child gets the message after the line that names its sender, the child that spawned it.
		expect(called(`[from ${handle}]\nSent message`)).toBe(1);
	});

	it("runs the tool in a pi-durable host and reruns a wait after a restart", async () => {
		reports.length = 0;
		const context = BACKGROUND_CONTEXT;
		const store = join(root, "durable-host.sqlite");
		gates.set("Task:\nDurable child", Promise.withResolvers());
		const waiting = Promise.withResolvers<string>();
		toolWaits.set("Durable", waiting);
		let harness = await openDurable(store);

		try {
			const conversation = await harness.root(context, {
				agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: root },
			});

			await conversation.submit({ type: "input", content: "Durable", requestId: "durable" }, context);
			const handle = await waiting.promise;
			await until(() => called("Task:\nDurable child") === 1);
			// Let the wait reach the host before the restart.
			await new Promise((resolve) => setTimeout(resolve, 200));
			await harness.close(context);
			harness = await openDurable(store);
			harness.resume();
			gates.get("Task:\nDurable child")?.resolve();
			const reopened = await harness.root(context);
			const submission = await reopened.submit({ type: "input", content: "Durable", requestId: "durable" }, context);
			const settled = await submission.wait(context);

			expect(await answerContent(harness, settled)).toEqual([
				{ type: "text", text: `Tool said: ${handle} finished\n\nAnswer to Task:\nDurable child\n` },
			]);
			expect(called("Task:\nDurable child")).toBe(1);
			expect(reports).toEqual([]);
		} finally {
			await harness.close(context);
		}
	});

	it("reruns a pi-durable spawn after a restart and reaches the same child", async () => {
		reports.length = 0;
		const context = BACKGROUND_CONTEXT;
		const store = join(root, "durable-spawn.sqlite");
		let harness = await openDurableTool(store, true);

		try {
			const conversation = await harness.root(context, {
				agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: root },
			});

			const caller = `durable-test:${conversation.id}`;
			await conversation.submit({ type: "input", content: "Durable spawn", requestId: "durable-spawn" }, context);
			await until(() => called("Task:\nDurable spawned") === 1);
			await harness.close(context);
			harness = await openDurableTool(store, false);
			harness.resume();
			const reopened = await harness.root(context);

			const submission = await reopened.submit(
				{ type: "input", content: "Durable spawn", requestId: "durable-spawn" },
				context,
			);

			const settled = await submission.wait(context);
			const content = await answerContent(harness, settled);
			const children = await request({ type: "list", caller }, { start: false });
			expect(children).toHaveLength(1);
			expect(content).toEqual([
				{
					type: "text",
					text: `Tool said: ${children?.[0]?.handle} finished\n\nAnswer to Task:\nDurable spawned\n`,
				},
			]);
			expect(called("Task:\nDurable spawned")).toBe(1);
			expect(reports).toEqual([]);
		} finally {
			await harness.close(context);
		}
	});

	it("refuses a pi-durable spawn from a conversation without a working directory", async () => {
		reports.length = 0;
		const context = BACKGROUND_CONTEXT;
		const harness = await openDurable(join(root, "durable-no-cwd.sqlite"));

		try {
			const conversation = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
			const submission = await conversation.submit({ type: "input", content: "No cwd", requestId: "no-cwd" }, context);
			const [first] = await answerContent(harness, await submission.wait(context));
			const text = first?.type === "text" ? first.text : "";
			expect(text).toContain("spawn requires a caller with a working directory");
			expect(called("Task:\nNo cwd child")).toBe(0);
			expect(reports).toEqual([]);
		} finally {
			await harness.close(context);
		}
	});

	it("dedupes spawn and send by request ID", async () => {
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");

		try {
			const spawn = {
				type: "spawn",
				requestId: "spawn-once",
				caller: "cli",
				notify: true,
				provider: "faux",
				model: "faux-1",
				callerThinking: "medium",
				cwd: root,
				prompt: "Once",
			} as const;

			const [first, second] = await Promise.all([client.request(spawn), client.request(spawn)]);
			expect(second.handle).toBe(first.handle);
			await client.request({ type: "wait", handle: first.handle, timeout: 10 });

			const send = {
				type: "send",
				requestId: "send-once",
				caller: "cli",
				handle: first.handle,
				message: "Twice?",
				followUp: false,
				notify: true,
			} as const;

			await client.request(send);
			await client.request(send);
			expect(await client.request({ type: "wait", handle: first.handle, timeout: 10 })).toEqual({
				answer: "Answer to Twice?",
			});
			// A repeat after success finds its first submission and does not move `wait` back to it.
			await client.request(spawn);
			expect(await client.request({ type: "wait", handle: first.handle, timeout: 10 })).toEqual({
				answer: "Answer to Twice?",
			});
			await client.request({ ...send, requestId: "send-newer", message: "Newer" });
			expect(await client.request({ type: "wait", handle: first.handle, timeout: 10 })).toEqual({
				answer: "Answer to Newer",
			});
			await client.request(send);
			expect(await client.request({ type: "wait", handle: first.handle, timeout: 10 })).toEqual({
				answer: "Answer to Newer",
			});
		} finally {
			client.close();
		}

		expect(called("Once")).toBe(1);
		expect(called("Twice?")).toBe(1);
		expect(called("Newer")).toBe(1);
	});

	it("refuses a socket spawn without a working directory before it creates a child", async () => {
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");
		const caller = "cli-no-cwd";

		try {
			const spawn = {
				type: "spawn",
				requestId: "spawn-no-cwd",
				caller,
				notify: true,
				provider: "faux",
				model: "faux-1",
				callerThinking: "medium",
				prompt: "Nowhere",
			};

			expect(await rawError(JSON.stringify(spawn))).toBe("Invalid spawn request: cwd: required");
			expect(await client.request({ type: "list", caller })).toEqual([]);
		} finally {
			client.close();
		}
	});

	it("refuses a request line that does not match the protocol", async () => {
		expect(await rawError(JSON.stringify({ type: "nope" }))).toBe('no loaded entry serves request type "nope"');
		expect(await rawError(JSON.stringify({ type: "watch-tree" }))).toBe(
			'no loaded entry serves request type "watch-tree"',
		);
		expect(await rawError(JSON.stringify({ type: "status" }))).toBe("Invalid status request: handle: required");
		expect(await rawError("[]")).toBe("Invalid request");

		const spawn = {
			type: "spawn",
			requestId: "spawn-huge",
			caller: "cli-huge",
			notify: true,
			provider: "faux",
			model: "faux-1",
			thinking: "huge",
			callerThinking: "medium",
			cwd: process.cwd(),
			prompt: "Huge",
		};

		expect(await rawError(JSON.stringify(spawn))).toBe(
			"Invalid spawn request: thinking: must be equal to one of the allowed values",
		);

		const note = { type: "note", requestId: "pi-kind", handle: "abc123", text: "Bad", kind: "pi.x" };
		expect(await rawError(JSON.stringify(note))).toBe(
			'Invalid note request: kind: must match pattern "^(?!pi\\.|harness\\.typed$)"',
		);

		const conversationNote = { type: "note", requestId: "pi-kind", conversation: "c1", text: "Bad", kind: "pi.x" };
		expect(await rawError(JSON.stringify(conversationNote))).toBe(
			'Invalid note request: kind: must match pattern "^(?!pi\\.|harness\\.typed$)"',
		);

		const typedNote = { type: "note", requestId: "typed-kind", handle: "abc123", text: "Go", kind: TYPED_KIND };
		expect(await rawError(JSON.stringify(typedNote))).toBe(
			'Invalid note request: kind: must match pattern "^(?!pi\\.|harness\\.typed$)"',
		);
		expect(await rawError(JSON.stringify({ type: "watch" }))).toBe("Invalid watch request: handle: required");
	});

	it("keeps the prompt of a spawn that stopped before its submit, also after a send", async () => {
		await host?.close();
		const open = Harness.open.bind(Harness);

		const opened = vi.spyOn(Harness, "open").mockImplementationOnce(async (...args) => {
			const harness = await open(...args);
			const lookup = harness.conversation.bind(harness);
			let stopped = false;

			// The first lookup of the child's conversation after the spawn commits its record is the one before the submit.
			vi.spyOn(harness, "conversation").mockImplementation(async (id, lookupContext) => {
				const state = await harness.snapshot(ChildRecords, lookupContext);
				const handle = state?.requests["spawn-interrupted"];

				if (!stopped && handle !== undefined && state?.children[handle]?.conversationId === id) {
					stopped = true;
					throw new Error("Stopped before submit");
				}

				return lookup(id, lookupContext);
			});

			return harness;
		});

		const caller = "interrupted";

		const spawn = {
			type: "spawn",
			requestId: "spawn-interrupted",
			caller,
			notify: true,
			provider: "faux",
			model: "faux-1",
			callerThinking: "medium",
			cwd: root,
			prompt: "First prompt",
		} as const;

		try {
			host = await startHost();
			const client = await connect({ start: false });

			if (client === undefined) throw new Error("no host");

			try {
				await expect(client.request(spawn)).rejects.toThrow("Stopped before submit");
			} finally {
				client.close();
			}

			await host?.close();
		} finally {
			opened.mockRestore();
		}

		host = await startHost();
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");

		try {
			const [child] = await client.request({ type: "list", caller });

			if (child === undefined) throw new Error("no child");
			const handle = child.handle;
			await client.request({
				type: "send",
				requestId: "send-between",
				caller,
				handle,
				message: "Between",
				followUp: false,
				notify: true,
			});
			expect(await client.request({ type: "wait", handle, timeout: 10 })).toEqual({
				answer: "Answer to [from Pi session (session:interrupted)]\nBetween",
			});
			expect((await client.request(spawn)).handle).toBe(handle);
			expect(await client.request({ type: "wait", handle, timeout: 10 })).toEqual({
				answer: "Answer to First prompt",
			});
		} finally {
			client.close();
		}

		expect(called("First prompt")).toBe(1);
		expect(called("[from Pi session (session:interrupted)]\nBetween")).toBe(1);
	});

	it("replies to the requests in flight that the host is closing before it closes", async () => {
		gates.set("Task:\nClosing gated", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--prompt", "Closing gated"]));
		await until(() => called("Task:\nClosing gated") === 1);
		const client = await connect({ start: false });

		try {
			if (client === undefined) throw new Error("no host");
			const waiting = client.request({ type: "wait", handle, timeout: 60 });
			const rejected = expect(waiting).rejects.toThrow("The host is closing");
			await new Promise((resolve) => setTimeout(resolve, 100));
			await host?.close();
			await rejected;
		} finally {
			client?.close();
			gates.get("Task:\nClosing gated")?.resolve();
			gates.delete("Task:\nClosing gated");
			host = await startHost();
		}
	});

	it("gives the real state of the child when a spawn repeats", async () => {
		const scope = {
			caller: "replay-session",
			callKey: "replay-call",
			provider: "faux",
			model: "faux-1",
			thinking: "medium",
			cwd: root,
			send: sendToHost,
			signal: undefined,
		};

		const spawn: ToolArgs = { action: "spawn", prompts: ["Replayed spawn"], key: "replay" };
		const first = await runTool(spawn, scope);
		const handle = handleOf({ code: 0, stdout: first.text, stderr: "" });
		await runTool({ action: "wait", handle }, scope);
		expect((await runTool(spawn, scope)).text).toBe(`Spawned ${handle}\nState: idle\n`);
		expect(called("Task:\nReplayed spawn")).toBe(1);
	});

	it("gives the abort of the user as the answer of wait, not as an error", async () => {
		const scope = {
			caller: "user-abort-session",
			callKey: "user-abort-call",
			provider: "faux",
			model: "faux-1",
			thinking: "medium",
			cwd: root,
			send: sendToHost,
			signal: undefined,
		};

		gates.set("Task:\nUser abort wait", Promise.withResolvers());
		const spawned = await runTool({ action: "spawn", prompts: ["User abort wait"], key: "user-abort" }, scope);
		const handle = handleOf({ code: 0, stdout: spawned.text, stderr: "" });
		await until(() => called("Task:\nUser abort wait") === 1);
		await request({ type: "abort", handle }, { start: false });
		expect((await runTool({ action: "wait", handle }, scope)).text).toBe(
			`${handle} finished\n\nThe user aborted the turn of ${handle}.\n`,
		);
	});

	it("waits longer before each new push of a child that fails, and tries again without a commit", async () => {
		const store = await restartWithStore();
		const handle = "backoff1";
		// SAFETY: no conversation has this ID, so each push of the child fails.
		const conversationId = 987_654_321 as ConversationId;
		const warning = `Missing conversation ${conversationId}`;
		const writes = vi.spyOn(process.stderr, "write");
		const warnings = () => writes.mock.calls.filter(([text]) => String(text).includes(warning)).length;
		const client = await connect({ start: false });
		const failed = async () => (await degradedStates()).filter((state) => state.kind === "push-failed");

		try {
			if (client === undefined) throw new Error("no host");
			const pending = client.request({ type: "answers", caller: "backoff-session" });
			pending.catch(() => undefined);
			await store.commit(async (tx) => {
				(await tx.doc(ChildRecords)).children[handle] = {
					caller: "backoff-session",
					createdAt: new Date().toISOString(),
					conversationId,
					requests: [{ id: "backoff-request", notify: true }],
					read: 0,
					labels: [],
				};
			}, BACKGROUND_CONTEXT);
			await until(() => warnings() === 1);

			for (let rename = 0; rename < 5; rename++) {
				await store.commit(async (tx) => {
					const record = (await tx.doc(ChildRecords)).children[handle];

					if (record !== undefined) record.name = `backoff-${rename}`;
				}, BACKGROUND_CONTEXT);
			}

			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(warnings()).toBe(1);
			await until(() => warnings() === 2);
			expect(await failed()).toEqual([
				{ kind: "push-failed", line: `The push of ${handle} failed: ${warning}`, since: expect.any(Number) },
			]);

			// The state ends when the record goes.
			await store.commit(async (tx) => {
				delete (await tx.doc(ChildRecords)).children[handle];
			}, BACKGROUND_CONTEXT);
			await vi.waitFor(async () => expect(await failed()).toEqual([]), WAIT);
		} finally {
			client?.close();
			writes.mockRestore();
			await store.commit(async (tx) => {
				delete (await tx.doc(ChildRecords)).children[handle];
			}, BACKGROUND_CONTEXT);
		}
	});

	it("keeps the order of the answers to a caller when the push of the older child fails", async () => {
		const store = await restartWithStore();
		const parent = handleOf(await cli(["spawn", "--prompt", "Ordered parent"]));
		await cli(["wait", parent]);
		const id = (await store.snapshot(ChildRecords, BACKGROUND_CONTEXT))?.children[parent]?.conversationId;
		const conversation = store.conversation.bind(store);
		const pushed: string[] = [];
		let refused = false;

		const lookups = vi.spyOn(store, "conversation").mockImplementation(async (...args) => {
			const found = await conversation(...args);

			// oxlint-disable-next-line typescript/unbound-method -- the condition only reads whether `admit` is a spy.
			if (found !== undefined && args[0] === id && !vi.isMockFunction(found.admit)) {
				const admitter: TxAdmit = found;
				const admit = admitter.admit.bind(admitter);
				vi.spyOn(admitter, "admit").mockImplementation(async (...admitted) => {
					const [, draft] = admitted;
					const content = draft.type === "input" ? JSON.stringify(draft.content) : "";

					if (!refused && content.includes("Ordered older")) {
						refused = true;
						throw new Error("Input refused once");
					}

					if (content.includes("Ordered older")) pushed.push("older");

					if (content.includes("Ordered younger")) pushed.push("younger");

					return admit(...admitted);
				});
			}

			return found;
		});

		const client = await connect({ start: false });

		try {
			if (client === undefined) throw new Error("no host");

			for (const name of ["older", "younger"]) {
				await client.request({
					type: "spawn",
					requestId: `ordered-${name}`,
					caller: String(id),
					notify: true,
					provider: "faux",
					model: "faux-1",
					callerThinking: "medium",
					cwd: root,
					prompt: `Ordered ${name}`,
				});
			}

			await until(() => pushed.length === 2);
			expect(refused).toBe(true);
			expect(pushed).toEqual(["older", "younger"]);
		} finally {
			client?.close();
			lookups.mockRestore();
		}
	});

	it("holds the answers of the user to a caller while the push of its child waits after a failure", async () => {
		const store = await restartWithStore();
		const parent = handleOf(await cli(["spawn", "--prompt", "Held parent"]));
		await cli(["wait", parent]);
		const id = (await store.snapshot(ChildRecords, BACKGROUND_CONTEXT))?.children[parent]?.conversationId;
		const conversation = store.conversation.bind(store);
		const pushed: string[] = [];
		let refused = false;

		const lookups = vi.spyOn(store, "conversation").mockImplementation(async (...args) => {
			const found = await conversation(...args);

			// oxlint-disable-next-line typescript/unbound-method -- the condition only reads whether `admit` is a spy.
			if (found !== undefined && args[0] === id && !vi.isMockFunction(found.admit)) {
				const admitter: TxAdmit = found;
				const admit = admitter.admit.bind(admitter);
				vi.spyOn(admitter, "admit").mockImplementation(async (...admitted) => {
					const [, draft] = admitted;
					const content = draft.type === "input" ? JSON.stringify(draft.content) : "";

					if (!refused && content.includes("Held child")) {
						refused = true;
						throw new Error("Input refused once");
					}

					if (content.includes("Held child")) pushed.push("child");

					if (content.includes("the user answered ask")) pushed.push("user");

					return admit(...admitted);
				});
			}

			return found;
		});

		const client = await connect({ start: false });

		try {
			if (client === undefined) throw new Error("no host");

			await client.request({
				type: "spawn",
				requestId: "held-child",
				caller: String(id),
				notify: true,
				provider: "faux",
				model: "faux-1",
				callerThinking: "medium",
				cwd: root,
				prompt: "Held child",
			});

			// The answer comes while the push of the child waits 1 s after its failure.
			await until(() => refused);

			const written = await client.request({
				type: "ask",
				action: "round",
				caller: String(id),
				asks: [{ title: "Held ask" }],
			});

			if (!("asks" in written)) throw new Error("no asks");
			const answers = written.asks.map((ask) => ({ id: ask.id, answer: "own", label: "Yes" }));
			await client.request({ type: "ask", action: "answer", caller: "user", answers });
			await until(() => pushed.length === 2);
			expect(pushed).toEqual(["child", "user"]);
		} finally {
			client?.close();
			lookups.mockRestore();
		}
	});

	it("keeps the order of the answers to a caller when the take of the older child fails", async () => {
		const store = await restartWithStore();
		const parent = handleOf(await cli(["spawn", "--prompt", "Taken parent"]));
		await cli(["wait", parent]);

		const idOf = async (handle: string) =>
			(await store.snapshot(ChildRecords, BACKGROUND_CONTEXT))?.children[handle]?.conversationId;

		const id = await idOf(parent);
		const conversation = store.conversation.bind(store);
		const snapshot = store.snapshot.bind(store);
		const place = { store, models, registry: durable.createRegistry().snapshot(), uninherited: [] };
		const owner = { kind: "detached", root: await store.root(BACKGROUND_CONTEXT) } as const;
		const ids = new Map<string, ConversationId | undefined>();
		const pushed: string[] = [];
		let armed = false;
		let refusedWhenReady = false;

		const lookups = vi.spyOn(store, "conversation").mockImplementation(async (...args) => {
			const found = await conversation(...args);

			// oxlint-disable-next-line typescript/unbound-method -- the condition only reads whether `admit` is a spy.
			if (found !== undefined && args[0] === id && !vi.isMockFunction(found.admit)) {
				const admitter: TxAdmit = found;
				const admit = admitter.admit.bind(admitter);
				vi.spyOn(admitter, "admit").mockImplementation(async (...admitted) => {
					const [, draft] = admitted;
					const content = draft.type === "input" ? JSON.stringify(draft.content) : "";

					if (content.includes("Taken older")) pushed.push("older");

					if (content.includes("Taken younger")) pushed.push("younger");

					return admit(...admitted);
				});
			}

			return found;
		});

		// The take of the older child fails until the younger child is done, then once more, with both answers ready.
		const reads = vi.spyOn(store, "snapshot").mockImplementation(async (...args) => {
			const [doc, of] = args;

			if (armed && doc.definition.kind === "pi-subagent.child" && String(of) === String(ids.get("older"))) {
				const younger = await createChildren(durable).find(
					place,
					owner,
					{ id: String(ids.get("younger")) },
					BACKGROUND_CONTEXT,
				);

				const ready = (await younger?.state(BACKGROUND_CONTEXT)) === "idle";

				if (!ready) throw new Error("Take refused until the younger child is done");

				if (!refusedWhenReady) {
					refusedWhenReady = true;
					throw new Error("Take refused once more");
				}
			}

			return snapshot(...args);
		});

		const client = await connect({ start: false });

		try {
			if (client === undefined) throw new Error("no host");

			for (const name of ["older", "younger"] as const) {
				gates.set(`Taken ${name}`, Promise.withResolvers());

				const { handle } = await client.request({
					type: "spawn",
					requestId: `taken-${name}`,
					caller: String(id),
					notify: true,
					provider: "faux",
					model: "faux-1",
					callerThinking: "medium",
					cwd: root,
					prompt: `Taken ${name}`,
				});

				ids.set(name, await idOf(handle));
			}

			armed = true;
			gates.get("Taken older")?.resolve();
			gates.get("Taken younger")?.resolve();

			await until(() => pushed.length === 2);
			expect(refusedWhenReady).toBe(true);
			expect(pushed).toEqual(["older", "younger"]);
		} finally {
			client?.close();
			reads.mockRestore();
			lookups.mockRestore();
			gates.delete("Taken older");
			gates.delete("Taken younger");
		}
	});

	it("shows a child that the library ended as ended, refuses a wait, keeps it ended after a note, and resumes it with a send", async () => {
		const store = await restartWithStore();
		const handle = handleOf(await cli(["spawn", "--prompt", "Closed later"]));
		await cli(["wait", handle]);
		const id = (await store.snapshot(ChildRecords, BACKGROUND_CONTEXT))?.children[handle]?.conversationId;
		const place = { store, models, registry: durable.createRegistry().snapshot(), uninherited: [] };
		const owner = { kind: "detached", root: await store.root(BACKGROUND_CONTEXT) } as const;
		const child = await createChildren(durable).find(place, owner, { id: String(id) }, BACKGROUND_CONTEXT);
		await child?.close(BACKGROUND_CONTEXT);
		expect((await cli(["status", handle])).stdout).toBe(`${handle}: ended (faux/faux-1, medium)\n`);
		expect((await cli(["wait", handle])).stderr).toBe(`The child ${id} ended: send a message to resume it\n`);
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");

		try {
			expect((await client.request({ type: "watch", handle })).child.state).toBe("ended");
			const note = { type: "note", requestId: "note-closed", handle, text: "Noted after the close" } as const;
			expect((await client.request(note)).child.state).toBe("ended");
		} finally {
			client.close();
		}

		expect((await cli(["send", handle, "After the close"])).stdout).toBe(`Prompted ${handle}\n`);
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to After the close\n`);
		expect(contexts.get("After the close")).toEqual([
			"Task:\nClosed later",
			"Noted after the close",
			"After the close",
		]);
	});

	it("keeps the request of a send whose host stops after its admission, with no retry", async () => {
		const store = await restartWithStore();
		const handle = handleOf(await cli(["spawn", "--prompt", "Before the stop"]));
		await cli(["wait", handle]);
		const failing = failCommitAfterAdmission(store, "Sent at the stop");
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");

		const send = {
			type: "send",
			requestId: "send-stop",
			caller: "cli",
			handle,
			message: "Sent at the stop",
			followUp: false,
			notify: true,
		} as const;

		try {
			await Promise.allSettled([client.request(send)]);
		} finally {
			failing.restore();
			client.close();
		}

		const restarted = await restartWithStore();
		expect((await restarted.snapshot(ChildRecords, BACKGROUND_CONTEXT))?.children[handle]?.requests).toContainEqual({
			id: "send-stop",
			notify: true,
		});
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to Sent at the stop\n`);
		expect(called("Sent at the stop")).toBe(1);
	});

	it("keeps the request of a spawn whose host stops after its admission, with no retry", async () => {
		const store = await restartWithStore();
		const failing = failCommitAfterAdmission(store, "Spawned at the stop");
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");

		const spawn = {
			type: "spawn",
			requestId: "spawn-stop",
			caller: "spawn-stopper",
			notify: true,
			provider: "faux",
			model: "faux-1",
			callerThinking: "medium",
			cwd: root,
			prompt: "Spawned at the stop",
		} as const;

		try {
			await Promise.allSettled([client.request(spawn)]);
		} finally {
			failing.restore();
			client.close();
		}

		const restarted = await restartWithStore();
		const records = await restarted.snapshot(ChildRecords, BACKGROUND_CONTEXT);
		const handle = records?.requests["spawn-stop"];

		if (handle === undefined) throw new Error("no child");
		expect(records?.children[handle]?.requests).toEqual([{ id: "spawn:spawn-stop", notify: true }]);
		const waiter = await connect({ start: false });

		if (waiter === undefined) throw new Error("no host");

		try {
			expect(await waiter.request({ type: "wait", handle, timeout: 10 })).toEqual({
				answer: "Answer to Spawned at the stop",
			});
		} finally {
			waiter.close();
		}

		expect(called("Spawned at the stop")).toBe(1);
	});

	it("keeps a send whose admission fails out of the child's requests, with the error of the admission", async () => {
		const store = await restartWithStore();
		const handle = handleOf(await cli(["spawn", "--prompt", "Send fails"]));
		await cli(["wait", handle]);
		const id = (await store.snapshot(ChildRecords, BACKGROUND_CONTEXT))?.children[handle]?.conversationId;
		const conversation = store.conversation.bind(store);
		let armed = true;
		let failing: { mockRestore(): void } | undefined;

		const lookups = vi.spyOn(store, "conversation").mockImplementation(async (...args) => {
			const found = await conversation(...args);

			if (found !== undefined && args[0] === id && armed) {
				vi.spyOn(found, "admit").mockImplementationOnce(async () => {
					armed = false;
					// The next commit fails too, so the error of the admission must not depend on it.
					failing = vi.spyOn(store, "commit").mockImplementationOnce(async () => {
						throw new Error("Store failed");
					});
					throw new Error("Stopped at the admission");
				});
			}

			return found;
		});

		try {
			expect((await cli(["send", handle, "Lost"])).stderr).toBe("Stopped at the admission\n");
		} finally {
			lookups.mockRestore();
			failing?.mockRestore();
		}

		expect((await store.snapshot(ChildRecords, BACKGROUND_CONTEXT))?.children[handle]?.requests).toHaveLength(1);
		expect((await cli(["status", handle])).stdout).toBe(`${handle}: idle (faux/faux-1, medium)\n`);
		expect(called("Lost")).toBe(0);
	});

	it("starts a new child for a spawn with the name of an ended child, and leaves the ended one ended", async () => {
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");
		const caller = "namer";

		const spawn = {
			type: "spawn",
			caller,
			notify: true,
			provider: "faux",
			model: "faux-1",
			callerThinking: "medium",
			cwd: root,
			name: "twin",
		} as const;

		try {
			const first = await client.request({ ...spawn, requestId: "twin-1", prompt: "Twin one" });
			await client.request({ type: "wait", handle: first.handle, timeout: 10 });
			await client.request({ type: "stop", caller, handle: first.handle });
			const second = await client.request({ ...spawn, requestId: "twin-2", prompt: "Twin two" });
			await client.request({ type: "wait", handle: second.handle, timeout: 10 });

			expect(second.handle).not.toBe(first.handle);
			expect(await client.request({ type: "status", handle: first.handle })).toMatchObject({ state: "ended" });
			expect(await client.request({ type: "status", handle: second.handle })).toMatchObject({ name: "twin" });
		} finally {
			client.close();
		}

		expect(called("Twin two")).toBe(1);
	});

	it("gives the ended child to a repeated spawn of a child that was stopped, and sends nothing", async () => {
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");
		const caller = "stopper";

		const spawn = {
			type: "spawn",
			requestId: "spawn-stopped",
			caller,
			notify: true,
			provider: "faux",
			model: "faux-1",
			callerThinking: "medium",
			cwd: root,
			prompt: "Stopped once",
		} as const;

		try {
			const { handle } = await client.request(spawn);
			await client.request({ type: "wait", handle, timeout: 10 });
			await client.request({ type: "stop", caller, handle });
			expect(await client.request(spawn)).toMatchObject({ handle, state: "ended" });
			expect(await client.request({ type: "list", caller })).toMatchObject([{ handle, state: "ended" }]);
		} finally {
			client.close();
		}

		expect(called("Stopped once")).toBe(1);
	});

	it("finishes a turn after the host restarts", async () => {
		gates.set("Task:\nSurvive", Promise.withResolvers());
		const handle = handleOf(await cli(["spawn", "--prompt", "Survive"]));
		await until(() => called("Task:\nSurvive") === 1);
		await host?.close();
		gates.delete("Task:\nSurvive");
		host = await startHost();
		expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to Task:\nSurvive\n`);
		expect(called("Task:\nSurvive")).toBe(2);
	});

	it("resumes a tool call of a child after the host restarts", async () => {
		gates.set("Task:\nResume wait child", Promise.withResolvers());
		const waiting = Promise.withResolvers<string>();
		toolWaits.set("Task:\nResume wait", waiting);
		const handle = handleOf(await cli(["spawn", "--prompt", "Resume wait"]));
		const nested = await waiting.promise;
		await until(() => called("Task:\nResume wait child") === 1);
		// Let the wait reach the host before the restart.
		await new Promise((resolve) => setTimeout(resolve, 200));
		await host?.close();
		gates.delete("Task:\nResume wait child");
		host = await startHost();
		expect((await cli(["wait", handle])).stdout).toBe(
			`${handle} finished\n\nTool said: ${nested} finished\n\nAnswer to Task:\nResume wait child\n`,
		);
	});

	it("refuses a store from before the children library", async () => {
		const stateDir = await childrenStore("old-state", 1);
		await expect(runHost({ host: "old-state", cwd: stateDir, models })).rejects.toThrow(
			`${join(stateDir, "durable.sqlite")} was written by an older pi-subagent`,
		);
	});

	it("keeps the children and the requests of a store from version 2", async () => {
		process.env.XDG_STATE_HOME = join(root, "state-v2");
		const caller = "v2-session";

		try {
			const conversationId = await olderChildrenStore(2, caller, (id) => ({
				children: {
					v2kid: {
						caller,
						createdAt: new Date().toISOString(),
						conversationId: id,
						sent: ["spawn:x", "q"],
						quiet: ["q"],
						read: 1,
						pushed: "spawn:x",
					},
				},
				requests: { x: "v2kid" },
			}));

			const migrated = await runHost({ host: "main", cwd: hostDir("main"), models });

			try {
				const children = await request({ type: "list", caller }, { start: false });
				expect(children?.map((info) => info.handle)).toEqual(["v2kid"]);
			} finally {
				await migrated?.close();
			}

			expect(await storedChildren()).toMatchObject({
				children: {
					v2kid: {
						caller,
						conversationId,
						requests: [
							{ id: "spawn:x", notify: true },
							{ id: "q", notify: false },
						],
						read: 1,
						pushed: "spawn:x",
					},
				},
				requests: { x: "v2kid" },
			});
		} finally {
			process.env.XDG_STATE_HOME = join(root, "state");
		}
	});

	it("loads a child that a store from version 3 marked rlm as any child", async () => {
		process.env.XDG_STATE_HOME = join(root, "state-v3");
		const caller = "v3-session";

		try {
			const conversationId = await olderChildrenStore(3, caller, (id) => ({
				children: {
					v3kid: {
						caller,
						createdAt: new Date().toISOString(),
						conversationId: id,
						requests: [],
						read: 0,
						kind: "rlm",
					},
				},
				requests: {},
			}));

			const migrated = await runHost({ host: "main", cwd: hostDir("main"), models });

			try {
				const children = await request({ type: "list", caller }, { start: false });
				expect(children?.map((info) => info.handle)).toEqual(["v3kid"]);
				expect(children?.[0]).not.toHaveProperty("kind");

				await request(
					{
						type: "send",
						requestId: "v3-send",
						caller,
						handle: "v3kid",
						message: "After the migration",
						followUp: false,
						notify: false,
					},
					{ start: false },
				);
				expect(await answerOf("v3kid")).toBe("Answer to [from Pi session (session:v3-session)]\nAfter the migration");
			} finally {
				await migrated?.close();
			}

			const state = await storedChildren();
			expect(state?.children.v3kid).toMatchObject({ caller, conversationId });
			expect(state?.children.v3kid).not.toHaveProperty("kind");
		} finally {
			process.env.XDG_STATE_HOME = join(root, "state");
		}
	});

	it("gives each child of a store from version 4 no label", async () => {
		process.env.XDG_STATE_HOME = join(root, "state-v4");
		const caller = "v4-session";

		try {
			const conversationId = await olderChildrenStore(4, caller, (id) => ({
				children: {
					v4kid: { caller, createdAt: new Date().toISOString(), conversationId: id, requests: [], read: 0 },
				},
				requests: {},
			}));

			const migrated = await runHost({ host: "main", cwd: hostDir("main"), models });

			try {
				const children = await request({ type: "list", caller }, { start: false });
				expect(children?.map((info) => [info.handle, info.labels])).toEqual([["v4kid", undefined]]);
			} finally {
				await migrated?.close();
			}

			expect((await storedChildren())?.children.v4kid).toMatchObject({
				caller,
				conversationId,
				labels: [],
			});
		} finally {
			process.env.XDG_STATE_HOME = join(root, "state");
		}
	});

	it("does not take a store from a newer pi-subagent for an old one", async () => {
		const stateDir = await childrenStore("new-state", 8);
		const refusal = runHost({ host: "new-state", cwd: stateDir, models });
		await expect(refusal).rejects.toThrow("(subagent.children) has newer version 8 than 7");
		await expect(refusal).rejects.not.toThrow("older pi-subagent");
	});

	it("runs the host agent, which keeps its history after a restart", async () => {
		const { client, child, lines } = await openWatch({ kind: "agent" });

		try {
			expect(child).toMatchObject({
				handle: AGENT_HANDLE,
				name: "main agent",
				state: "idle",
				provider: "faux",
				model: "faux-1",
				thinking: "medium",
				cwd: join(root, "home"),
			});
			expect(await inputAgent(client, "Agent hello")).toBe("Prompted");
			await untilIdleAfterBusy(lines);
		} finally {
			client.close();
		}

		expect((await cli(["status", AGENT_HANDLE])).stderr).toBe(`Unknown subagent: ${AGENT_HANDLE}\n`);
		await host?.close();
		host = await startHost();
		const watched = await request({ type: "watch", handle: AGENT_HANDLE }, { start: false });
		expect(textsOf(watched?.view)).toEqual(["Agent hello", "Answer to Agent hello"]);
	});

	it("gives the agent of a host its directory, instructions and tools", async () => {
		const dir = realpathSync(await mkdtemp(join(root, "web-")));
		await writeFile(join(dir, "AGENTS.md"), "Web rules.");
		expect((await cli(["create", "web", "--cwd", dir])).code).toBe(0);
		const web = await startHost("web");
		process.env.HARNESS_HOST = "web";

		try {
			const client = await connect({ start: false });

			if (client === undefined) throw new Error("no host");

			try {
				await inputAgent(client, "Agent context");
				await until(() => requests.has("Agent context"));
			} finally {
				client.close();
			}
		} finally {
			delete process.env.HARNESS_HOST;
			await web?.close();
		}

		const seen = requests.get("Agent context");
		expect(seen?.system).toContain("Web rules.");
		expect(seen?.system).toContain(`<cwd>\n${dir}\n</cwd>`);
		expect(seen?.tools).toEqual(expect.arrayContaining(["read", "bash", "subagent"]));
	});

	it("sets up the agent with Pi's default model, or fails without a model", async () => {
		const settings = join(root, "agent", "settings.json");
		await writeFile(
			settings,
			JSON.stringify({
				retry: { enabled: false },
				defaultProvider: "faux",
				defaultModel: "faux-2",
				defaultThinkingLevel: "low",
			}),
		);
		process.env.XDG_STATE_HOME = join(root, "state-defaults");

		try {
			const defaults = await startHost();

			try {
				const watched = await request({ type: "watch", handle: AGENT_HANDLE }, { start: false });
				expect(watched?.child).toMatchObject({ provider: "faux", model: "faux-2", thinking: "low" });
			} finally {
				await defaults?.close();
			}

			process.env.XDG_STATE_HOME = join(root, "state-empty");

			const empty = await runHost({
				host: "main",
				cwd: hostDir("main"),
				models: createModels(),
			});

			try {
				await expect(request({ type: "watch", handle: AGENT_HANDLE }, { start: false })).rejects.toThrow(
					"No model for the main agent",
				);
			} finally {
				await empty?.close();
			}
		} finally {
			process.env.XDG_STATE_HOME = join(root, "state");
			await writeFile(settings, JSON.stringify({ retry: { enabled: false } }));
		}
	});

	it("refuses a hello of another protocol version, as the client does", async () => {
		const { pid } = process;
		expect(await rawError(JSON.stringify({ type: "hello", version: 1 }))).toBe(
			`This client uses harness protocol 1 and the host (pid ${pid}) uses ${PROTOCOL_VERSION}. Reload Pi with /reload, or use the harness CLI of the host's install`,
		);
		expect(await rawError(JSON.stringify({ type: "hello", version: PROTOCOL_VERSION + 1 }))).toBe(
			`The harness host (pid ${pid}) uses protocol ${PROTOCOL_VERSION}, not ${PROTOCOL_VERSION + 1}. The host is older: stop it with kill ${pid} and run the command again`,
		);
	});

	it("answers a hello of another protocol version with external: true, and serves the connection", async () => {
		const { pid } = process;

		for (const version of [PROTOCOL_VERSION + 1, 1]) {
			const [hello, list] = await rawReplies([
				JSON.stringify({ type: "hello", version, external: true }),
				JSON.stringify({ type: "list", caller: "cli" }),
			]);

			expect(hello).toEqual({ ok: true, value: { version: PROTOCOL_VERSION, pid, entries: {} } });
			expect(list).toMatchObject({ ok: true });
		}
	});

	it("refuses a hello of another protocol version with external: false", async () => {
		const { pid } = process;
		expect(await rawError(JSON.stringify({ type: "hello", version: 1, external: false }))).toBe(
			`This client uses harness protocol 1 and the host (pid ${pid}) uses ${PROTOCOL_VERSION}. Reload Pi with /reload, or use the harness CLI of the host's install`,
		);
	});

	it("warns about an entry whose module does not exist, and skips it", async () => {
		const entries = join(root, "config", "harness", "entries.json");
		const module = join(root, "gone", "entry.ts");
		await mkdir(join(root, "config", "harness"), { recursive: true });
		await writeFile(entries, JSON.stringify({ degraded: DEGRADED_MODULE, gone: module }));
		process.env.XDG_STATE_HOME = join(root, "state-gone");
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		try {
			const gone = await startHost();
			const degraded = await degradedStates();
			await gone.close();
			const line = `The entry gone has no module at ${module}; the host skips it`;
			expect(stderr.mock.calls.map(([text]) => String(text))).toContain(`warning: ${line}\n`);
			expect(degraded).toEqual([{ kind: "entry-skipped", line, since: expect.any(Number) }]);

			// A host that starts with no such entry has no such state.
			await writeFile(entries, JSON.stringify({ degraded: DEGRADED_MODULE }));
			const again = await startHost();
			const clean = await degradedStates();
			await again.close();
			expect(clean).toEqual([]);
		} finally {
			stderr.mockRestore();
			process.env.XDG_STATE_HOME = join(root, "state");
			await writeFile(entries, JSON.stringify({ degraded: DEGRADED_MODULE }));
		}
	});

	it("refuses to start with an entry that returns an invalid result", async () => {
		const entries = join(root, "config", "harness", "entries.json");
		const module = join(root, "bad-entry.mjs");
		await mkdir(join(root, "config", "harness"), { recursive: true });
		await writeFile(module, 'export default () => ({ extensions: "x", close: async () => {} });\n');
		await writeFile(entries, JSON.stringify({ bad: module }));
		process.env.XDG_STATE_HOME = join(root, "state-bad");

		try {
			await expect(startHost()).rejects.toThrow(
				`The entry ${module} returned an invalid result: /extensions must be array`,
			);
		} finally {
			process.env.XDG_STATE_HOME = join(root, "state");
			await writeFile(entries, JSON.stringify({ degraded: DEGRADED_MODULE }));
		}
	});

	it("sets up the agent with the default model of a trusted project's settings only", async () => {
		const defaults = { defaultProvider: "faux", defaultModel: "faux-2", defaultThinkingLevel: "low" };
		const agents: Record<string, ChildInfo | undefined> = {};

		for (const name of ["trusted", "untrusted"]) {
			const dir = realpathSync(await mkdtemp(join(root, `${name}-`)));
			await mkdir(join(dir, ".pi"));
			await writeFile(join(dir, ".pi", "settings.json"), JSON.stringify(defaults));
			expect((await cli(["create", name, "--cwd", dir])).code).toBe(0);

			if (name === "trusted") new ProjectTrustStore(join(root, "agent")).set(dir, true);
			const newHost = await startHost(name);

			try {
				agents[name] = (await request({ type: "watch", handle: AGENT_HANDLE }, { start: false, host: name }))?.child;
			} finally {
				await newHost?.close();
			}
		}

		expect(agents.trusted).toMatchObject({ provider: "faux", model: "faux-2", thinking: "low" });
		expect(agents.untrusted).toMatchObject({ provider: "faux", model: "faux-1", thinking: "medium" });
	});

	it("warns about a package whose package.json is not an object or has an invalid piDurable field, and skips it", async () => {
		const settings = join(root, "agent", "settings.json");
		const [notObject, invalidField] = [join(root, "package-array"), join(root, "package-field")];
		await mkdir(notObject);
		await mkdir(invalidField);
		await writeFile(join(notObject, "package.json"), "[]");
		await writeFile(join(invalidField, "package.json"), JSON.stringify({ piDurable: { extensions: "entry.ts" } }));
		await writeFile(settings, JSON.stringify({ retry: { enabled: false }, packages: [notObject, invalidField] }));
		process.env.XDG_STATE_HOME = join(root, "state-packages");
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		try {
			const packages = await startHost();
			const degraded = await degradedStates();
			await packages.close();

			const lines = [
				`${join(notObject, "package.json")} is not a valid package.json`,
				`${join(invalidField, "package.json")} has an invalid piDurable field`,
			];

			expect(stderr.mock.calls.map(([text]) => String(text))).toEqual(
				expect.arrayContaining(lines.map((line) => `warning: ${line}\n`)),
			);
			expect(
				degraded.map(({ kind, line }) => ({ kind, line })).toSorted((a, b) => a.line.localeCompare(b.line)),
			).toEqual(
				lines.map((line) => ({ kind: "package-skipped", line })).toSorted((a, b) => a.line.localeCompare(b.line)),
			);

			// A host that starts with no bad package has no such state.
			await writeFile(settings, JSON.stringify({ retry: { enabled: false } }));
			const again = await startHost();
			const clean = await degradedStates();
			await again.close();
			expect(clean).toEqual([]);
		} finally {
			stderr.mockRestore();
			process.env.XDG_STATE_HOME = join(root, "state");
			await writeFile(settings, JSON.stringify({ retry: { enabled: false } }));
		}
	});

	it("gives a watch the failed load of the resources of a child's directory, with its warning, until a load works", async () => {
		const dir = realpathSync(await mkdtemp(join(root, "resources-")));
		await mkdir(join(dir, ".pi"));
		await writeFile(join(dir, ".pi", "settings.json"), "{}");
		const trust = join(root, "agent", "trust.json");
		const saved = existsSync(trust) ? readFileSync(trust, "utf8") : undefined;
		const stderr = vi.spyOn(process.stderr, "write");
		const failed = async () => (await degradedStates()).filter((state) => state.kind === "resources-failed");

		try {
			// A trust file that is not JSON makes the trust of the directory, and so its load, fail.
			await writeFile(trust, "{");

			const spawned = await request(
				{
					type: "spawn",
					requestId: "resources-1",
					caller: "resources-session",
					notify: false,
					provider: "faux",
					model: "faux-1",
					callerThinking: "medium",
					cwd: dir,
					prompt: "Resources",
				},
				{ start: false },
			);

			if (spawned === undefined) throw new Error("no host");
			await answerOf(spawned.handle);
			await vi.waitFor(async () => expect(await failed()).toHaveLength(1), WAIT);
			const [state] = await failed();
			expect(state?.line).toMatch(new RegExp(`^${dir}: .+; no project instructions or skills$`));
			expect(stderr.mock.calls.map(([text]) => String(text))).toContain(`warning: ${state?.line}\n`);

			// The next input loads them again, with the trust file back.
			await (saved === undefined ? rm(trust) : writeFile(trust, saved));

			const line = {
				type: "send",
				requestId: "resources-2",
				caller: "resources-session",
				handle: spawned.handle,
				message: "Resources again",
				followUp: false,
				notify: false,
			} as const;

			await request(line, { start: false });
			await vi.waitFor(async () => expect(await failed()).toEqual([]), WAIT);
		} finally {
			stderr.mockRestore();
			await (saved === undefined ? rm(trust, { force: true }) : writeFile(trust, saved));
		}
	});

	it("makes the agent the parent of the children it spawns", async () => {
		const caller = String(ROOT_CONVERSATION_ID);
		await agentTurn("Agent spawn");

		const listed = await cli(["list"], { PI_SESSION_ID: caller });
		const handle = /^nested \(([a-z0-9]+)\) {2}idle/m.exec(listed.stdout)?.[1];
		expect(handle).toBeDefined();
		await host?.close();

		const store = await Harness.open(
			await openNodeSqliteStorage(join(statePaths("main").dir, "durable.sqlite")),
			{ models, registry: durable.createRegistry() },
			BACKGROUND_CONTEXT,
		);

		try {
			const state = await store.snapshot(ChildRecords, BACKGROUND_CONTEXT);
			const id = String(state?.children[handle ?? ""]?.conversationId);
			expect(await createChildren(durable).lineage(store, id, BACKGROUND_CONTEXT)).toMatchObject({
				root: caller,
				parent: caller,
				depth: 1,
			});
		} finally {
			await store.close(BACKGROUND_CONTEXT);
			host = await startHost();
		}
	});

	it("gives a note to the host agent", async () => {
		const { client, lines } = await openWatch({ kind: "agent" });

		try {
			const note = { type: "note", requestId: "agent", handle: AGENT_HANDLE, text: "Agent note" } as const;
			expect((await client.request(note)).child.handle).toBe(AGENT_HANDLE);
			expect(await inputAgent(client, "Agent after note")).toBe("Prompted");
			await untilIdleAfterBusy(lines);
		} finally {
			client.close();
		}

		expect(contexts.get("Agent after note")?.slice(-2)).toEqual(["Agent note", "Agent after note"]);
	});

	it("aborts the agent's turn, but not the children it spawned", async () => {
		gates.set("Task:\nAgent gated", Promise.withResolvers());
		const waiting = Promise.withResolvers<string>();
		toolWaits.set("Agent waits", waiting);
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");

		try {
			await inputAgent(client, "Agent waits");
			const handle = await waiting.promise;
			expect((await client.request({ type: "abort", handle: AGENT_HANDLE })).state).toBe("idle");
			expect((await cli(["status", handle])).stdout).toBe(`nested (${handle}): busy (faux/faux-1, medium)\n`);
			gates.get("Task:\nAgent gated")?.resolve();
			expect((await cli(["wait", handle])).stdout).toBe(`${handle} finished\n\nAnswer to Task:\nAgent gated\n`);
		} finally {
			client.close();
		}
	});

	it("prints the usage for a word that is not a host, and refuses --host with a host", async () => {
		const unknown = await cli(["lsit"]);
		expect(unknown.code).toBe(1);
		expect(unknown.stdout).toBe("");
		expect(unknown.stderr).toMatch(/^Usage:/);
		expect(await cli(["--host", "main", "main"])).toEqual({
			code: 1,
			stdout: "",
			stderr: "harness main takes no --host\n",
		});
	});

	it("starts one host for two clients", async () => {
		const state = join(root, "state2");
		process.env.XDG_STATE_HOME = state;
		let pid: number | undefined;

		try {
			const clients = await Promise.all([connect({ start: true }), connect({ start: true })]);

			for (const client of clients) client?.close();
			pid = clients[0]?.pid;
			expect(pid).toBeGreaterThan(0);
			expect(clients[1]?.pid).toBe(pid);
			expect(pid).not.toBe(process.pid);
			// The other started host finds the lock held and exits.
			const log = join(state, "harness", "main", "host.log");
			await until(() => readFileSync(log, "utf8").includes("Another harness host runs"));
		} finally {
			process.env.XDG_STATE_HOME = join(root, "state");

			if (pid !== undefined) process.kill(pid, "SIGTERM");
		}

		await until(() => !existsSync(join(state, "harness", "main", "host.sock")));
	});

	it("starts the host again when the started host found the lock held, as when the last host closes", async () => {
		const state = join(root, "state-restart");
		const dir = join(state, "harness", "main");
		await mkdir(dir, { recursive: true });
		const lock = new DatabaseSync(join(dir, "lock.sqlite"));
		lock.exec("BEGIN EXCLUSIVE");
		process.env.XDG_STATE_HOME = state;
		let pid: number | undefined;

		try {
			const connecting = startHostProcess();
			const log = join(dir, "host.log");
			await until(() => existsSync(log) && readFileSync(log, "utf8").includes("Another harness host runs"));
			lock.close();
			const client = await connecting;
			client.close();
			pid = client.pid;
			expect(pid).toBeGreaterThan(0);
			// The host that listens is a later process than each one that found the lock held.
			const lines = readFileSync(log, "utf8").matchAll(/^Another harness host runs \(pid (\d+) exits\)$/gm);
			const exited = Array.from(lines, (line) => Number(line[1]));
			expect(exited.length).toBeGreaterThan(0);
			expect(exited).not.toContain(pid);
		} finally {
			process.env.XDG_STATE_HOME = join(root, "state");

			if (lock.isOpen) lock.close();

			if (pid !== undefined) process.kill(pid, "SIGTERM");
		}

		await until(() => !existsSync(join(dir, "host.sock")));
	});

	it("fails at once when the started host fails", async () => {
		const stateDir = await childrenStore("state-failed", 1);
		const dir = join(root, "state-failed-xdg", "harness", "main");
		await mkdir(dir, { recursive: true });
		await rename(join(stateDir, "durable.sqlite"), join(dir, "durable.sqlite"));
		process.env.XDG_STATE_HOME = join(root, "state-failed-xdg");
		const started = Date.now();

		try {
			await expect(connect({ start: true })).rejects.toThrow(
				`The harness host exited with code 1; see ${join(dir, "host.log")}`,
			);
			expect(Date.now() - started).toBeLessThan(8000);
		} finally {
			process.env.XDG_STATE_HOME = join(root, "state");
		}
	});

	it("says that the host is still starting while it waits for the lock of its store", { timeout: 40_000 }, async () => {
		const state = join(root, "state-slow");
		const dir = join(state, "harness", "main");
		await mkdir(dir, { recursive: true });
		const store = new DatabaseSync(join(dir, "durable.sqlite"));
		store.exec("BEGIN EXCLUSIVE");
		process.env.XDG_STATE_HOME = state;

		try {
			await expect(connect({ start: true })).rejects.toThrow(
				/^The harness host \(pid \d+\) is still starting: it can wait up to 60 s for the lock of durable\.sqlite\. Run the command again soon; see /,
			);
			store.close();

			const client = await vi.waitFor(
				async () => {
					const found = await connect({ start: false });

					if (found === undefined) throw new Error("no host yet");

					return found;
				},
				{ timeout: 10_000, interval: 100 },
			);

			client.close();
			process.kill(client.pid, "SIGTERM");
		} finally {
			process.env.XDG_STATE_HOME = join(root, "state");

			if (store.isOpen) store.close();
		}

		await until(() => !existsSync(join(dir, "host.sock")));
	});

	it("stops waiting for the host to start when the request aborts", async () => {
		const state = join(root, "state3");
		await mkdir(join(state, "harness", "main"), { recursive: true });
		// With the lock held, the started host exits at once, and nothing ever listens.
		const lock = new DatabaseSync(join(state, "harness", "main", "lock.sqlite"));
		lock.exec("BEGIN EXCLUSIVE");
		process.env.XDG_STATE_HOME = state;

		try {
			const signal = AbortSignal.timeout(200);
			await expect(request({ type: "list", caller: "cli" }, { start: true, signal })).rejects.toMatchObject({
				name: "TimeoutError",
			});
			// The lock stays held until the started host has found it held and exited.
			const log = join(state, "harness", "main", "host.log");
			await until(() => existsSync(log) && readFileSync(log, "utf8").includes("Another harness host runs"));
		} finally {
			process.env.XDG_STATE_HOME = join(root, "state");
			lock.close();
		}
	});
});

/** Restarts the suite host and gives its store, for a test that reads it or makes it fail. */
async function restartWithStore(): Promise<Harness> {
	await host?.close();
	const open = Harness.open.bind(Harness);
	let store: Harness | undefined;

	const opened = vi.spyOn(Harness, "open").mockImplementationOnce(async (...args) => {
		store = await open(...args);

		return store;
	});

	try {
		host = await startHost();
	} finally {
		opened.mockRestore();
	}

	if (store === undefined) throw new Error("no store");

	return store;
}

/** The text of each user and assistant message of `view`. */
function textsOf(view: Awaited<ReturnType<Client["watch"]>>["view"] | undefined): string[] {
	return (view?.entries ?? []).flatMap((entry) => {
		const message = entry.model?.[0];

		return message !== undefined && (message.role === "user" || message.role === "assistant") ? [textOf(message)] : [];
	});
}

/**
 * The state directory of the host `name`, whose store has a `subagent.children` document at `version`, as another
 * pi-subagent writes it.
 */
async function childrenStore(name: string, version: number): Promise<string> {
	const stateDir = statePaths(name).dir;
	await mkdir(stateDir, { recursive: true });

	const Children = durable.defineDoc<{ children: Record<string, string>; requests: Record<string, string> }>({
		kind: "subagent.children",
		version,
		checkpointWhen: () => false,
		scope: "session",
		initial: () => ({ children: {}, requests: {} }),
	});

	const store = await Harness.open(
		await openNodeSqliteStorage(join(stateDir, "durable.sqlite")),
		{ models, registry: durable.createRegistry() },
		BACKGROUND_CONTEXT,
	);

	await store.commit(async (tx) => {
		(await tx.doc(Children)).requests.other = "abcdef";
	}, BACKGROUND_CONTEXT);
	await store.close(BACKGROUND_CONTEXT);

	return stateDir;
}

type OlderChildren = { children: Record<string, durable.JsonObject>; requests: Record<string, string> };

/**
 * Writes the `subagent.children` document at `version` into the store of the host "main", as an older pi-subagent
 * writes it. The document is what `state` gives for the conversation of one library child of `caller`, whose id it
 * returns.
 */
async function olderChildrenStore(
	version: number,
	caller: string,
	state: (conversationId: ConversationId) => OlderChildren,
): Promise<ConversationId> {
	const stateDir = statePaths("main").dir;
	await mkdir(stateDir, { recursive: true });

	const registry = durable.createRegistry();
	registry.install(library.extension);
	registry.install(library.answerExtension);

	const store = await Harness.open(
		await openNodeSqliteStorage(join(stateDir, "durable.sqlite")),
		{ models, registry },
		BACKGROUND_CONTEXT,
	);

	const owner = { kind: "detached", root: await store.root(BACKGROUND_CONTEXT) } as const;
	const place = { store, models, registry: registry.snapshot(), uninherited: [] };
	const spec = { root: caller, provider: "faux", model: "faux-1", cwd: root };
	const child = await library.open(place, owner, `v${version}:child`, spec, BACKGROUND_CONTEXT);

	const Children = durable.defineDoc<OlderChildren>({
		kind: "subagent.children",
		version,
		scope: "session",
		checkpointWhen: () => false,
		initial: () => ({ children: {}, requests: {} }),
	});

	await store.commit(async (tx) => {
		Object.assign(await tx.doc(Children), state(child.id));
	}, BACKGROUND_CONTEXT);
	await store.close(BACKGROUND_CONTEXT);

	return child.id;
}

/** The `ChildRecords` document in the store of the host "main", read with no extension installed. */
async function storedChildren(): Promise<Readonly<ChildrenState> | null | undefined> {
	const store = await Harness.open(
		await openNodeSqliteStorage(join(statePaths("main").dir, "durable.sqlite")),
		{ models, registry: durable.createRegistry() },
		BACKGROUND_CONTEXT,
	);

	try {
		return await store.snapshot(ChildRecords, BACKGROUND_CONTEXT);
	} finally {
		await store.close(BACKGROUND_CONTEXT);
	}
}

/** Spawns a child of `host` (the suite host when undefined) that prints its MEMORY_DIR, while the host has its own. */
async function memoryOfChild(host?: string): Promise<string> {
	const newHost = host === undefined ? undefined : await startHost(host);
	const env = host === undefined ? {} : { HARNESS_HOST: host };
	process.env.MEMORY_DIR = "/leaked";

	try {
		const { stdout } = await cli(["wait", handleOf(await cli(["spawn", "--prompt", "Memory"], env))], env);

		return stdout.match(/Tool said: (.*)\n/)?.[1] ?? stdout;
	} finally {
		delete process.env.MEMORY_DIR;
		await newHost?.close();
	}
}
