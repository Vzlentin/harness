/**
 * The `subagent` tool, `/subagent`, the subagents widget, the messages with the answers of the children and the answers
 * of the user to the asks of the session, the `todo` tool, `/todo` and the todo widget, the mirror sessions of `/harness`,
 * the tools bridge in the IPython kernels of the session, `/vc`, the visual copy of the transcript, `/retrofork`, the
 * retro of a fork of the session in a pane beside it, and sideprompt, the edit of the prompt in a pane. They use the
 * client of `@vzlentin/harness`, the dependency of this package, from its built `dist/`, and start the host of that
 * install. The `.bin` folder that holds its `harness` command goes last on `PATH`.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type * as bridge from "../dist/bridge/index.js";
import type * as answers from "../dist/client/answers.js";
import type * as client from "../dist/client/client.js";
import type * as mirror from "../dist/client/mirror.js";
import type * as multiplexer from "../dist/client/multiplexer.js";
import type * as hosts from "../dist/protocol/hosts.js";
import type * as protocol from "../dist/protocol/index.js";
import type * as trust from "../dist/protocol/trust.js";
import type * as viewState from "../dist/protocol/view-state.js";
import type * as tool from "../dist/tool.js";
import { registerBridge } from "./bridge.ts";
import { registerMirror } from "./mirror.ts";
import { PolledWidget } from "./polled-widget.ts";
import { registerRetrofork } from "./retrofork.ts";
import { registerSideprompt } from "./sideprompt.ts";
import { registerTodo } from "./todo.ts";
import { registerVisualCopy } from "./visual-copy.ts";

/** The type of the Pi message of each source of a delivery. */
const CUSTOM_TYPES: Record<protocol.Delivery["source"], string> = {
	child: "subagent-answer",
	ask: "user-answer",
	parley: "user-answer",
	entry: "entry-delivery",
};

/** The type of the Pi message of a reply whose deliveries have more than one type of `CUSTOM_TYPES`. */
const MIXED_TYPE = "harness-deliveries";

/**
 * The modes of Pi that end the process once the run settles. In them, the host does not hold the answers while Pi
 * works: an answer that came during the run must reach Pi before it settles.
 */
const SINGLE_RUN_MODES: ReadonlySet<ExtensionContext["mode"]> = new Set(["print", "json"]);

/** The modules of the harness install that the extension uses. */
export type Harness = {
	readonly answers: typeof answers;
	readonly bridge: typeof bridge;
	readonly client: typeof client;
	readonly mirror: typeof mirror;
	readonly multiplexer: typeof multiplexer;
	readonly hosts: typeof hosts;
	readonly protocol: typeof protocol;
	readonly tool: typeof tool;
	readonly trust: typeof trust;
	readonly viewState: typeof viewState;
};

const HARNESS_PACKAGE = "@vzlentin/harness";

/** The `api` id of pi's virtual models, pi's `VIRTUAL_MODEL_API`, which pi does not export: a session that runs one
 * dispatches each request to a physical model, which its assistant messages name. */
const VIRTUAL_MODEL_API = "pi-virtual";

const SESSION_TRUST_HINT =
	"The child gets no project skills (.pi/skills, .agents/skills): this project is trusted for this Pi session only, and children see only the trust saved for future sessions. To give children project skills, run /trust and choose Trust.";

export default async function subagentExtension(pi: ExtensionAPI): Promise<void> {
	const require = createRequire(import.meta.url);
	putHarnessBinLast(require);
	registerHarness(pi, await loadHarness(require));
}

/**
 * Puts the `.bin` folder next to the harness package last on `PATH`, so Pi's tools find `harness`. It goes last because
 * the folder also holds the commands of other dependencies, such as an older `pi`, which must not hide the user's own.
 * It removes the folder first, so each load of the extension leaves it on `PATH` once.
 */
function putHarnessBinLast(require: NodeJS.Require): void {
	const modules = require.resolve
		.paths(HARNESS_PACKAGE)
		?.find((dir) => existsSync(join(dir, HARNESS_PACKAGE, "package.json")));

	if (modules === undefined) return;
	const bin = join(modules, ".bin");
	const rest = process.env.PATH ? process.env.PATH.split(delimiter).filter((entry) => entry !== bin) : [];
	process.env.PATH = [...rest, bin].join(delimiter);
}

