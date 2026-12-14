import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { type IncomingHttpHeaders, IncomingMessage, request as httpRequest, Server, ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { connect, request } from "../src/client/client.ts";
import type { EntryOptions } from "../src/host/entries.ts";
import { listenAll } from "../src/host/http.ts";
import { type Host, runHost } from "../src/host/run.ts";
import { SESSION_END_MS } from "../src/host/sessions.ts";
import { setEntry } from "../src/protocol/entries.ts";
import { statePaths } from "../src/protocol/paths.ts";
import {
	called,
	cli,
	createHost,
	models,
	root,
	send,
	setSettings,
	setUp,
	spawnWithId,
	startHost,
	tearDown,
	type TestSettings,
	until,
} from "./helpers.ts";

const INDEX = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>demo</title>
</head>
<body>
<p>demo</p>
</body>
</html>
`;

/** The fixture entry, whose task opens a library conversation that is not a child. */
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "tasks");

/** The handles that the label entry of the tests shares with them, through `globalThis`, since it runs in this process. */
type Shared = { handles?: Pick<EntryOptions, "unserve"> };

const shared: Shared = {};

/** The unserve handle of the label entry, or an error when the entry did not load. */
function unserveHandle(): EntryOptions["unserve"] {
	if (shared.handles === undefined) throw new Error("the labels entry did not load");

	return shared.handles.unserve;
}

Object.assign(globalThis, { harnessWebLabels: shared });

/** The label entry of the tests: it checks the label kind `parley`, and refuses `parley:no`. */
const LABELS_ENTRY = `export default function labelsEntry(handles) {
	globalThis.harnessWebLabels.handles = handles;
	return {
		extensions: [],
		labels: [
			{
				kind: "parley",
				check: async (label) => {
					if (label === "parley:no") throw new Error("The fixture refuses parley:no");
				},
			},
		],
		close: async () => {},
	};
}
`;

let host: Host | undefined;

/** The child whose conversation serves the folder of the tests, by handle and conversation ID. */
let child = { handle: "", id: "" };

/** The folder of the tests, its link, and the origin of the web server. */
let folder = "";
let link = "";
let origin = "";

beforeAll(async () => {
	await setUp();
	setEntry("fixture", join(FIXTURE, "ask.ts"));
	const labelsModule = join(root, "labels-entry.mjs");
	await writeFile(labelsModule, LABELS_ENTRY);
	setEntry("labels", labelsModule);
	await setSettings(SETTINGS);
	host = await startHost();
	child = await spawnWithId("pi-web");
	folder = await mkdtemp(join(root, "site-"));
	await writeFile(join(folder, "index.html"), INDEX);
	await writeFile(join(folder, "data.bin"), Buffer.from([0xff, 0x00, 0xfe]));
	await writeFile(join(folder, ".hidden"), "hidden");
	await mkdir(join(folder, "sub"));
	await writeFile(join(folder, "sub", "page.html"), "<p>no head</p>");
	await writeFile(join(root, "secret.txt"), "secret");
	await symlink(join(root, "secret.txt"), join(folder, "out.txt"));
	await symlink(join(folder, "data.bin"), join(folder, "in.bin"));
	const { urls } = await send({ type: "serve", caller: child.id, dir: folder });
	expect(urls).toHaveLength(1);
	link = urls[0] ?? "";
	origin = new URL(link).origin;
}, 30_000);

afterAll(async () => {
	await host?.close();
	await tearDown();
});

/** A new folder `name` in a new temporary folder, with an `index.html`. */
async function siteFolder(name: string): Promise<string> {
	const dir = join(await mkdtemp(join(root, "sites-")), name);
	await mkdir(dir);
	await writeFile(join(dir, "index.html"), INDEX);

	return dir;
}

/** The status of the page of the folder `name` of the child of the tests. */
async function pageStatus(name: string): Promise<number | undefined> {
	return (await rawRequest(`/${child.id}/${name}/`)).status;
}

/** The status, the headers and the body of a request to the web server, with the path as it is and the `Host` header `host`. */
function rawRequest(
	path: string,
	options: { readonly host?: string; readonly method?: string; readonly body?: string } = {},
): Promise<{ readonly status: number | undefined; readonly headers: IncomingHttpHeaders; readonly body: Buffer }> {
	const url = new URL(origin);

	return new Promise((resolve, reject) => {
		const headers = { host: options.host ?? url.host, "content-type": "application/json" };

		const req = httpRequest(
			{ hostname: url.hostname, port: url.port, path, method: options.method ?? "GET", headers },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.once("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
			},
		);

		req.once("error", reject);
		req.end(options.body);
	});
}

/** The reply of a Send: whether the key was there, or the error. */
const SendReply = Type.Object({
	ok: Type.Optional(Type.Boolean()),
	repeated: Type.Optional(Type.Boolean()),
	error: Type.Optional(Type.String()),
});

/** The `window` of the page script, with the call that it defines. */
type PageWindow = { sendPrompt?: (text: string) => Promise<void> };

/** Posts a Send of `message` with `key` to the folder of the tests, and gives the reply. */
async function sendPost(message: string, key: string): Promise<Static<typeof SendReply>> {
	const reply = await fetch(link, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ message, key }),
	});

	return Value.Parse(SendReply, await reply.json());
}

/** The first frame of the stream of the query `query`. */
async function firstFrame(query: string): Promise<{ status: { kind: string }; child?: { handle: string } }> {
	const abort = new AbortController();
	const reply = await fetch(`${origin}/api/inspect/stream?${query}`, { signal: abort.signal });
	const reader = reply.body?.getReader();
	let text = "";

	try {
		while (reader !== undefined && !text.includes("\n\n")) {
			const { value, done } = await reader.read();

			if (done) break;
			text += Buffer.from(value).toString("utf8");
		}
	} finally {
		abort.abort();
	}

	return JSON.parse(/^data: (.*)\n\n/.exec(text)?.[1] ?? "null");
}

describe("listenAll", () => {
	it("skips an address that does not bind, and starts no timer", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
		const warnings: unknown[] = [];

		try {
			const listening = await listenAll(
				["192.0.2.1"],
				0,
				(_req, res) => res.end("up"),
				(cause) => warnings.push(cause),
			);

			try {
				expect(listening.bound.map(({ host }) => host)).toEqual(["127.0.0.1"]);
				expect(String(warnings[0])).toContain("192.0.2.1");
				expect(vi.getTimerCount()).toBe(0);
				vi.useRealTimers();
				expect(await (await fetch(`http://127.0.0.1:${listening.port}/`)).text()).toBe("up");
			} finally {
				await Promise.all(listening.bound.map(({ server }) => new Promise((resolve) => server.close(resolve))));
			}
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("the web server of the host", { timeout: 30_000 }, () => {
	it("gives the links of a folder on the port that web.json keeps", () => {
		const { port } = JSON.parse(readFileSync(join(statePaths("main").dir, "web.json"), "utf8"));
		expect(link).toBe(`http://127.0.0.1:${port}/${child.id}/${basename(folder)}/`);
	});

	it("serves the files of a folder as they are now, and adds the Send script to an HTML file with a head", async () => {
		const path = new URL(link).pathname;
		const index = (await rawRequest(path)).body.toString("utf8");
		expect(index).toContain("window.sendPrompt");
		expect(index.replace(/<script>[\s\S]*<\/script>\n/, "")).toBe(INDEX);
		expect((await rawRequest(`${path}sub/page.html`)).body.toString("utf8")).toBe("<p>no head</p>");
		expect((await rawRequest(`${path}data.bin`)).body).toEqual(Buffer.from([0xff, 0x00, 0xfe]));
		expect((await rawRequest(`${path}in.bin`)).body).toEqual(Buffer.from([0xff, 0x00, 0xfe]));
		await writeFile(join(folder, "data.bin"), "changed");
		expect((await rawRequest(`${path}data.bin`)).body.toString("utf8")).toBe("changed");
	});

	it("refuses a hidden name, a way out of the folder, a folder, an unknown folder, and a DNS Host header", async () => {
		const path = new URL(link).pathname;

		for (const each of [".hidden", "out.txt", "sub", "..%2Fsecret.txt", "sub/..%2F..%2Fsecret.txt", "missing"]) {
			expect((await rawRequest(`${path}${each}`)).status, each).toBe(404);
		}

		expect((await rawRequest(`/${child.id}/unknown/index.html`)).status).toBe(404);
		expect((await rawRequest(path, { host: "evil.example" })).status).toBe(403);
		expect((await rawRequest("/assets/inspect.js", { host: "evil.example" })).status).toBe(403);
	});

	it("sends the text of a Send to the hosted child once for each key", async () => {
		expect(await sendPost("Web send", "k1")).toEqual({ ok: true, repeated: false });
		await until(() => called("Web send") === 1);
		expect(await sendPost("Web send", "k1")).toEqual({ ok: true, repeated: true });
		expect(await sendPost("  ", "k3")).toMatchObject({ error: "The message is empty" });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(called("Web send")).toBe(1);
	});

	it("sends the message of the input route to the child, and refuses a body that is not valid", async () => {
		const input = (body: Record<string, string>) =>
			rawRequest("/api/inspect/input", { method: "POST", body: JSON.stringify(body) });

		const sent = await input({ host: "main", handle: child.handle, message: "Input prompt" });
		expect(JSON.parse(sent.body.toString("utf8"))).toEqual({ ok: true });
		await until(() => called("Input prompt") === 1);

		const refusals: [Record<string, string>, string][] = [
			[{ host: "main", handle: child.handle, message: " " }, "The message is empty"],
			[
				{ host: "main", handle: child.handle, conversation: child.id, message: "Hi" },
				"Give handle or conversation, not both",
			],
			[{ host: "other", handle: child.handle, message: "Hi" }, "This host is main, not other"],
		];

		for (const [body, error] of refusals) {
			const reply = await input(body);
			expect(reply.status, error).toBe(400);
			expect(JSON.parse(reply.body.toString("utf8"))).toEqual({ error });
		}
	});

	it("aborts with the abort route and does not send a message of its body", async () => {
		const body = JSON.stringify({ host: "main", handle: child.handle, message: "Abort prompt" });
		const reply = await rawRequest("/api/inspect/abort", { method: "POST", body });
		expect(JSON.parse(reply.body.toString("utf8"))).toEqual({ ok: true });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(called("Abort prompt")).toBe(0);
	});

	it("keeps the key of a text in the page script, which shows already sent for a repeat", async () => {
		const index = (await rawRequest(new URL(link).pathname)).body.toString("utf8");
		const code = /<script>([\s\S]*)<\/script>/.exec(index)?.[1] ?? "";
		const body: { className: string; textContent: string }[] = [];
		const window: PageWindow = {};

		const document = {
			createElement: () => {
				const element = {
					className: "",
					style: {},
					textContent: "",
					remove: () => body.splice(body.indexOf(element), 1),
				};

				return element;
			},
			body: { append: (element: { className: string; textContent: string }) => body.push(element) },
		};

		const globals = {
			window,
			document,
			crypto,
			setTimeout,
			fetch: (path: string, init: RequestInit) => fetch(new URL(path, origin), init),
		};

		runInNewContext(code, globals);
		const line = () => body.find((element) => element.className === "harness-send")?.textContent;
		await window.sendPrompt?.("Page send");
		expect(line()).toBe("sent \u2713");
		await window.sendPrompt?.("Page send");
		expect(line()).toBe("already sent \u2713");
		await until(() => called("Page send") === 1);
	});

	it("gives a Pi session the text of a Send in the reply of its answers request", async () => {
		const session = "pi-web-session";
		const client = await connect({ start: false });

		if (client === undefined) throw new Error("no host");

		try {
			const pending = client.request({ type: "answers", caller: session });

			// The host knows the session once it opened its request.
			const { urls } = await vi.waitFor(() => send({ type: "serve", caller: session, dir: folder }), {
				timeout: 10_000,
			});

			const reply = await fetch(urls[0] ?? "", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ message: "To the session", key: "k2" }),
			});

			expect(await reply.json()).toEqual({ ok: true, repeated: false });
			expect(await pending).toEqual([{ source: "entry", key: "k2", text: "To the session" }]);
			// The next line on the socket acks the reply, so the host settles its delivery.
			await client.request({ type: "busy", caller: session, busy: false });
		} finally {
			client.close();
		}
	});

	it("streams the host agent and a child, and serves the page of each conversation", async () => {
		expect(await firstFrame("host=main")).toMatchObject({ status: { kind: "open" }, child: { handle: "agent" } });
		expect(await firstFrame(`host=main&handle=${child.handle}`)).toMatchObject({
			status: { kind: "open" },
			child: { handle: child.handle },
		});
		expect((await rawRequest("/api/inspect/stream?host=other")).status).toBe(400);
		expect((await rawRequest(`/${ROOT_CONVERSATION_ID}/`)).body.toString("utf8")).toContain('{"host":"main"}');
		expect((await rawRequest(`/${child.id}/`)).body.toString("utf8")).toContain(
			`{"host":"main","handle":"${child.handle}"}`,
		);
		expect((await rawRequest("/unknown/")).status).toBe(404);
	});

	it("serves the page of a library conversation that is not a child", async () => {
		const idFile = join(root, "web-task.ids.json");
		const input = { cwd: root, prompt: "Web task", idFile };
		await request({ type: "start", kind: "fixture.ask", key: "web-task", input }, { start: false });
		await until(() => called("Web task") === 1);
		const ids: { child: string } = JSON.parse(await readFile(idFile, "utf8"));
		const page = (await rawRequest(`/${ids.child}/`)).body.toString("utf8");
		expect(page).toContain(`{"host":"main","conversation":"${ids.child}"}`);
	});

	it("prints the links with harness serve, and refuses a caller that is not of the host", async () => {
		expect(await cli(["serve", folder], { PI_SESSION_ID: child.id })).toEqual({
			code: 0,
			stdout: `${link}\n`,
			stderr: "",
		});
		expect((await cli(["serve", folder], { PI_SESSION_ID: "stranger" })).stderr).toBe(
			"stranger is not a conversation or a Pi session of the host\n",
		);
	});

	it("refuses harness serve from a plain terminal, and records no folder of cli", async () => {
		const result = await cli(["serve", folder]);
		expect(result.stderr).toBe("cli is not a conversation or a Pi session of the host\n");
		expect(result.code).not.toBe(0);
		expect((await rawRequest(`/cli/${basename(folder)}/`)).status).toBe(404);
	});

	it("unserves the folders of a child that a stop request ends, and keeps those of other callers", async () => {
		const stopped = await spawnWithId("pi-web-stop");
		const dir = await siteFolder("stopped-child");
		await send({ type: "serve", caller: stopped.id, dir });
		expect((await rawRequest(`/${stopped.id}/stopped-child/`)).status).toBe(200);

		await send({ type: "stop", caller: "pi-web-stop", handle: stopped.handle });
		expect((await rawRequest(`/${stopped.id}/stopped-child/`)).status).toBe(404);
		expect(await pageStatus(basename(folder))).toBe(200);
	});

	it("unserves the folders of a child when its spawner ends", async () => {
		const spawner = await spawnWithId("pi-web-spawner");
		const nested = await spawnWithId(spawner.id);
		const dir = await siteFolder("nested-child");
		await send({ type: "serve", caller: nested.id, dir });
		expect((await rawRequest(`/${nested.id}/nested-child/`)).status).toBe(200);

		await send({ type: "stop", caller: "pi-web-spawner", handle: spawner.handle });
		expect((await rawRequest(`/${nested.id}/nested-child/`)).status).toBe(404);
		expect(await pageStatus(basename(folder))).toBe(200);
	});

	it("refuses a label that the entry refuses, and a serves line that is not a parley", async () => {
		const kept = await siteFolder("kept");
		await send({ type: "serve", caller: child.id, dir: kept });
		await expect(send({ type: "serve", caller: child.id, dir: kept, serves: { parley: "no" } })).rejects.toThrow(
			"The fixture refuses parley:no",
		);
		// The request type refuses this line, so it goes through JSON.
		const item = JSON.parse(JSON.stringify({ type: "serve", caller: child.id, dir: kept, serves: { item: 1 } }));
		await expect(send(item)).rejects.toThrow("Invalid serve request: serves");
		expect(await pageStatus("kept")).toBe(200);
	});

	it("serves a folder with a parley label, and stops only the folders of that label", async () => {
		const labelled = await siteFolder("labelled");
		const { urls } = await send({ type: "serve", caller: child.id, dir: labelled, serves: { parley: "web-page" } });
		expect(urls.map((url) => new URL(url).pathname)).toEqual([`/${child.id}/labelled/`]);
		expect(await pageStatus("labelled")).toBe(200);
		const other = await siteFolder("other");
		await send({ type: "serve", caller: child.id, dir: other, serves: { parley: "other" } });
		const plain = await siteFolder("plain");
		await send({ type: "serve", caller: child.id, dir: plain });

		await unserveHandle()(["parley:web-page"]);
		expect(await pageStatus("labelled")).toBe(404);
		expect(await pageStatus("other")).toBe(200);
		expect(await pageStatus("plain")).toBe(200);
		expect((await rawRequest(new URL(link).pathname)).status).toBe(200);
	});

	it("serves a folder with harness serve --parley", async () => {
		const page = await siteFolder("cli-page");
		const env = { PI_SESSION_ID: child.id };
		const served = await cli(["serve", "--parley", "cli-page", page], env);
		expect(served).toMatchObject({ code: 0, stderr: "" });
		expect(new URL(served.stdout.trim()).pathname).toBe(`/${child.id}/cli-page/`);
		expect((await cli(["serve", "--parley", "no", page], env)).stderr).toBe("The fixture refuses parley:no\n");

		await unserveHandle()(["parley:cli-page"]);
		expect(await pageStatus("cli-page")).toBe(404);
	});

	it("stops the serve of a folder with harness serve --stop, also of a folder that no longer exists", async () => {
		const env = { PI_SESSION_ID: child.id };
		const stopped = await siteFolder("stopped");
		await send({ type: "serve", caller: child.id, dir: stopped });
		await expect(send({ type: "unserve", caller: "stranger", dir: stopped })).rejects.toThrow(`Not served: ${stopped}`);
		expect(await pageStatus("stopped")).toBe(200);

		expect(await cli(["serve", "--stop", stopped], env)).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(await pageStatus("stopped")).toBe(404);
		expect((await cli(["serve", "--stop", stopped], env)).stderr).toBe(`Not served: ${stopped}\n`);

		const removed = await siteFolder("removed");
		await send({ type: "serve", caller: child.id, dir: removed });
		await rm(removed, { recursive: true });
		expect(await cli(["serve", "--stop", removed], env)).toEqual({ code: 0, stdout: "", stderr: "" });
		await expect(send({ type: "unserve", caller: child.id, dir: removed })).rejects.toThrow(`Not served: ${removed}`);
	});

	it("refuses an option as the folder of harness serve, and serves a folder that starts with - given as a path", async () => {
		const dashed = await siteFolder("-h");
		const cwd = dirname(dashed);
		const env = { PI_SESSION_ID: child.id };

		for (const args of [
			["serve", "-h"],
			["serve", "--help"],
			["serve", "--parley", "dash", "-h"],
			["serve", "--stop", "-h"],
		]) {
			const refused = await cli(args, env, cwd);
			expect(refused).toMatchObject({ code: 1, stdout: "" });
			expect(refused.stderr).toMatch(/^Usage:/);
			expect(refused.stderr).toContain("harness serve [--parley <slug>] <folder>");
		}

		expect(await pageStatus("-h")).toBe(404);

		const served = await cli(["serve", "./-h"], env, cwd);
		expect(served).toMatchObject({ code: 0, stderr: "" });
		expect(new URL(served.stdout.trim()).pathname).toBe(`/${child.id}/-h/`);
		expect(await pageStatus("-h")).toBe(200);
		expect(await cli(["serve", "--stop", "./-h"], env, cwd)).toMatchObject({ code: 0 });
		expect(await pageStatus("-h")).toBe(404);
	});

	it("listens on the same port after a restart", async () => {
		await host?.close();
		host = await startHost();
		expect((await rawRequest(new URL(link).pathname)).status).toBe(200);
	});

	it("sets nosniff on a page, a 403 and a 404", async () => {
		const path = new URL(link).pathname;

		for (const reply of [
			await rawRequest(path),
			await rawRequest(path, { host: "evil.example" }),
			await rawRequest(`${path}missing`),
		]) {
			expect(reply.headers["x-content-type-options"]).toBe("nosniff");
		}

		expect((await rawRequest(path, { host: "evil.example" })).status).toBe(403);
		expect((await rawRequest(`${path}missing`)).status).toBe(404);
	});
});

