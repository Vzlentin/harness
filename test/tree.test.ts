import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { request } from "../src/client/client.ts";
import { type Host, runHost } from "../src/host/run.ts";
import { entriesPath, readEntries, setEntry } from "../src/protocol/entries.ts";
import { MAIN_HOST } from "../src/protocol/hosts.ts";
import type { Replies, Request } from "../src/protocol/requests.ts";
import { AGENT_HANDLE, type ListRef } from "../src/protocol/target.ts";
import type { Todo } from "../src/protocol/todo.ts";
import { type TreeNode, TreeReply } from "../src/protocol/tree.ts";
import {
	answerOf,
	called,
	cli,
	gates,
	listenAnswers,
	models,
	root,
	setUp,
	spawnAs,
	startHost,
	tearDown,
	until,
} from "./helpers.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "tasks");

/** The conversation of the host agent: the root conversation, the first one of a new store. */
const AGENT_CALLER = "1";

/** The delay of a session end in the tests of the session nodes. */
const SESSION_END_MS = 500;

/** Runs the new host `name` in this process. */
async function newHost(name: string): Promise<Host> {
	const dir = await mkdtemp(join(root, `${name}-`));
	expect((await cli(["create", name, "--cwd", dir])).code).toBe(0);
	const host = await runHost({ host: name, cwd: dir, models });

	if (host === undefined) throw new Error("no host");

	return host;
}

/** Runs the new host `name` with the entry `module` too, which the hosts started later do not load. */
async function newHostWith(name: string, module: string): Promise<Host> {
	const entries = readEntries();
	setEntry(name, module);

	try {
		return await newHost(name);
	} finally {
		await writeFile(entriesPath(), JSON.stringify(entries));
	}
}

/** Sends `line` to the host `host` through the socket. */
async function send<T extends Request["type"]>(line: Extract<Request, { type: T }>, host: string): Promise<Replies[T]> {
	const reply = await request(line, { start: false, host });

	if (reply === undefined) throw new Error("no host");

	return reply;
}

/** Adds the todo `text` to the list `list` of the host `host`. */
async function add(list: ListRef, text: string, host: string): Promise<void> {
	await send({ type: "todo", caller: "cli", action: "add", ...list, text }, host);
}

/** The nodes of the tree of `host`, checked against the reply schema. */
async function tree(host: string): Promise<TreeNode[]> {
	const reply = await send({ type: "tree" }, host);
	expect(Value.Check(TreeReply, reply)).toBe(true);

	return reply.nodes;
}

/** Starts the task `key` of `kind` with `input` in the host `host`, and waits until it ends. */
async function runTask(
	host: string,
	kind: string,
	key: string,
	input: Extract<Request, { type: "start" }>["input"],
): Promise<Replies["start"]> {
	const started = await send({ type: "start", kind, key, input }, host);
	await send({ type: "wait-task", key }, host);

	return started;
}

function open(id: number, text: string): Todo {
	return { id, text, state: "open" };
}

/**
 * Starts the `fixture.ask` task `top` in `host`: it asks `above`, then starts a child task that asks `below`. Waits
 * until both asks are called, and gives the started task and the child conversations of the two asks.
 */
async function startHeldBelow(
	host: string,
	above: string,
	below: string,
): Promise<{ top: Replies["start"]; aboveChild: string; belowChild: string }> {
	const idFile = join(root, `${host}.ids.json`);
	const belowFile = join(root, `${host}.below.json`);
	const input = { cwd: root, prompt: above, idFile, below: { prompt: below, idFile: belowFile } };
	const top = await send({ type: "start", kind: "fixture.ask", key: "top", input }, host);
	await until(() => called(below) === 1 && called(above) === 1);
	const aboveIds: { child: string } = JSON.parse(await readFile(idFile, "utf8"));
	const belowIds: { child: string } = JSON.parse(await readFile(belowFile, "utf8"));

	return { top, aboveChild: aboveIds.child, belowChild: belowIds.child };
}

beforeAll(async () => {
	await setUp();
	setEntry("fixture", join(FIXTURE, "ask.ts"));
	setEntry("nest-fixture", join(FIXTURE, "nest.ts"));
});

