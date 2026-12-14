/**
 * The process of a host: its lock, its store, its socket, its web server, its idle exit and its close when its install
 * changes.
 */
import { mkdirSync, rmSync } from "node:fs";
import { createServer, isIP, type Socket } from "node:net";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import * as durable from "@earendil-works/pi-durable";
import {
	type Conversation,
	type ConversationId,
	createRegistry,
	type Extension,
	Harness,
	type HarnessInspection,
	type HarnessSettings,
	type Storage,
} from "@earendil-works/pi-durable";
import { type SqliteDatabase, SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { IsUnion, type TSchema, Type } from "typebox";
import type { TLocalizedValidationError } from "typebox/error";
import { Pointer, Value } from "typebox/value";
import { childContext, PI_TRUST, type ResourcesReport } from "../children/context.ts";
import type { Place } from "../children/library.ts";
import { onLines } from "../protocol/lines.ts";
import { statePaths } from "../protocol/paths.ts";
import {
	type EntryRequestLine,
	errorMessage,
	HOST_CLOSING,
	type Replies,
	type Reply,
	type Request,
	RequestLine,
	STORE_LOCK_WAIT_MS,
} from "../protocol/requests.ts";
import { savedTrust } from "../protocol/trust.ts";
import { type DurableScope, subagentTool, todoTool } from "../tool.ts";
import { setUpAgent } from "./agent.ts";
import { AskEventDispatcher } from "./ask-events.ts";
import { ENTRY_ASKS } from "./asks.ts";
import { BASH_TIMEOUT_SECONDS, bashTimeoutExtension } from "./bash-timeout.ts";
import { serveBridge } from "./bridge.ts";
import { askClassifier, classifierModel } from "./classify.ts";
import { Degraded } from "./degraded.ts";
import { entryDeliveryTarget, queueDelivery } from "./deliveries.ts";
import { type Base, handleLine, type Line } from "./dispatch.ts";
import { EntryDelivery, type EntryHandles, EntryLine, type EntryRequest, loadEntries } from "./entries.ts";
import { ENTRY_TODOS } from "./entry-todos.ts";
import { ConversationEnvs } from "./envs.ts";
import { servesFolders, unserveCaller, unserveLabels } from "./folders.ts";
import { LOOPBACK } from "./http.ts";
import { HARNESS_INSTALL, watchInstall } from "./install.ts";
import { type AwakeSystem, keepAwake, NODE_AWAKE_SYSTEM } from "./keep-awake.ts";
import { checkLabels } from "./label-checks.ts";
import { takeLock } from "./lock.ts";
import { HostMcp } from "./mcp.ts";
import { type Connection, Push } from "./push.ts";
import { ChildRecords, labelChild, OldChildRecordsError } from "./records.ts";
import { SESSION_END_MS, Sessions } from "./sessions.ts";
import { library } from "./targets.ts";
import { startWeb, type Web } from "./web.ts";
import {
	endedChild,
	labelledTasks,
	liveWorkers,
	stopAfterTurn,
	stopWorker,
	type WorkerHost,
	workers,
	workersChange,
} from "./workers.ts";

/** The host exits after this long with no connection, no live task, no busy entry and no request. */
const IDLE_EXIT_MS = 5 * 60_000;
const IDLE_CHECK_MS = 60_000;

/** How long the close waits for the replies to reach clients that do not read them. */
const REPLY_WRITE_MS = 2000;

const context = BACKGROUND_CONTEXT;

const passive = () => true;
const active = () => false;

/** Whether a request with an action is a `list` or a `read`, which a widget can poll, and not a change. */
const listOrRead = (request: { readonly action: string }) => request.action === "list" || request.action === "read";

/**
 * Whether a request of each core type does not count as activity for the idle exit. Its keys are the request types that
 * the host owns.
 */
const CORE_PASSIVE = {
	hello: passive,
	list: passive,
	status: passive,
	answers: passive,
	busy: passive,
	tree: passive,
	"classify-todos": passive,
	todo: listOrRead,
	ask: listOrRead,
	spawn: active,
	send: active,
	input: active,
	note: active,
	wait: active,
	abort: active,
	query: active,
	configure: active,
	watch: active,
	start: active,
	task: active,
	"wait-task": active,
	"abort-task": active,
	report: active,
	serve: active,
	unserve: active,
	rename: active,
	stop: active,
} satisfies { readonly [T in Request["type"]]: (request: Extract<Request, { type: T }>) => boolean };

/** The request types that the host owns. */
const CORE_TYPES: ReadonlySet<string> = new Set(Object.keys(CORE_PASSIVE));

/**
 * Whether `line` does not count as activity for the idle exit: by the rule of its core type, or by the `passive` rule
 * of the entry that serves it.
 */
function isPassive(line: Line): boolean {
	if (line.kind === "entry") return line.served.passive(line.request);
	// SAFETY: the rule of the type of the request takes that request.
	const rule = CORE_PASSIVE[line.request.type] as (request: Request) => boolean;

	return rule(line.request);
}

export type Host = {
	/** Resolves once the host has closed, by `close()`, the idle exit, or a store failure. */
	readonly closed: Promise<void>;
	close(): Promise<void>;
};

/**
 * Runs the host `host` in this process: the store and the socket in the host's state directory
 * (`statePaths`), the children's models from `models`, and the host agent in `cwd`. It is undefined when another
 * host holds the lock.
 */
export async function runHost(options: {
	readonly host: string;
	readonly cwd: string;
	readonly models: Models;
	/** For tests: the idle time before the host exits. Default 5 minutes. */
	readonly idleExitMs?: number;
	/** For tests: the time after which a bash call that sets no timeout stops. Default 300 seconds. */
	readonly bashTimeoutSeconds?: number;
	/** For tests: the system of the hold that keeps the Mac awake. Default the system of this process. */
	readonly keepAwake?: AwakeSystem;
	/** For tests: how long a Pi session may have no open `answers` request before it ends. Default 30 seconds. */
	readonly sessionEndMs?: number;
	/** For tests: the folder of the harness package whose change closes the host. Default the package that holds this module. */
	readonly install?: string;
}): Promise<Host | undefined> {
	const {
		host,
		cwd: hostCwd,
		models,
		idleExitMs = IDLE_EXIT_MS,
		bashTimeoutSeconds = BASH_TIMEOUT_SECONDS,
		keepAwake: awakeSystem = NODE_AWAKE_SYSTEM,
		sessionEndMs = SESSION_END_MS,
		install = HARNESS_INSTALL,
	} = options;

	const { dir: stateDir, socket: socketPath } = statePaths(host);
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	const lock = takeLock(stateDir);

	if (lock === undefined) return undefined;
	rmSync(socketPath, { force: true });

	const registry = createRegistry();
	const agentDir = getAgentDir();

	// The settings and the packages of the host directory, as a Pi session there with the saved trust has them.
	const projectTrusted = savedTrust(hostCwd, PI_TRUST);
	const settings = SettingsManager.create(hostCwd, agentDir, { projectTrusted });

	const warn = (cause: unknown) => process.stderr.write(`warning: ${errorMessage(cause)}\n`);
	// The degraded states of the host, which the entries get as a handle; each source also writes its warning to `host.log`.
	const degraded = new Degraded(warn);

	// The store is there once the harness is open; entries get `place` before, and use the store in their tasks.
	let harness: Harness | undefined;
	// The storage of the harness, whose scans the entries use, such as for the lists of the callers.
	let storage: Storage | undefined;
	// The handle of the storage on `durable.sqlite`, which the entries get at their open for their own tables.
	let db: SqliteDatabase | undefined;
	// The root conversation, which entry deliveries need to know, once the harness is open.
	let rootId: ConversationId | undefined;
	// What the workers of the labels read and stop, once the harness is open.
	let workerHost: WorkerHost | undefined;
	// The push of the answers and the inputs, once the harness is open.
	let openPush: Push | undefined;
	// The web server, once it listens.
	let web: Web | undefined;
	// The names of the extensions that no child inherits, once the entries are loaded.
	let uninherited: readonly string[] = [];

	const openWorkerHost = () => {
		if (workerHost === undefined) throw new Error("The host is not open yet");

		return workerHost;
	};

	const place: Place = {
		get store() {
			if (harness === undefined) throw new Error("The host is not open yet");

			return harness;
		},
		models,
		get registry() {
			return registry.snapshot();
		},
		get uninherited() {
			return uninherited;
		},
	};

	let base: Base;
	// The scope of the tools: a child calls the host in this process, not through the socket, so a long `wait` cannot
	// hold up the requests of a connection. Its caller is its conversation ID, which the depth limit, the owner checks
	// and the default list of todos key on.
	function send<T extends Request["type"]>(
		request: Extract<Request, { type: T }>,
		signal: AbortSignal,
	): Promise<Replies[T]>;
	function send(request: EntryRequestLine, signal: AbortSignal): Promise<JsonValue>;
	function send(
		request: Request | EntryRequestLine,
		signal: AbortSignal,
	): Promise<Replies[Request["type"]] | JsonValue> {
		return sendInProcess(request, { ...base, signal }, entries.requests);
	}

	const scope: DurableScope = { caller: async (api) => String(api.conversationId), send };

	const handles: EntryHandles = {
		stateDir,
		host,
		cwd: hostCwd,
		settings,
		scope,
		liveWorkers: () => liveWorkers(openWorkerHost()),
		asks: ENTRY_ASKS,
		todos: ENTRY_TODOS,
		degraded,
		warn,
		classifier: {
			model: (key) => classifierModel(settings, models, key, degraded),
			ask: (model, classifierContext, signal) => askClassifier(models, model, classifierContext, signal),
		},
		deliver: async (tx, delivery) => {
			if (!Value.Check(EntryDelivery, delivery)) throw new Error("Invalid delivery: it needs a key, a to and a text");

			if (rootId === undefined) throw new Error("The host is not open yet");

			return queueDelivery(tx, await entryDeliveryTarget(tx, rootId, delivery.to), delivery);
		},
		takeBack: async (tx, key, to) => {
			if (openPush === undefined) throw new Error("The host is not open yet");

			return openPush.takeBack(tx, key, to);
		},
		workers: (label) => workers(openWorkerHost(), label),
		labelledTasks: () => labelledTasks(openWorkerHost()),
		workersChange,
		labelChild: (conversation, label) => labelChild(openWorkerHost().harness, conversation, label),
		endedChild: (conversation) => endedChild(openWorkerHost(), conversation),
		stop: (worker) => stopWorker(openWorkerHost(), worker),
		stopAfterTurn: (worker) => stopAfterTurn(openWorkerHost(), worker),
		unserve: (labels) => unserveLabels(openWorkerHost().harness, labels),
	};

	const entries = await loadEntries(hostCwd, agentDir, settings, place, library, CORE_TYPES, handles).catch(
		(cause: unknown) => {
			lock.close();
			throw cause;
		},
	);

	uninherited = entries.uninherited;

	const envs = new ConversationEnvs(host, hostCwd);
	// The extension of the tasks of the entries, which is the list of the kinds that `start` can create. The registry
	// refuses a task name that two entries give.
	const startable = durable.defineExtension({ name: "harness-entry-tasks", tasks: entries.tasks });
	// The host agent is the root conversation, set up at its first use. A failed set-up runs again at the next use.
	let agentSetUp: Promise<Conversation> | undefined;

	const agent = () =>
		(agentSetUp ??= setUpAgent(base.root, models, settings, host, hostCwd).catch((cause: unknown) => {
			agentSetUp = undefined;
			throw cause;
		}));

	const bridge = serveBridge(entries.events, warn);

	// Each script runs in a worker thread, in a VM of at most 256 MB, as in Pi.
	const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });

	const resources: ResourcesReport = {
		loaded: (cwd) => degraded.end("resources-failed", cwd),
		failed: (cwd, line) => degraded.start("resources-failed", cwd, line),
	};

	// The MCP servers of the host, which connect once the harness is open.
	const mcp = new HostMcp({ registry, sandbox, agentDir, cwd: hostCwd, trusted: projectTrusted, models, warn });

	const selected = [
		childContext(resources),
		subagentTool(durable, { Type }, scope),
		todoTool(durable, { Type }, scope),
		bashTimeoutExtension(bashTimeoutSeconds),
		...mcp.extensions,
		...entries.extensions,
	];

	try {
		for (const extension of selected) registry.install(extension);
		registry.install(library.extension);
		registry.install(library.answerExtension);
		registry.install(startable);
		// Clients such as the workflows CLI read the store file while the host writes, so wait longer than 5 s for its lock.
		// node:sqlite waits synchronously, so such a wait stops the event loop for as long as it lasts.
		db = await openNodeSqliteDatabase(join(stateDir, "durable.sqlite"), { busyTimeoutMs: STORE_LOCK_WAIT_MS });
		// The storage owns `db`: it closes it when its open fails and when it closes.
		storage = await SqliteStorage.open(db);
		harness = await Harness.open(
			storage,
			{
				models,
				registry,
				settings: piSettings(settings, selected),
				env: (target, envContext) => envs.env(target, envContext),
				onReport: (report) => warn(report.error),
			},
			context,
		);

		// A store from before the children library would mix children that it does not know with those it does. The
		// migration of `ChildRecords` refuses it with an `OldChildRecordsError`; any other error is not an old store.
		try {
			await harness.snapshot(ChildRecords, context);
		} catch (error) {
			await harness.close(context);

			if (!(error instanceof OldChildRecordsError)) throw error;
			throw new Error(
				`${join(stateDir, "durable.sqlite")} was written by an older pi-subagent (${error.message}). Stop the host, remove the file and run the command again.`,
			);
		}
	} catch (error) {
		await entries.close();
		lock.close();
		throw error;
	}

	mcp.start();

	// The host's children outlive every request: each has an anchor task in the root conversation. The anchors are
	// background tasks, so an abort of the root's turn, which is the host agent's, does not reach them.
	const root = await harness.root(context);
	rootId = root.id;

	const owner = { kind: "detached", root } as const;
	const opened = harness;

	/** The end of a child: it unserves the folders of the child, then tells the entries. */
	const agentEnded = async (conversation: string) => {
		await unserveCaller(opened, conversation).catch(warn);
		await entries.agentEnded(conversation);
	};

	workerHost = { harness, place, owner, agentEnded };

	/** Closes, in order, what the host opened before the open of the entries, when the start fails. */
	const closeOpened = async () => {
		await bridge.close();
		await entries.close();
		await sandbox.close();
		await opened.close(context);
		await mcp.close();
		lock.close();
	};

	// The entries open before any task resumes: an entry can label or stop the workers of an old store before they
	// resume, such as the projects entry.
	try {
		await entries.open({ harness, root, storage, db });
	} catch (error) {
		await closeOpened();
		throw error;
	}

	const push = new Push({
		harness,
		place,
		owner,
		root,
		host,
		agent,
		warn,
		degraded,
		storage,
		inputHooks: entries.inputHooks,
	});

	openPush = push;
	const sessionEnded = (caller: string) => unserveCaller(opened, caller);
	const sessions = await Sessions.open({ harness, place, owner, agentEnded, warn, sessionEnded }, sessionEndMs);

	base = {
		harness,
		place,
		owner,
		root,
		host,
		agent,
		startable,
		settings,
		agentDir,
		push,
		sessions,
		storage,
		cwd: hostCwd,
		catchUps: entries.catchUps,
		inputHooks: entries.inputHooks,
		entryVersions: entries.versions,
		reported: entries.reported,
		agentEnded,
		ask: entries.ask,
		classifyList: entries.classifyList,
		checkLabels: (labels) => checkLabels(entries.labelChecks, labels),
		warn,
		degraded,
		webLinks: (path) => {
			if (web === undefined) throw new Error("The host is not open yet");

			return web.links(path);
		},
	};
	// The resumed tasks call the host, such as the tool of a child, so they resume only once `base` is set.
	harness.resume();

	const askEvents = new AskEventDispatcher(harness, entries.answeredAsks, warn);

	const awake = keepAwake({ active: () => harness.wake().active, degraded, system: awakeSystem });

	const connections = new Set<Socket>();
	const aborts = new Set<AbortController>();
	/** The request chains in flight, which the close awaits. */
	const inFlight = new Set<Promise<unknown>>();
	/** The reply writes in flight, which the close awaits for at most `REPLY_WRITE_MS`. */
	const writes = new Set<Promise<boolean>>();
	let lastActivity = Date.now();
	// Each activity increments it, so that the idle check sees an activity during its awaits.
	let activitySeq = 0;

	const activity = () => {
		lastActivity = Date.now();
		activitySeq += 1;
	};

	let checkingIdle = false;
	let closing: Promise<void> | undefined;

	const track = (promise: Promise<unknown>) => {
		const settle = () => inFlight.delete(promise);
		inFlight.add(promise);
		promise.then(settle, settle);
	};

	const server = createServer((socket) => {
		connections.add(socket);
		const abort = new AbortController();
		aborts.add(abort);
		let queue = Promise.resolve();
		onLines(socket, (line) => {
			// The line acks the reply that waits on this socket when it arrives, before it waits in the queue.
			push.lineOn(socket);
			queue = queue.then(async () => {
				let reply: Reply;
				let afterReply: ((written: Promise<boolean>) => void) | undefined;
				const connection: Connection = { socket, afterReply: (run) => (afterReply = run) };

				try {
					// A line that comes while the host closes runs no handler.
					if (closing !== undefined) throw new Error(HOST_CLOSING);
					const parsed = parseLine(line, entries.requests);

					if (!isPassive(parsed)) activity();

					reply = { ok: true, value: await handleLine(parsed, { ...base, signal: abort.signal, connection }) };
				} catch (error) {
					reply = { ok: false, error: errorMessage(error) };
				}

				// A client that does not read never takes the reply, so the close bounds this wait, and a destroyed socket
				// ends it.
				const written = new Promise<boolean>((resolve) => {
					if (!socket.writable) return resolve(false);
					const onClose = () => resolve(false);
					socket.once("close", onClose);
					socket.write(`${JSON.stringify(reply)}\n`, (error) => {
						socket.off("close", onClose);
						resolve(error == null);
					});
				});

				writes.add(written);
				const settle = () => writes.delete(written);
				written.then(settle, settle);
				afterReply?.(written);
			});
			track(queue);
		});
		socket.on("error", () => socket.destroy());
		socket.on("close", () => {
			connections.delete(socket);
			aborts.delete(abort);
			abort.abort();
		});
	});

	await (async () => {
		web = await startWeb({
			base,
			stateDir,
			hosts: webHosts(settings, warn),
			warn,
			send: (request, signal) => send(request, signal),
			activity,
			track,
		});

		await new Promise<void>((resolveListen, rejectListen) => {
			server.once("error", rejectListen);
			server.listen(socketPath, () => {
				server.off("error", rejectListen);
				resolveListen();
			});
		});
	})().catch(async (cause: unknown) => {
		await web?.close();
		await push.close();
		await sessions.close();
		await askEvents.close();
		awake.close();
		await closeOpened();
		throw cause;
	});

	/**
	 * Stops the requests, those of the kernel servers too, with the error `The host is closing`, waits until their
	 * replies are written, and then closes the sockets, the entries, the sandbox and the harness.
	 */
	const close = () => {
		closing ??= (async () => {
			clearInterval(timer);
			stopWatch();
			const pushClosed = push.close();
			// The socket closes that follow are not session ends.
			const sessionsClosed = sessions.close();
			// The handler of the answered asks gets the abort, and its event waits for the next start.
			const askEventsClosed = askEvents.close();
			awake.close();
			server.close();
			// The close of the web server ends its streams, whose watches stop.
			const webClosed = web?.close();
			const reason = new Error(HOST_CLOSING);

			for (const abort of aborts) abort.abort(reason);

			try {
				// The requests of the kernels stop the same way, before the entries stop the kernels.
				await bridge.close();

				// Each handler reads its signal or ends once the push closes, so this needs no timeout.
				while (inFlight.size > 0) await Promise.allSettled(inFlight);
				await waitAtMost(Promise.allSettled(writes), REPLY_WRITE_MS);

				for (const socket of connections) socket.destroy();
				await webClosed;

				// Entries close first: an entry may still need the open harness. The sandbox closes before the harness, so a
				// script that runs gets no outcome and continues after a restart.
				await askEventsClosed;
				await entries.close();
				await sandbox.close();
				await pushClosed;
				await sessionsClosed;
				await harness.close(context);
				await mcp.close();

				await envs.cleanup(context);
			} finally {
				rmSync(socketPath, { force: true });
				lock.close();
			}
		})();

		return closing;
	};

	const timer = setInterval(
		() => {
			// A connection with an open `answers` request alone does not keep the host running; a busy entry, such as one
			// that compresses the memory of the host agent, does, and so do a push reply in progress, a request in progress or
			// an open stream of the web server, and a served folder.
			const busy = () =>
				[...connections].some((socket) => !push.listens(socket)) ||
				push.delivering() ||
				entries.busy() ||
				web?.busy() === true;

			const idle = () => !busy() && Date.now() - lastActivity >= idleExitMs;

			if (checkingIdle || !idle()) return;
			checkingIdle = true;
			const seq = activitySeq;

			Promise.all([harness.inspect(context), servesFolders(harness)])
				.then(([{ tasks }, serves]) =>
					// An activity during the reads keeps the host running.
					seq === activitySeq && idle() && liveTasks(tasks) === 0 && !serves ? close() : undefined,
				)
				.catch(warn)
				.finally(() => (checkingIdle = false));
		},
		Math.min(IDLE_CHECK_MS, idleExitMs),
	);

	timer.unref();

	// An update of the harness or of an entry closes the host at once, and the next command that starts a host runs the
	// new code. The close does not wait for the turns: a call that runs ends as interrupted at the next start.
	const stopWatch = watchInstall([join(install, "package.json"), ...entries.files], (path) => {
		if (closing === undefined) process.stderr.write(`The host closes: ${path} changed\n`);
		void close();
	});

	// A store failure closes the harness; the host then closes too.
	const closed = harness.closed.then(() => close());

	return { closed, close };
}