/** The settings of the tests of this file. */
const SETTINGS = { defaultProvider: "faux", defaultModel: "faux-1", packages: [FIXTURE] } as const;

/** Restarts the host with `settings` added to the settings of the tests, and gives the warnings it wrote and the links of the folder. */
async function restartWith(settings: TestSettings): Promise<{ warnings: string; urls: readonly string[] }> {
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	let warnings = "";

	try {
		await host?.close();
		await setSettings({ ...SETTINGS, ...settings });
		host = await startHost();
	} finally {
		warnings = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
		stderr.mockRestore();
	}

	const { urls } = await send({ type: "serve", caller: child.id, dir: folder });

	return { warnings, urls };
}

/** The port that `web.json` keeps. */
function savedPort(): number {
	return JSON.parse(readFileSync(join(statePaths("main").dir, "web.json"), "utf8")).port;
}

describe("the addresses of the web server", { timeout: 30_000 }, () => {
	afterAll(async () => {
		await restartWith({});
	});

	it("listens on each address of harnessListen too", async () => {
		const { urls } = await restartWith({ harnessListen: ["127.0.0.2"] });
		const port = savedPort();
		const path = new URL(link).pathname;
		expect(urls).toEqual([`http://127.0.0.1:${port}${path}`, `http://127.0.0.2:${port}${path}`]);

		for (const url of urls) expect((await fetch(url)).status, url).toBe(200);
	});

	it("skips an address that does not bind with a warning, and keeps the saved port", async () => {
		const port = savedPort();
		const { warnings, urls } = await restartWith({ harnessListen: ["192.0.2.1"] });
		expect(warnings).toMatch(/warning: .*192\.0\.2\.1/);
		expect(urls).toEqual([`http://127.0.0.1:${port}${new URL(link).pathname}`]);
		expect((await fetch(urls[0] ?? "")).status).toBe(200);
		expect(savedPort()).toBe(port);
	});

	it("refuses the unspecified addresses, and listens on 127.0.0.1 alone", async () => {
		const { warnings, urls } = await restartWith({ harnessListen: ["0.0.0.0", "::", "0:0:0:0:0:0:0:0", "host"] });
		expect(warnings).toContain("warning: harnessListen: 0.0.0.0 is refused");
		expect(warnings).toContain("warning: harnessListen: :: is refused");
		expect(warnings).toContain("warning: harnessListen: 0:0:0:0:0:0:0:0 is refused");
		expect(warnings).toContain("warning: harnessListen: host is not an IP address");
		expect(urls).toHaveLength(1);
		expect(new URL(urls[0] ?? "").hostname).toBe("127.0.0.1");
	});

	it("warns about harnessTailscale and does not run tailscale", async () => {
		const before = process.env.PATH;
		const bin = await mkdtemp(join(root, "bin-"));
		const marker = join(root, "tailscale-ran");
		await writeFile(join(bin, "tailscale"), `#!/bin/sh\ntouch ${marker}\necho 100.64.0.7\n`);
		await chmod(join(bin, "tailscale"), 0o755);
		process.env.PATH = `${bin}:${before}`;

		try {
			const { warnings, urls } = await restartWith({ harnessTailscale: true });
			expect(warnings).toContain('"harnessListen": ["<ip>"]');
			expect(warnings).toContain("tailscale ip -4");
			expect(urls).toHaveLength(1);
			await expect(access(marker)).rejects.toThrow();
		} finally {
			process.env.PATH = before;
		}
	});

	it("warns about a harnessListen that is not a list of strings, and ignores it", async () => {
		const { warnings, urls } = await restartWith({ harnessListen: "127.0.0.2" });
		expect(warnings).toContain("warning: harnessListen is not a list of strings");
		expect(urls).toHaveLength(1);
	});
});