afterAll(async () => {
	await tearDown();
});

describe("tree", { timeout: 60_000 }, () => {
	it("gives the host agent, a child, a live started task and the conversation that it owns, with their todos", async () => {
		const name = "four";
		const host = await newHost(name);
		const prompt = "Tree task";
		const gate = Promise.withResolvers<void>();
		gates.set(prompt, gate);

		try {
			const child = await spawnAs(AGENT_CALLER, "Tree child", { notify: false, host: name });
			expect(await answerOf(child.handle, name)).toBe("Answer to Tree child");
			const idFile = join(root, "four.ids.json");

			const run = await send(
				{ type: "start", kind: "fixture.ask", key: "run", input: { cwd: root, prompt, idFile } },
				name,
			);

			await until(() => called(prompt) === 1);
			const ids: { child: string; root: string } = JSON.parse(await readFile(idFile, "utf8"));
			expect(ids.root).toBe(AGENT_CALLER);

			await add({ handle: AGENT_HANDLE }, "Agent todo", name);
			await add({ handle: AGENT_HANDLE }, "Agent todo done", name);
			await send({ type: "todo", caller: "cli", action: "set", handle: AGENT_HANDLE, id: 2, state: "done" }, name);
			await add({ handle: child.handle }, "Child todo", name);
			await add({ key: "run" }, "Run todo", name);
			await add({ conversation: ids.child }, "Conversation todo", name);

			const agent: TreeNode = {
				id: AGENT_HANDLE,
				kind: "agent",
				name: "four agent",
				state: "idle",
				todos: [open(1, "Agent todo"), { id: 2, text: "Agent todo done", state: "done" }],
			};

			const spawned: TreeNode = {
				id: child.handle,
				parent: AGENT_HANDLE,
				kind: "agent",
				name: child.handle,
				state: "idle",
				todos: [open(1, "Child todo")],
			};

			const nodes = await tree(name);

			expect(nodes).toEqual([
				agent,
				spawned,
				{ id: "task:run", kind: "run", name: "fixture.ask run", state: "running", todos: [open(1, "Run todo")] },
				{
					id: `conversation:${ids.child}`,
					parent: "task:run",
					kind: "agent",
					name: `fixture:${run.id}`,
					state: "busy",
					todos: [open(1, "Conversation todo")],
				},
			]);

			expect(await cli(["--host", name, "tree"])).toEqual({
				code: 0,
				stdout: [
					"○ four agent  idle  1 open",
					`  ○ ${child.handle}  idle  1 open`,
					"◉ fixture.ask run  running  1 open",
					`  ◉ fixture:${run.id}  busy  1 open`,
					"",
				].join("\n"),
				stderr: "",
			});
			expect(await cli(["--host", name, "tree", "--json"])).toEqual({
				code: 0,
				stdout: `${JSON.stringify({ nodes })}\n`,
				stderr: "",
			});
			expect(await cli(["--host", name, "tree", "--all"])).toMatchObject({
				code: 1,
				stderr: expect.stringContaining("  harness tree [--json]\n"),
			});

			gate.resolve();
			await send({ type: "wait-task", key: "run" }, name);
			expect(await tree(name)).toEqual([
				agent,
				spawned,
				{ id: "task:run", kind: "run", name: "fixture.ask run", state: "completed", todos: [open(1, "Run todo")] },
			]);
		} finally {
			gate.resolve();
			gates.delete(prompt);
			await host.close();
		}
	});

	it("puts the child tasks of a live started task under it, with the conversations that they own", async () => {
		const name = "nested";
		const host = await newHost(name);
		const prompt = "Below gate";
		const gate = Promise.withResolvers<void>();
		gates.set(prompt, gate);

		try {
			const { top, aboveChild, belowChild } = await startHeldBelow(name, "Above", prompt);

			await vi.waitFor(
				async () => {
					const nodes = await tree(name);
					expect(nodes.find((node) => node.id === `conversation:${aboveChild}`)).toMatchObject({ state: "idle" });
				},
				{ timeout: 10_000 },
			);

			const [agent, run, task, belowConversation, aboveConversation, ...rest] = await tree(name);
			expect(agent?.id).toBe(AGENT_HANDLE);
			expect(rest).toEqual([]);
			expect(run).toEqual({ id: "task:top", kind: "run", name: "fixture.ask top", state: "running", todos: [] });
			const childId = Number(task?.id.replace(/^task:/, ""));
			expect(childId).toBeGreaterThan(top.id);
			expect(task).toEqual({
				id: `task:${childId}`,
				parent: "task:top",
				kind: "run",
				name: `fixture.ask ${childId}`,
				state: "running",
				todos: [],
			});
			expect(belowConversation).toEqual({
				id: `conversation:${belowChild}`,
				parent: `task:${childId}`,
				kind: "agent",
				name: `fixture:${childId}`,
				state: "busy",
				todos: [],
			});
			expect(aboveConversation).toEqual({
				id: `conversation:${aboveChild}`,
				parent: "task:top",
				kind: "agent",
				name: `fixture:${top.id}`,
				state: "idle",
				todos: [],
			});
		} finally {
			gate.resolve();
			gates.delete(prompt);
			await host.close();
		}
	});

	it("gives only the run node of a started task that ended", async () => {
		const name = "ended";
		const host = await newHost(name);

		try {
			await runTask(name, "fixture.nest", "deep", { depth: 2, todo: "Nest" });
			const [agent, ...rest] = await tree(name);
			expect(agent?.id).toBe(AGENT_HANDLE);
			expect(rest).toEqual([
				{ id: "task:deep", kind: "run", name: "fixture.nest deep", state: "completed", todos: [open(1, "Nest")] },
			]);
		} finally {
			await host.close();
		}
	});

	it("leaves out the nodes that ended before the 50 newest started tasks, with the nodes under them", async () => {
		const name = "window";
		const host = await newHost(name);
		const prompt = "Window gate";
		const gate = Promise.withResolvers<void>();
		gates.set(prompt, gate);

		try {
			const idFile = join(root, "window.ids.json");
			await send({ type: "start", kind: "fixture.ask", key: "live", input: { cwd: root, prompt, idFile } }, name);
			await until(() => called(prompt) === 1);
			const ids: { child: string } = JSON.parse(await readFile(idFile, "utf8"));
			await runTask(name, "fixture.nest", "old", { depth: 0 });
			const recent = Array.from({ length: 50 }, (_, index) => `task:new-${index}`);

			for (const id of recent) await runTask(name, "fixture.nest", id.replace(/^task:/, ""), { depth: 0 });

			const live = await tree(name);
			expect(live.map((node) => node.id)).toEqual([AGENT_HANDLE, "task:live", `conversation:${ids.child}`, ...recent]);
			expect(live[1]).toMatchObject({ state: "running" });
			expect(live[2]).toMatchObject({ state: "busy" });

			gate.resolve();
			await send({ type: "wait-task", key: "live" }, name);
			expect((await tree(name)).map((node) => node.id)).toEqual([AGENT_HANDLE, ...recent]);
		} finally {
			gate.resolve();
			gates.delete(prompt);
			await host.close();
		}
	});

	it("gives the labels of a child in its node, and keeps them when a stop ends it", async () => {
		const name = "labels-node";
		const host = await newHostWith(name, join(dirname(FIXTURE), "fix-labels.ts"));

		try {
			const child = await spawnAs(AGENT_CALLER, "Labeled child", { notify: false, host: name, labels: ["fix:7"] });
			await answerOf(child.handle, name);

			const node = {
				id: child.handle,
				parent: AGENT_HANDLE,
				kind: "agent",
				name: child.handle,
				state: "idle",
				todos: [],
				labels: ["fix:7"],
			};

			expect((await tree(name)).find((found) => found.id === child.handle)).toEqual(node);
			await send({ type: "stop", caller: AGENT_CALLER, handle: child.handle }, name);
			expect((await tree(name)).find((found) => found.id === child.handle)).toEqual({ ...node, state: "ended" });
		} finally {
			await host.close();
		}
	});

	it("leaves out the nodes under a run when the run ends", async () => {
		const name = "removed";
		const host = await newHost(name);
		const prompt = "Removed gate";
		const gate = Promise.withResolvers<void>();
		gates.set(prompt, gate);

		try {
			const { aboveChild, belowChild } = await startHeldBelow(name, "Removed above", prompt);
			const nodes = await tree(name);
			const task = nodes.find((node) => node.parent === "task:top" && node.kind === "run");
			expect(task).toBeDefined();
			const under = [task?.id, `conversation:${belowChild}`, `conversation:${aboveChild}`];
			expect(nodes.map((node) => node.id)).toEqual(expect.arrayContaining(under));

			gate.resolve();
			await send({ type: "wait-task", key: "top" }, name);
			const after = await tree(name);
			expect(after.map((node) => node.id)).toEqual([AGENT_HANDLE, "task:top"]);
			expect(after[1]).toMatchObject({ state: "completed" });
		} finally {
			gate.resolve();
			gates.delete(prompt);
			await host.close();
		}
	});
});