/**
 * The request of a line from a client, checked against the protocol of the host, or against the schema of the entry
 * that serves its type (see `entryLine`).
 */
function parseLine(line: string, served: ReadonlyMap<string, EntryRequest>): Line {
	const request: unknown = JSON.parse(line);

	if (Value.Check(RequestLine, request)) return { kind: "core", request };

	if (!Value.Check(EntryLine, request)) throw new Error("Invalid request");

	return entryLine(request, served);
}

/** Whether `request` has a type that the host serves itself. */
function isCore(request: Request | EntryRequestLine): request is Request {
	return CORE_TYPES.has(request.type);
}

/**
 * Serves `request` in this process with `handleLine`: a request of a core type as is, since a typed request of a tool
 * needs no check of its schema, and a request of another type by the entry of its type, after the check of its schema,
 * as a line of the socket. A type that no loaded entry serves fails with `no loaded entry serves request type "<type>"`.
 * A watch needs a connection, and fails.
 */
function sendInProcess(
	request: Request | EntryRequestLine,
	handler: Base & { readonly signal: AbortSignal },
	served: ReadonlyMap<string, EntryRequest>,
): Promise<Replies[Request["type"]] | JsonValue> {
	return handleLine(isCore(request) ? { kind: "core", request } : entryLine(request, served), handler);
}