/** Registers the tool, the commands, the flags and the widget, which use `harness`. */
function registerHarness(pi: ExtensionAPI, harness: Harness): void {
	const { client, multiplexer, protocol, tool } = harness;
	// Pi's own modules, so Pi does not load the copy of pi-coding-agent that harness installs.
	const piTrust = { getAgentDir, hasTrustRequiringProjectResources, ProjectTrustStore, SettingsManager };
	const savedTrust = (cwd: string) => harness.trust.savedTrust(cwd, piTrust);
	// The mirror knows at the start of a session whether it is a mirror session, so it starts the todo widget. Its
	// `session_start` handler runs before the one below, because Pi runs the handlers in the order they were registered.
	const isMirror = registerMirror(pi, harness, registerTodo(pi, harness));
	registerBridge(pi, harness);
	registerVisualCopy(pi, harness);
	registerRetrofork(pi, harness);
	registerSideprompt(pi, harness);
	// One open `answers` request for each session brings the answers of its children, and the answers of the user to its
	// asks, as one message for each reply, which starts a turn, or steers the run when Pi works. While Pi works, the host
	// holds them, so a `wait` gives them and they come in one reply once the run settles. Only a `send` to the session
	// comes while Pi works, as a steer. A session that is not a mirror session says its working directory and its name
	// in the requests of the listener, so the tree of the host shows it.
	let listener: answers.AnswerListener | undefined;
	/** What the session says of itself to the host. A mirror session says nothing. */
	let said: protocol.SessionIdentity | undefined;
	/**
	 * The messages of the replies that are not in the transcript yet, and the function that says whether Pi took each.
	 * A message is `armed` once a run of Pi can take it: the end of that run without it means that Pi dropped it.
	 */
	const unsettled = new Map<readonly protocol.Delivery[], { armed: boolean; settle: (taken: boolean) => void }>();
	let idle = true;

	// The host acks a reply only when its message is in the transcript. A steer that the run does not take, after a stop
	// or Esc, is not acked, so the host gives it again as a new turn.
	const deliver = (deliveries: readonly protocol.Delivery[]): Promise<boolean> => {
		const [type, ...others] = new Set(deliveries.map((delivery) => CUSTOM_TYPES[delivery.source]));
		const { promise, resolve } = Promise.withResolvers<boolean>();
		unsettled.set(deliveries, { armed: !idle, settle: resolve });

		pi.sendMessage(
			{
				customType: type !== undefined && others.length === 0 ? type : MIXED_TYPE,
				content: [{ type: "text", text: deliveries.map(protocol.deliveryText).join("\n\n") }],
				display: true,
				details: deliveries,
			},
			{ triggerTurn: true, deliverAs: "steer" },
		);

		return promise;
	};

	/** Says to each message of `unsettled` that `which` gives whether Pi took it, and forgets it. */
	const settle = (which: (details: readonly protocol.Delivery[]) => boolean, taken: boolean): void => {
		for (const [details, { settle: settled }] of unsettled) {
			if (!which(details)) continue;
			unsettled.delete(details);
			settled(taken);
		}
	};

	const { parameters, output } = tool.toolSchemas({ Type });
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: tool.TOOL_DESCRIPTION,
		parameters,
		outputSchema: output,
		executionMode: "sequential",
		async execute(toolCallId, args, signal, _onUpdate, ctx) {
			const { text, data } = await tool.runTool(args, {
				...sessionScope(pi, ctx),
				callKey: toolCallId,
				send: tool.sendToHost,
				signal,
			});

			// Children follow only the saved trust, so a session that trusts its project for itself says what the child misses.
			const sessionOnly =
				args.action === "spawn" &&
				ctx.isProjectTrusted() &&
				!savedTrust(ctx.cwd) &&
				!savedTrust(resolve(ctx.cwd, args.cwd ?? "."));

			const hint = sessionOnly ? `\n${SESSION_TRUST_HINT}\n` : "";

			return { content: [{ type: "text", text: text + hint }], details: undefined, structuredContent: data };
		},
	});

	pi.registerCommand("subagent", {
		description: "Open a subagent spawned by this session in Pi, in a new tab",
		handler: async (_args, ctx) => {
			const children: readonly protocol.ChildInfo[] = await client.request(
				{ type: "list", caller: ctx.sessionManager.getSessionId() },
				{ start: true },
			);

			if (children.length === 0) {
				ctx.ui.notify("No subagents spawned by this session", "info");

				return;
			}

			const chosen = await ctx.ui.select("Attach to subagent", children.map(protocol.childLine));

			// A name can start with the display name of another child, so the longest match is the chosen child.
			const child = children
				.filter((c) => chosen?.startsWith(`${protocol.runDisplayName(c)}  `))
				.sort((a, b) => protocol.runDisplayName(b).length - protocol.runDisplayName(a).length)[0];

			if (child === undefined) return;
			const command = `harness attach ${child.handle}`;

			try {
				await multiplexer.openInPi(child, protocol.parseTarget({ handle: child.handle }), "tab", process.env);
			} catch (error) {
				const message = protocol.errorMessage(error);
				ctx.ui.notify(`${message}. Run in another terminal: ${command}`, "error");
			}
		},
	});

	const subagents = new PolledWidget(
		"subagents",
		"belowEditor",
		async (ctx) => {
			const children = await client.request(
				{ type: "list", caller: ctx.sessionManager.getSessionId() },
				{ start: false },
			);

			return widgetLines(ctx.ui.theme, children);
		},
		protocol.errorMessage,
	);

	pi.on("session_start", (_event, ctx) => {
		// A session that spawned children or asked the user starts the host, so it gets the answers that came while Pi was
		// closed.
		listener?.close();
		said = isMirror() ? undefined : sessionIdentity(ctx, pi.getSessionName());
		// A write to stderr would break the TUI, so a delivery that fails is a notification.
		listener = new harness.answers.AnswerListener(ctx.sessionManager.getSessionId(), deliver, {
			start: hasSpawned(ctx),
			session: said,
			onError: (error) => ctx.ui.notify(`Could not show an answer: ${protocol.errorMessage(error)}`, "error"),
		});

		subagents.start(ctx);
	});

	const identify = (identity: protocol.SessionIdentity): void => {
		said = identity;
		listener?.identify(identity);
	};

	pi.on("session_info_changed", (event, ctx) => {
		if (said !== undefined) identify(sessionIdentity(ctx, event.name));
	});

	// The first message of the user names a session that Pi did not name.
	pi.on("message_end", (event, ctx) => {
		const { message } = event;

		if (message.role === "custom") settle((details) => details === message.details, true);

		if (said !== undefined && said.name === undefined && event.message.role === "user") {
			identify(sessionIdentity(ctx, pi.getSessionName()));
		}
	});

	pi.on("agent_start", (_event, ctx) => {
		idle = false;

		for (const each of unsettled.values()) each.armed = true;

		if (!SINGLE_RUN_MODES.has(ctx.mode)) void listener?.busy(true);
	});

	pi.on("agent_settled", () => {
		idle = true;
		settle((details) => unsettled.get(details)?.armed === true, false);
		void listener?.busy(false);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		settle(() => true, false);
		listener?.close();
		listener = undefined;
		said = undefined;
		subagents.stop(ctx);
	});
}