describe("tree of the Pi sessions", { timeout: 60_000 }, () => {
	it("gives a node to each session that says who it is, with its children under it until it ends", async () => {
		const host = await startHost(MAIN_HOST, { sessionEndMs: SESSION_END_MS });
		const named = listenAnswers("named-session", { start: false, session: { cwd: "/work/a", name: "Fix the tree" } });
		const unnamed = listenAnswers("unnamed-session", { start: false, session: { cwd: "/work/b" } });
		const silent = listenAnswers("silent-session", { start: false });

		try {
			await send({ type: "todo", caller: "named-session", action: "add", text: "Session todo" }, MAIN_HOST);
			const child = await spawnAs("named-session", "Session child", { notify: false });
			const other = await spawnAs("silent-session", "Silent child", { notify: false });
			await answerOf(child.handle);
			await answerOf(other.handle);
			await vi.waitFor(async () => expect((await tree(MAIN_HOST)).filter((n) => n.kind === "session")).toHaveLength(2));
			await send({ type: "busy", caller: "unnamed-session", busy: true }, MAIN_HOST);

			const session: TreeNode = {
				id: "session:named-session",
				kind: "session",
				name: "Fix the tree",
				state: "idle",
				cwd: "/work/a",
				todos: [open(1, "Session todo")],
			};

			const nodes = await tree(MAIN_HOST);

			expect(nodes).toEqual([
				session,
				{
					id: child.handle,
					parent: "session:named-session",
					kind: "agent",
					name: child.handle,
					state: "idle",
					todos: [],
				},
				{
					id: "session:unnamed-session",
					kind: "session",
					name: "Pi session",
					state: "busy",
					cwd: "/work/b",
					todos: [],
				},
				expect.objectContaining({ id: AGENT_HANDLE }),
				expect.objectContaining({ id: other.handle, state: "idle" }),
			]);
			expect(nodes.find((node) => node.id === other.handle)?.parent).toBeUndefined();

			expect(await cli(["tree"])).toEqual({
				code: 0,
				stdout: [
					"○ Fix the tree  idle  1 open  Pi session  /work/a",
					`  ○ ${child.handle}  idle  0 open`,
					"◉ Pi session  busy  0 open  Pi session  /work/b",
					`○ ${MAIN_HOST} agent  idle  0 open`,
					`○ ${other.handle}  idle  0 open`,
					"",
				].join("\n"),
				stderr: "",
			});
			expect(await cli(["tree", "--json"])).toEqual({ code: 0, stdout: `${JSON.stringify({ nodes })}\n`, stderr: "" });

			await send({ type: "busy", caller: "unnamed-session", busy: false }, MAIN_HOST);
			expect((await tree(MAIN_HOST)).find((node) => node.id === "session:unnamed-session")?.state).toBe("idle");

			// After its end, the session has no node, and its child is a root.
			named.listener.close();
			await vi.waitFor(
				async () => {
					const after = await tree(MAIN_HOST);
					expect(after.some((node) => node.id === "session:named-session")).toBe(false);
					expect(after.find((node) => node.id === child.handle)).toMatchObject({ state: "ended" });
					expect(after.find((node) => node.id === child.handle)?.parent).toBeUndefined();
				},
				{ timeout: 10_000 },
			);
		} finally {
			named.listener.close();
			unnamed.listener.close();
			silent.listener.close();
			await host.close();
		}
	});
});