/** The entry that serves the request type `type`. It throws `no loaded entry serves request type "<type>"` without one. */
function servedEntry(type: string, served: ReadonlyMap<string, EntryRequest>): EntryRequest {
	const entry = served.get(type);

	if (entry === undefined) throw new Error(`no loaded entry serves request type "${type}"`);

	return entry;
}

/**
 * The line of `request`, of a type that the host does not serve, or that fails the protocol of the host. A line of a
 * type that an entry serves is checked against its schema. A line that fails names its request type, and the path and
 * the rule of the first field that is wrong. A line of a type that neither the host nor an entry serves fails with
 * `no loaded entry serves request type "<type>"`.
 */
function entryLine(request: EntryLine, served: ReadonlyMap<string, EntryRequest>): Extract<Line, { kind: "entry" }> {
	const { type } = request;

	// No entry serves a type that the host owns.
	if (CORE_TYPES.has(type)) throw new Error(`Invalid ${type} request: ${branchError(RequestLine.anyOf, request)}`);
	const entry = servedEntry(type, served);

	if (!Value.Check(entry.schema, request)) {
		throw new Error(`Invalid ${type} request: ${branchError(branches(entry.schema), request)}`);
	}

	return { kind: "entry", request, served: entry };
}

/** The branches of `schema`: those of a union, else the schema alone. */
function branches(schema: TSchema): readonly TSchema[] {
	return IsUnion(schema) ? schema.anyOf : [schema];
}