/**
 * The lines of the subagents widget for `children`, the reply of `list`: a dim header `subagents`, then the first 5
 * children and `+<n>` for the others. Nothing for no host (undefined) and for no children.
 */
function widgetLines(
	theme: ExtensionContext["ui"]["theme"],
	children: readonly protocol.ChildInfo[] | undefined,
): string[] | undefined {
	const live = children?.filter(({ state }) => state !== "ended");

	if (live === undefined || live.length === 0) return undefined;

	const visible = live
		.slice(0, 5)
		.map(({ name, handle, state }) => theme.fg(STATE_COLORS[state], `${name ?? handle}:${state}`));

	if (live.length > visible.length) visible.push(theme.fg("muted", `+${live.length - visible.length}`));

	return [theme.fg("dim", "subagents"), visible.join(theme.fg("dim", " | "))];
}

/** The theme colour of a child in each state. */
const STATE_COLORS: Record<protocol.ChildState, "warning" | "success" | "error" | "muted"> = {
	busy: "warning",
	idle: "success",
	error: "error",
	ended: "muted",
};

/**
 * The caller of the calls of the `subagent` tool of the session of `ctx`, and their spawn defaults: the session ID,
 * the model, the thinking level and the working directory, read now.
 */
function sessionScope(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Pick<tool.ToolScope, "caller" | "provider" | "model" | "thinking" | "cwd"> {
	return {
		caller: ctx.sessionManager.getSessionId(),
		...inheritedModel(pi, ctx),
		cwd: ctx.cwd,
	};
}

/**
 * The model and thinking level that a spawn inherits from the session of `ctx`: its own model and Pi's thinking level,
 * or, when it runs a pi virtual model, the physical model and thinking level of the latest response its branch records
 * after its latest model change. A virtual model names no physical model the host could run, so a session that recorded
 * no such response inherits none, and the host picks `subagentModel` instead.
 */
function inheritedModel(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
): Pick<tool.ToolScope, "provider" | "model" | "thinking"> {
	if (ctx.model?.api !== VIRTUAL_MODEL_API) {
		return { provider: ctx.model?.provider, model: ctx.model?.id, thinking: pi.getThinkingLevel() };
	}

	const branch = ctx.sessionManager.getBranch();

	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];

		// A response before the latest model change answered on the model the session left.
		if (entry?.type === "model_change") break;

		if (entry?.type !== "message") continue;

		// As pi's findLatestResponse: a failed or aborted request can name the virtual model; a completed response
		// names the physical model it dispatched to.
		if (
			entry.message.role === "assistant" &&
			entry.message.stopReason !== "error" &&
			entry.message.stopReason !== "aborted"
		) {
			return {
				provider: entry.message.provider,
				model: entry.message.model,
				thinking: entry.message.thinkingLevel ?? pi.getThinkingLevel(),
			};
		}
	}

	return { provider: undefined, model: undefined, thinking: pi.getThinkingLevel() };
}

