import { realpathSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import * as coding from "@earendil-works/pi-coding-agent";
import type { ConversationView } from "@earendil-works/pi-durable";
import { type ProgramStatus, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { ChatView } from "../pi/chat.ts";
import { ModelSync, type PiModels, type PiSession } from "../pi/model-sync.ts";
import { ProgramStatusReport } from "../pi/program-status.ts";
import { Client } from "../src/client/client.ts";
import {
	fromMirrorEntry,
	harnessArgs,
	isMirrorEntry,
	Mirror,
	type MirrorConfigure,
	type MirrorOptions,
	type MirrorTarget,
	PossiblySentError,
	piArgs,
} from "../src/client/mirror.ts";
import type { Host } from "../src/host/run.ts";
import { addHost } from "../src/protocol/hosts.ts";
import { type ChildInfo, errorMessage } from "../src/protocol/requests.ts";
import { AGENT_HANDLE } from "../src/protocol/target.ts";
import * as viewState from "../src/protocol/view-state.ts";
import { inboxOf } from "../src/protocol/view-state.ts";
import {
	answerOf,
	called,
	cli,
	FakeTerminal,
	gates,
	handleOf,
	models,
	root,
	setUp,
	spawnAs,
	startHost,
	tearDown,
	textOf,
	until,
} from "./helpers.ts";

const AGENT: MirrorTarget = { host: "main", target: { kind: "agent" } };

const HOST_CLOSED = "The harness host closed the connection";

/** The text of each user and assistant message in `view`. */
function textsOf(view: ConversationView | undefined): string[] {
	return (view?.entries ?? []).flatMap((entry) => {
		const message = entry.model?.[0];

		return message !== undefined && (message.role === "user" || message.role === "assistant") ? [textOf(message)] : [];
	});
}

/** The number of messages in the inbox of the conversation of `mirror`. */
function inboxSize(mirror: Mirror): number {
	return mirror.view === undefined ? 0 : inboxOf(mirror.view).items.length;
}

/**
 * A mirror of `target`, connected. It starts no host, so it connects only to the hosts of the tests, which have the
 * faux provider.
 */
async function opened(target: MirrorTarget, options: MirrorOptions = {}): Promise<Mirror> {
	const mirror = new Mirror(target, () => {}, { start: false, ...options });
	await until(() => mirror.status.kind !== "connecting");

	if (mirror.status.kind === "failed") throw new Error(mirror.status.reason);

	return mirror;
}

/**
 * A mirror of `target` that reports its state to a fake terminal, as a mirror session does: once before the first
 * connection, then at each change. `reports` has each report that the terminal got.
 */
function reportedMirror(target: MirrorTarget, options: MirrorOptions = {}) {
	const reports: ProgramStatus[] = [];

	const terminal = {
		setProgramStatus: (status: ProgramStatus) => {
			reports.push(status);
		},
	};

	const report = new ProgramStatusReport(terminal);
	const mirror: Mirror = new Mirror(target, () => report.update(mirror), { start: false, ...options });
	report.update(mirror);

	return { mirror, report, reports };
}

type ThinkingLevel = ReturnType<PiModels["getThinkingLevel"]>;

/** The model and the thinking level of a Pi session. Like Pi, it takes its own level when it takes a model. */
class FakePi implements PiModels, PiSession {
	model: Model<Api> | undefined;
	thinking: ThinkingLevel = "off";
	readonly modelRegistry = { find: (provider: string, id: string) => models.getModel(provider, id) };

	async setModel(model: Model<Api>): Promise<boolean> {
		// Pi checks the model's login before it takes the model.
		await new Promise((resolve) => setTimeout(resolve, 10));
		this.model = model;
		this.thinking = "xhigh";

		return true;
	}

	getThinkingLevel(): ThinkingLevel {
		return this.thinking;
	}

	setThinkingLevel(level: ThinkingLevel): void {
		this.thinking = level;
	}
}

/** The model `faux/<id>` of the test host. */
function fauxModel(id: string): Model<Api> {
	const model = models.getModel("faux", id);

	if (model === undefined) throw new Error(`no model faux/${id}`);

	return model;
}

let host: Host | undefined;

/** Closes the host of `main`. A test that does it starts the host again before it ends. */
async function closeHost(): Promise<void> {
	await host?.close();
	host = undefined;
}

beforeAll(async () => {
	await setUp();
	host = await startHost();
});

afterAll(async () => {
	await host?.close();
	await tearDown();
});

describe("mirror", { timeout: 30_000 }, () => {
	it("gives the Pi and harness arguments of each kind of target, and refuses a target with both keys", () => {
		const conversation: MirrorTarget = { host: "work", target: { kind: "conversation", id: "42" } };
		expect(piArgs(conversation)).toEqual(["--harness", "work", "--harness-conversation", "42"]);
		expect(harnessArgs(conversation)).toEqual(["--host", "work", "attach", "--conversation", "42"]);
		const child: MirrorTarget = { host: "work", target: { kind: "child", handle: "abc123" } };
		expect(piArgs(child)).toEqual(["--harness", "work", "--harness-child", "abc123"]);
		expect(harnessArgs(child)).toEqual(["--host", "work", "attach", "abc123"]);
		expect(piArgs(AGENT)).toEqual(["--harness", "main"]);
		expect(harnessArgs(AGENT)).toEqual(["main"]);
		expect(fromMirrorEntry({ host: "work", conversation: "42" })).toEqual(conversation);
		expect(fromMirrorEntry({ host: "work", handle: "abc123" })).toEqual(child);
		expect(fromMirrorEntry({ host: "main", handle: AGENT_HANDLE })).toEqual(AGENT);
		expect(isMirrorEntry({ host: "work", conversation: "42" })).toBe(true);
		expect(isMirrorEntry({ host: "work", handle: "abc123", conversation: "42" })).toBe(false);
	});

	it("shows the host agent and its answer to a message", async () => {
		let changes = 0;
		const mirror = new Mirror(AGENT, () => changes++, { start: false });

		try {
			await until(() => mirror.status.kind === "open");
			expect(mirror.child).toMatchObject({ handle: AGENT_HANDLE, name: "main agent", state: "idle" });
			await mirror.send("Mirror hello", false);
			await until(() => textsOf(mirror.view).includes("Answer to Mirror hello"));
			expect(textsOf(mirror.view).slice(-2)).toEqual(["Mirror hello", "Answer to Mirror hello"]);
			await until(() => mirror.child?.state === "idle");
			expect(changes).toBeGreaterThan(0);
		} finally {
			mirror.close();
		}
	});

	it("queues messages while the agent works, and an abort gives them back, steers first", async () => {
		const mirror = await opened(AGENT);

		try {
			gates.set("Mirror long turn", Promise.withResolvers());
			await mirror.send("Mirror long turn", false);
			await until(() => called("Mirror long turn") === 1 && mirror.busy);
			await mirror.send("Mirror later", true);
			await mirror.send("Mirror steer", false);
			await until(() => inboxSize(mirror) === 2);
			expect(await mirror.abort()).toEqual(["Mirror steer", "Mirror later"]);
			await until(() => mirror.child?.state === "idle" && inboxSize(mirror) === 0);
			expect(called("Mirror steer")).toBe(0);
			expect(called("Mirror later")).toBe(0);
		} finally {
			mirror.close();
		}
	});

	it("changes the model and the thinking level of the agent", async () => {
		const mirror = await opened(AGENT);

		try {
			await mirror.configure({ thinking: "high" });
			expect(mirror.child).toMatchObject({ provider: "faux", model: "faux-1", thinking: "high" });
			await mirror.configure({ provider: "faux", model: "faux-2" });
			expect(mirror.child).toMatchObject({ provider: "faux", model: "faux-2", thinking: "high" });
			await expect(mirror.configure({ thinking: "xhigh" })).rejects.toThrow("faux/faux-2 has no thinking level xhigh");
			await mirror.configure({ provider: "faux", model: "faux-1", thinking: "medium" });
		} finally {
			mirror.close();
		}
	});

	it("watches the agent in the host of its target", async () => {
		const dir = realpathSync(await mkdtemp(join(root, "web-")));
		addHost("web", dir);
		const web = await startHost("web");

		try {
			const mirror = await opened({ host: "web", target: { kind: "agent" } });

			try {
				expect(mirror.child).toMatchObject({ name: "web agent", cwd: dir });
				await mirror.send("Web hello", false);
				await until(() => textsOf(mirror.view).includes("Answer to Web hello"));
			} finally {
				mirror.close();
			}
		} finally {
			await web?.close();
		}
	});

	it("fails at once for an unknown host or child", async () => {
		const host = new Mirror({ host: "nope", target: { kind: "agent" } }, () => {}, { start: false });
		const missing: MirrorTarget = { host: "main", target: { kind: "child", handle: "abcdef" } };
		const child = new Mirror(missing, () => {}, { start: false });
		await until(() => host.status.kind === "failed" && child.status.kind === "failed");
		expect(host.status).toEqual({ kind: "failed", reason: "Unknown harness host: nope" });
		expect(child.status).toEqual({ kind: "failed", reason: "Unknown subagent: abcdef" });
		await expect(child.send("Too late", false)).rejects.toThrow("Unknown subagent: abcdef");
	});

	it("stays open when the child is stopped, shows it as ended, and resumes it with a message", async () => {
		const handle = handleOf(await cli(["spawn", "--name", "doomed", "--prompt", "Doomed"]));
		await cli(["wait", handle]);
		const mirror = await opened({ host: "main", target: { kind: "child", handle } });

		try {
			expect((await cli(["stop", handle])).code).toBe(0);
			await until(() => mirror.child?.state === "ended");
			expect(mirror.status).toEqual({ kind: "open" });
			await mirror.send("Back again", false);
			await until(() => mirror.child?.state === "idle");
			expect(called("Back again")).toBe(1);
		} finally {
			mirror.close();
		}
	});

	it("is failed once closed, and keeps the reason of an earlier failure", async () => {
		const mirror = await opened(AGENT);
		mirror.close();
		expect(mirror.status).toEqual({ kind: "failed", reason: "The mirror is closed" });
		expect(mirror.busy).toBe(false);
		await expect(mirror.send("Closed mirror", false)).rejects.toThrow("The mirror is closed");

		const unknownTarget: MirrorTarget = { host: "main", target: { kind: "child", handle: "fedcba" } };
		const unknown = new Mirror(unknownTarget, () => {}, { start: false });

		await until(() => unknown.status.kind === "failed");
		unknown.close();
		expect(unknown.status).toEqual({ kind: "failed", reason: "Unknown subagent: fedcba" });
	});

	it("connects again when the host restarts, and then sends the message that waited, once", async () => {
		const mirror = await opened(AGENT, { retryDelaysMs: [0, 500, 2000] });

		try {
			await closeHost();
			await until(() => mirror.status.kind === "reconnecting");
			// The send waits for the connection, so the host starts while it waits.
			[host] = await Promise.all([startHost(), mirror.send("After restart", false)]);
			expect(mirror.status.kind).toBe("open");
			await until(() => textsOf(mirror.view).includes("Answer to After restart"));
			expect(called("After restart")).toBe(1);
		} finally {
			mirror.close();
			host ??= await startHost();
		}
	});

	it("fails when the host closes a connection that it opened again less than 10 s before", async () => {
		const mirror = await opened(AGENT, { retryDelaysMs: [0, 500, 2000] });

		try {
			await closeHost();
			await until(() => mirror.status.kind === "reconnecting");
			host = await startHost();
			await until(() => mirror.status.kind === "open");
			await closeHost();
			await until(() => mirror.status.kind === "failed");
			expect(mirror.status).toEqual({ kind: "failed", reason: `${HOST_CLOSED}. Run /reload to attach again` });
		} finally {
			mirror.close();
			host ??= await startHost();
		}
	});

	it("fails when all the tries to connect again fail, and rejects the messages that waited", async () => {
		const { mirror, reports } = reportedMirror(AGENT, { retryDelaysMs: [0, 300] });
		const reason = `${HOST_CLOSED}. Connecting again failed: Could not connect to the harness host`;
		const idle = { state: "idle", app: "harness", message: "main agent" };

		try {
			await until(() => mirror.status.kind === "open");
			await closeHost();
			await until(() => mirror.status.kind === "reconnecting");
			expect(reports.at(-1)).toEqual({ state: "blocked", app: "harness", message: "main agent (connecting again)" });
			await expect(mirror.send("Never sent", false)).rejects.toThrow(reason);
			expect(mirror.status).toEqual({ kind: "failed", reason });
			expect(reports.at(-1)).toEqual(idle);
			await expect(mirror.send("After the failure", false)).rejects.toThrow(reason);
		} finally {
			mirror.close();
			host ??= await startHost();
		}

		expect(called("Never sent")).toBe(0);
	});

	it("fails a message whose answer the closed connection lost as possibly sent", async () => {
		const mirror = await opened(AGENT, { retryDelaysMs: [0] });
		const reason = `${HOST_CLOSED}. Connecting again failed: Could not connect to the harness host`;
		// oxlint-disable-next-line typescript/unbound-method -- the spy calls the method with its receiver.
		const request = Client.prototype.request;

		// The input goes to the host, and its answer is lost.
		const spy = vi.spyOn(Client.prototype, "request").mockImplementation(function (this: Client, sent) {
			const reply = request.call(this, sent);

			if (sent.type !== "input") return reply;
			reply.catch((cause: unknown) => cause);

			return new Promise(() => {});
		});

		try {
			const sent = mirror.send("Possibly sent", false);
			await until(() => spy.mock.calls.some(([sent]) => sent.type === "input"));
			await closeHost();
			await expect(sent).rejects.toBeInstanceOf(PossiblySentError);
			await expect(sent).rejects.toThrow(reason);
		} finally {
			spy.mockRestore();
			mirror.close();
			host ??= await startHost();
		}
	});

	it("draws the transcript of a child with Pi's message and tool components", async () => {
		coding.initTheme();
		const cwd = await mkdtemp(join(root, "drawn-"));
		const handle = handleOf(await cli(["spawn", "--cwd", cwd, "--prompt", "Use a tool"]));
		const mirror = await opened({ host: "main", target: { kind: "child", handle } });
		const chat = new ChatView(new TuiMainScreen(new FakeTerminal()), cwd, (_name, text) => text, viewState);

		const drawn = () => {
			if (mirror.view !== undefined) chat.apply(mirror.view);

			return stripVTControlCharacters(chat.transcript.render(100).join("\n"));
		};

		try {
			await until(() => drawn().includes("$ while [ ! -f go ]; do sleep 0.05; done"));
			expect(drawn()).toContain("Use a tool");
			await writeFile(join(cwd, "go"), "");
			await until(() => drawn().includes("Tool said:"));
			expect(drawn().indexOf("$ while")).toBeLessThan(drawn().indexOf("Tool said:"));

			// An input that the user typed is drawn as a message of the user, before its answer.
			await mirror.send("Typed by the user", false);
			await until(() => drawn().includes("Answer to Typed by the user"));
			expect(drawn().indexOf("Typed by the user")).toBeLessThan(drawn().indexOf("Answer to Typed by the user"));
		} finally {
			chat.stopTimers();
			mirror.close();
		}
	});
	it("reports to the terminal each change of the state of the agent, and idle when Pi leaves", async () => {
		const { mirror, report, reports } = reportedMirror(AGENT);

		try {
			expect(reports).toEqual([{ state: "idle", app: "harness", message: "main agent" }]);
			await until(() => mirror.status.kind === "open");
			gates.set("Report gated", Promise.withResolvers());
			await mirror.send("Report gated", false);
			await until(() => mirror.busy);
			gates.get("Report gated")?.resolve();
			await until(() => mirror.child?.state === "idle");
			await mirror.send("Fail lines", false);
			await until(() => mirror.child?.state === "error");
		} finally {
			mirror.close();
		}

		report.leave(mirror);
		expect(reports).toEqual([
			{ state: "idle", app: "harness", message: "main agent" },
			{ state: "working", app: "harness", message: "main agent" },
			{ state: "done", app: "harness", message: "main agent" },
			{ state: "working", app: "harness", message: "main agent" },
			{ state: "error", app: "harness", message: "overloaded" },
			{ state: "idle", app: "harness", message: "main agent" },
		]);

		// A new turn takes the agent out of the error state, so the other tests find it idle.
		const recovery = await opened(AGENT);

		try {
			await recovery.send("Report recovery", false);
			await until(
				() => textsOf(recovery.view).includes("Answer to Report recovery") && recovery.child?.state === "idle",
			);
		} finally {
			recovery.close();
		}
	});

	it("reports the new title of a renamed child", async () => {
		const handle = handleOf(await cli(["spawn", "--prompt", "Report rename"]));
		await cli(["wait", handle]);
		const { mirror, reports } = reportedMirror({ host: "main", target: { kind: "child", handle } });

		try {
			await until(() => mirror.status.kind === "open");
			expect((await cli(["rename", handle, "reported"])).code).toBe(0);
			await until(() => mirror.child?.name === "reported");
		} finally {
			mirror.close();
		}

		expect(reports).toEqual([
			{ state: "idle", app: "harness", message: handle },
			{ state: "idle", app: "harness", message: `reported (${handle})` },
		]);
	});

	it("gets no kind of a child in the watch reply, nor in the event after a rename", async () => {
		const { handle } = await spawnAs("cli", "Task:\nMirror kind", { notify: false });
		await answerOf(handle);
		const mirror = await opened({ host: "main", target: { kind: "child", handle } });

		try {
			expect(mirror.child).toMatchObject({ handle });
			expect(mirror.child).not.toHaveProperty("kind");
			expect((await cli(["rename", handle, "marked"])).code).toBe(0);
			await until(() => mirror.child?.name === "marked");
			expect(mirror.child).toMatchObject({ handle, name: "marked" });
			expect(mirror.child).not.toHaveProperty("kind");
		} finally {
			mirror.close();
		}
	});
});

describe("model sync", { timeout: 30_000 }, () => {
	it("gives Pi the agent's model, then the agent's level and not the level that Pi takes with the model", async () => {
		const mirror = await opened(AGENT);
		const pi = new FakePi();
		const sync = new ModelSync(pi, pi, mirror, () => {});

		try {
			await mirror.configure({ provider: "faux", model: "faux-2", thinking: "low" });
			const child = mirror.child;

			if (child === undefined) throw new Error("no agent");
			sync.fromAgent(child);
			await until(() => pi.model?.id === "faux-2" && pi.thinking === "low");
		} finally {
			sync.close();
			await mirror.configure({ provider: "faux", model: "faux-1", thinking: "medium" });
			mirror.close();
		}
	});

	it("asks the host for the model that the user selects in Pi, and Pi goes back when the host refuses it", async () => {
		const mirror = await opened(AGENT);
		const pi = new FakePi();
		const errors: string[] = [];
		const sync = new ModelSync(pi, pi, mirror, (cause) => errors.push(errorMessage(cause)));

		try {
			sync.piSelected("faux", "faux-2");
			await until(() => mirror.child?.model === "faux-2");
			// Pi has the model that the user selected before it tells the extension.
			pi.model = { ...fauxModel("faux-2"), id: "missing" };
			sync.piSelected("faux", "missing");
			await until(() => errors.length === 1 && pi.model?.id === "faux-2");
			expect(mirror.child?.model).toBe("faux-2");
		} finally {
			sync.close();
			await mirror.configure({ provider: "faux", model: "faux-1", thinking: "medium" });
			mirror.close();
		}
	});

	it("asks the host for a cycled level once Pi has the agent's model, and Pi goes back when the host refuses it", async () => {
		const mirror = await opened(AGENT);
		const configure = vi.fn((change: MirrorConfigure) => mirror.configure(change));

		const agent = {
			get child() {
				return mirror.child;
			},
			configure,
		};

		const pi = new FakePi();
		const errors: string[] = [];
		const sync = new ModelSync(pi, pi, agent, (cause) => errors.push(errorMessage(cause)));

		try {
			pi.thinking = "high";
			sync.piCycled();
			expect(configure).not.toHaveBeenCalled();
			pi.model = fauxModel("faux-1");
			sync.piCycled();
			await until(() => mirror.child?.thinking === "high");
			await mirror.configure({ provider: "faux", model: "faux-2" });
			pi.model = fauxModel("faux-2");
			// faux-2 has no level xhigh.
			pi.thinking = "xhigh";
			sync.piCycled();
			await until(() => errors.length === 1 && pi.thinking === "high");
			expect(mirror.child?.thinking).toBe("high");
		} finally {
			sync.close();
			await mirror.configure({ provider: "faux", model: "faux-1", thinking: "medium" });
			mirror.close();
		}
	});

	it("does not ask the host for the model that Pi takes from the agent, and follows a newer model of the agent", async () => {
		const configure = vi.fn(async (_change: MirrorConfigure) => {});
		const agent = { child: agentOn("faux-2"), configure };
		const pi = new FakePi();
		const sync = new ModelSync(pi, pi, agent, () => {});
		const setModel = pi.setModel.bind(pi);

		// Pi tells the extension the model that it takes, and the agent changes its model meanwhile.
		pi.setModel = async (model) => {
			agent.child = agentOn("faux-1");
			const taken = await setModel(model);
			sync.piSelected(model.provider, model.id);

			return taken;
		};

		try {
			sync.fromAgent(agent.child);
			await until(() => pi.model?.id === "faux-1");
			expect(configure).not.toHaveBeenCalled();
		} finally {
			sync.close();
		}
	});

	it("tells the user once when Pi has no login for the agent's model", async () => {
		const pi = new FakePi();
		const errors: string[] = [];
		const agent = { child: agentOn("faux-2"), configure: async () => {} };
		const sync = new ModelSync(pi, pi, agent, (cause) => errors.push(errorMessage(cause)));
		// Pi gives `false`, and does not throw, when it has no login for the model.
		const setModel = vi.fn(async () => false);
		pi.setModel = setModel;

		try {
			sync.fromAgent(agent.child);
			await until(() => errors.length === 1);
			// Each change of the mirror gives the agent again, with the same model.
			sync.fromAgent(agent.child);
			sync.fromAgent(agent.child);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(errors).toEqual(["Pi has no login for faux/faux-2"]);
			expect(setModel).toHaveBeenCalledTimes(1);
		} finally {
			sync.close();
		}
	});

	it("tells the user when Pi fails to take the agent's model", async () => {
		const pi = new FakePi();
		const errors: string[] = [];
		const agent = { child: agentOn("faux-2"), configure: async () => {} };
		const sync = new ModelSync(pi, pi, agent, (cause) => errors.push(errorMessage(cause)));
		pi.setModel = async () => Promise.reject(new Error("No API key for faux/faux-2"));

		try {
			sync.fromAgent(agent.child);
			await until(() => errors.length === 1);
			expect(errors).toEqual(["No API key for faux/faux-2"]);
		} finally {
			sync.close();
		}
	});
});

/** The host agent on the model `faux/<model>`, as the host gives it. */
function agentOn(model: string): ChildInfo {
	return { handle: AGENT_HANDLE, state: "idle", provider: "faux", model, thinking: "off", cwd: root };
}