/**
 * The `<path>: <rule>` of the error of `request` against the branch of `schemas` that names the field: the branch of
 * the request's type, and of its action when a branch has it, with the fewest errors; on a tie, the first one wins.
 */
function branchError(schemas: readonly TSchema[], request: EntryLine): string {
	const all = schemas.map((schema) => ({ schema, errors: [...Value.Errors(schema, request)] }));
	const ofType = all.filter(({ errors }) => errors.every((error) => error.instancePath !== "/type"));
	const ofAction = ofType.filter(({ errors }) => errors.every((error) => error.instancePath !== "/action"));
	const candidates = ofAction.length > 0 ? ofAction : ofType;
	const [best] = candidates.sort((a, b) => a.errors.length - b.errors.length);
	const [error] = best?.errors ?? [];

	if (best === undefined || error === undefined) throw new Error(`Invalid ${request.type} request`);

	return requestError(best.schema, error);
}

/**
 * The `<path>: <rule>` of a request error from the `schema` of its request branch. The path has no leading slash. The
 * rule is `required` or `not allowed` for these keywords, else the description of the failing schema, else the
 * message of typebox.
 */
function requestError(schema: TSchema, error: TLocalizedValidationError): string {
	const path = error.instancePath.slice(1);

	if (error.keyword === "required") {
		const property = error.params.requiredProperties[0];

		return `${path === "" ? property : `${path}/${property}`}: required`;
	}

	if (error.keyword === "not") return `${path}: not allowed`;

	const failing: unknown = Pointer.Get(schema, error.schemaPath.slice(1));
	const description = Value.Check(Described, failing) ? failing.description : error.message;

	return `${path}: ${description}`;
}