/** The longest name that the first message of the user gives a session. */
const MESSAGE_NAME_LENGTH = 60;

/**
 * What the session of `ctx` says of itself to the host: its working directory, and its name, `name` when Pi has one,
 * else the first line of its first message of the user, trimmed and cut to `MESSAGE_NAME_LENGTH` characters. An empty
 * line gives no name.
 */
function sessionIdentity(ctx: ExtensionContext, name: string | undefined): protocol.SessionIdentity {
	const named = name ?? firstMessageLine(ctx);

	return named === undefined || named === "" ? { cwd: ctx.cwd } : { cwd: ctx.cwd, name: named };
}

/** The first line of the first message of the user in the session of `ctx`, trimmed and cut, when it has one. */
function firstMessageLine(ctx: ExtensionContext): string | undefined {
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const { content } = entry.message;

		const text = Array.isArray(content)
			? content.map((part) => (part.type === "text" ? part.text : "")).join("")
			: content;

		return (text.trim().split("\n")[0] ?? "").trim().slice(0, MESSAGE_NAME_LENGTH);
	}

	return undefined;
}

/** Whether the session of `ctx` has a result of the `subagent` tool or of the `parley` tool. */
function hasSpawned(ctx: ExtensionContext): boolean {
	return ctx.sessionManager
		.getEntries()
		.some(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				(entry.message.toolName === "subagent" || entry.message.toolName === "parley"),
		);
}

/** Loads the modules of the harness package that this extension resolves. A module that does not load makes the extension fail. */
async function loadHarness(require: NodeJS.Require): Promise<Harness> {
	const names = [
		"answers",
		"bridge",
		"client",
		"mirror",
		"multiplexer",
		"hosts",
		"protocol",
		"tool",
		"trust",
		"view-state",
	];

	const urls = names.map((name) => pathToFileURL(require.resolve(`${HARNESS_PACKAGE}/${name}`)).href);

	const [answers, bridge, client, mirror, multiplexer, hosts, protocol, tool, trust, viewState] = await Promise.all(
		urls.map((url) => import(url)),
	);

	// SAFETY: these are the built modules of the harness package, whose declarations the `Harness` type comes from.
	return {
		answers,
		bridge,
		client,
		mirror,
		multiplexer,
		hosts,
		protocol,
		tool,
		trust,
		viewState,
	} as Harness;
}