/**
 * Runs the new host `name` in this process with the idle time `idleExitMs` and the session end time `sessionEndMs`, and
 * gives it with a flag of its close. The labels entry of the new host sets its own handles, so the handles of the main
 * host go back in `shared`.
 */
async function idleHost(name: string, idleExitMs: number, sessionEndMs = SESSION_END_MS) {
	const dir = await createHost(name);
	const { handles } = shared;
	const idle = await runHost({ host: name, cwd: dir, models, idleExitMs, sessionEndMs });

	if (handles !== undefined) shared.handles = handles;

	if (idle === undefined) throw new Error("no host");
	const state = { host: idle, closedAt: 0 };
	void idle.closed.then(() => (state.closedAt = Date.now()));

	return state;
}

/** The origin of the web server of the host `name`, from its `web.json`. */
function webOrigin(name: string): string {
	const { port } = JSON.parse(readFileSync(join(statePaths(name).dir, "web.json"), "utf8"));

	return `http://127.0.0.1:${port}`;
}

describe("the idle exit with the web server", { timeout: 30_000 }, () => {
	it("keeps the host running after a request that comes while it checks whether it is idle", async () => {
		const idleExitMs = 300;
		const open = Harness.open.bind(Harness);
		const held = Promise.withResolvers<void>();
		let holding = false;
		let armed = false;

		const opened = vi.spyOn(Harness, "open").mockImplementationOnce(async (...args) => {
			const harness = await open(...args);
			const inspect = harness.inspect.bind(harness);

			vi.spyOn(harness, "inspect").mockImplementation(async (inspectContext) => {
				if (armed && !holding) {
					holding = true;
					await held.promise;
				}

				return inspect(inspectContext);
			});

			return harness;
		});

		let state: Awaited<ReturnType<typeof idleHost>> | undefined;

		try {
			state = await idleHost("web-race", idleExitMs);
			armed = true;
			await until(() => holding);
			const requestedAt = Date.now();
			expect((await fetch(`${webOrigin("web-race")}/assets/inspect.css`)).status).toBe(200);
			held.resolve();
			const running = state;
			await vi.waitFor(() => expect(running.closedAt).toBeGreaterThan(0), { timeout: 10_000 });
			expect(running.closedAt).toBeGreaterThanOrEqual(requestedAt + idleExitMs);
		} finally {
			held.resolve();
			opened.mockRestore();
			await state?.host.close();
		}
	});

	it("exits when idle after a stream whose response closed before the stream route", async () => {
		const emitted = vi.spyOn(Server.prototype, "emit").mockImplementation(function (this: Server, event, ...args) {
			const handled = EventEmitter.prototype.emit.call(this, event, ...args);
			const [req, res] = args;

			if (
				event === "request" &&
				req instanceof IncomingMessage &&
				res instanceof ServerResponse &&
				req.url?.startsWith("/api/inspect/stream")
			) {
				// The route waits for its first await: the response ends, and emits its close, before it reaches the stream.
				res.end();
			}

			return handled;
		});

		const state = await idleHost("web-stream", 300);

		try {
			await fetch(`${webOrigin("web-stream")}/api/inspect/stream?host=web-stream`);
			await vi.waitFor(() => expect(state.closedAt).toBeGreaterThan(0), { timeout: 10_000 });
		} finally {
			emitted.mockRestore();
			await state.host.close();
		}
	});

	it("keeps the host running while it serves a folder, and exits once the folder is unserved", async () => {
		const state = await idleHost("web-folder", 100);
		const dir = await siteFolder("kept");

		try {
			await send({ type: "serve", caller: String(ROOT_CONVERSATION_ID), dir }, "web-folder");
			await new Promise((resolve) => setTimeout(resolve, 600));
			expect(state.closedAt).toBe(0);
			await send({ type: "unserve", caller: String(ROOT_CONVERSATION_ID), dir }, "web-folder");
			await vi.waitFor(() => expect(state.closedAt).toBeGreaterThan(0), { timeout: 10_000 });
		} finally {
			await state.host.close();
		}
	});

	it("exits once the Pi session that served the last folder ends", async () => {
		const state = await idleHost("web-session-end", 100, 300);
		const dir = await siteFolder("session-kept");
		const session = "web-ending-session";
		const client = await connect({ start: false, host: "web-session-end" });

		try {
			if (client === undefined) throw new Error("no host");
			void client.request({ type: "answers", caller: session }).catch(() => {});
			await vi.waitFor(() => send({ type: "serve", caller: session, dir }, "web-session-end"), { timeout: 10_000 });
			client.close();
			await vi.waitFor(() => expect(state.closedAt).toBeGreaterThan(0), { timeout: 10_000 });
		} finally {
			client?.close();
			await state.host.close();
		}
	});
});