/** A schema with a description. */
const Described = Type.Object({ description: Type.String() });

/** Pi's global setting that adds addresses to the addresses of the web server. */
const ListenSetting = Type.Object({ harnessListen: Type.Array(Type.String()) });

/**
 * The addresses of the web server besides `127.0.0.1`, which it always binds: each IP address of `harnessListen` in Pi's
 * global settings, once, without `127.0.0.1`. It warns and skips an entry that is not an IP address, and an unspecified
 * address such as `0.0.0.0` or `::`. It warns and ignores a `harnessListen` that is not a list of strings. It warns
 * when the settings have the old `harnessTailscale`, which does nothing.
 */
function webHosts(settings: SettingsManager, warn: (cause: unknown) => void): string[] {
	const global: object = settings.getGlobalSettings();

	if ("harnessTailscale" in global) {
		warn(
			'harnessTailscale does nothing, and the host does not run tailscale. To listen on the tailnet, set "harnessListen": ["<ip>"] in Pi\'s global settings.json, where <ip> is what tailscale ip -4 prints.',
		);
	}

	if (!("harnessListen" in global)) return [];

	if (!Value.Check(ListenSetting, global)) {
		warn("harnessListen is not a list of strings, and is ignored");

		return [];
	}

	const hosts = new Set<string>();

	for (const entry of global.harnessListen) {
		if (isIP(entry) === 0) warn(`harnessListen: ${entry} is not an IP address, and is skipped`);
		else if (unspecified(entry)) warn(`harnessListen: ${entry} is refused, because it listens on every address`);
		else if (entry !== LOOPBACK) hosts.add(entry);
	}

	return [...hosts];
}

/** Whether the IP address `address` is the unspecified address, `0.0.0.0` or `::`, in any form. */
function unspecified(address: string): boolean {
	const host = new URL(`http://${isIP(address) === 6 ? `[${address}]` : address}`).hostname;

	return host === "0.0.0.0" || host === "[::]" || host === "[::ffff:0:0]";
}

/** Waits for `promise`, or for `ms` at most. */
async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;

	await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
	clearTimeout(timer);
}

/** Pi's run settings from `settings`, read at every use, with `extensions` as the default selection. */
function piSettings(settings: SettingsManager, extensions: readonly Extension[]): HarnessSettings {
	return {
		extensions,
		get stream() {
			const provider = settings.getProviderRetrySettings();
			const idle = settings.getHttpIdleTimeoutMs();

			const stream = {
				timeoutMs: provider.timeoutMs ?? (idle === 0 ? 2147483647 : idle),
				maxRetryDelayMs: provider.maxRetryDelayMs,
			};

			return provider.maxRetries === undefined ? stream : { ...stream, maxRetries: provider.maxRetries };
		},
		get retry() {
			return settings.getRetrySettings();
		},
		get compaction() {
			return settings.getCompactionSettings();
		},
	};
}

/**
 * The tasks that keep the host running. A blocked task, such as one of an entry that is no longer installed, never runs
 * again in this host, and neither does a task that waits only on such tasks.
 */
function liveTasks(tasks: HarnessInspection["tasks"]): number {
	const dead = new Set<number>(tasks.filter((task) => task.state.kind === "blocked").map((task) => task.record.id));

	for (let grown = true; grown;) {
		grown = false;

		for (const task of tasks) {
			const { state } = task;

			if (dead.has(task.record.id) || state.kind !== "waiting" || !state.on.every((id) => dead.has(id))) continue;
			dead.add(task.record.id);
			grown = true;
		}
	}

	return tasks.length - dead.size;
}
