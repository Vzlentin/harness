import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { McpServer } from "../src/host/mcp-server.ts";
import { type Host, runHost } from "../src/host/run.ts";
import { MAIN_HOST, hostDir } from "../src/protocol/hosts.ts";
import { models, requests, root, setUp, tearDown, until } from "./helpers.ts";
import { Fixture, runScript } from "./mcp-fixture.ts";

const ECHO_SCRIPT = 'const r = await tools.mcp__fixture__echo({ text: "hi" }); return r.content[0].text;';
const SECURE_SCRIPT = 'const r = await tools.mcp__secure__echo({ text: "in" }); return r.content[0].text;';

const open = new Fixture();
const secure = new Fixture("token-1");
const warnings: string[] = [];
let secureUrl: string;
let host: Host | undefined;

beforeAll(async () => {
	await setUp();
	const url = await open.listen();
	secureUrl = await secure.listen();

	const mcpServers = {
		fixture: { url, description: "Echoes text" },
		secure: { url: secureUrl },
		resolved: { url, headers: { "X-Token": "${TOKEN}" } },
	};

	await writeFile(join(root, "agent", "mcp.json"), JSON.stringify({ mcpServers }));
	const write = process.stderr.write.bind(process.stderr);

	vi.spyOn(process.stderr, "write").mockImplementation((chunk, ...rest) => {
		warnings.push(String(chunk));

		// SAFETY: the rest of the arguments of a write, given on as they came.
		return write(chunk, ...(rest as []));
	});

	host = await runHost({ host: MAIN_HOST, cwd: hostDir(MAIN_HOST), models });
	await until(() => open.listed > 0 && warnings.some((line) => line.includes('"secure" requires sign-in')));
});

afterAll(async () => {
	await host?.close();
	vi.restoreAllMocks();
	open.server.close();
	secure.server.close();
	await tearDown();
});

describe("the MCP tools of hosted conversations", { timeout: 30_000 }, () => {
	it("lets a codemode script call a tool of a server in Pi's mcp.json", async () => {
		expect(await runScript("Echo", ECHO_SCRIPT)).toContain("echo: hi");
	});

	it("does not offer MCP tools to the model, and lists their servers as codemode namespaces", async () => {
		await runScript("Declarations", "return 1;");
		const seen = requests.get("Task:\nDeclarations");

		expect(seen?.tools).toContain("codemode");
		expect(seen?.tools.some((name) => name.startsWith("mcp__"))).toBe(false);
		expect(seen?.system).toContain("- mcp__fixture: Echoes text");
	});

	it("gives each server a codemode namespace with its description and its tools", async () => {
		const found = await runScript("Namespace", 'return JSON.stringify(await describeNamespace("mcp__fixture"));');

		expect(found).toContain('"description":"Echoes text"');
		expect(found).toContain("mcp__fixture__echo");
	});

	it("refuses a server whose config uses a value that Pi resolves", () => {
		expect(warnings.join("")).toContain(
			'server "resolved": headers "X-Token" uses ${VAR}, $VAR or !command, which the harness host does not resolve',
		);
	});

	it("gives Pi's sign-in message, and uses the tokens that Pi saves in mcp-auth.json", async () => {
		expect(await runScript("Sign-in needed", SECURE_SCRIPT)).toContain(
			'MCP server "secure" requires sign-in. Run /mcp to sign in.',
		);

		const state = { serverUrl: secureUrl, tokens: { access_token: "token-1", token_type: "Bearer" } };
		await writeFile(join(root, "agent", "mcp-auth.json"), JSON.stringify({ [`mcp__secure|${secureUrl}`]: state }));

		expect(await runScript("Signed in", SECURE_SCRIPT)).toContain(
			'MCP server "secure" connected while the script started. Run the script again.',
		);
		expect(await runScript("Again", SECURE_SCRIPT)).toContain("echo: in");
		expect(secure.authorizations).toContain("Bearer token-1");
	});

	it("warns once for a repeated connection problem, and again after a new problem or a reconnect", async () => {
		const fixture = new Fixture();
		const url = await fixture.listen();
		const warned: unknown[] = [];
		let changes = 0;

		const server = new McpServer(
			{
				name: "flaky",
				config: { url, headers: { Authorization: "Bearer x" } },
				exposure: "codemode",
				toolExposure: {},
				authProvider: undefined,
			},
			{
				cwd: root,
				agentDir: join(root, "agent"),
				models,
				warn: (cause) => warned.push(cause),
				onChange: () => changes++,
			},
		);

		const attempt = () => server.client().catch(() => undefined);

		try {
			fixture.failure = { status: 400, body: "bad request" };

			for (let count = 0; count < 3; count++) await attempt();

			expect(warned).toHaveLength(1);
			expect(changes).toBe(3);

			fixture.failure = { status: 400, body: "other problem" };
			await attempt();

			expect(warned).toHaveLength(2);

			fixture.failure = undefined;
			const client = await server.client();

			expect(server.state).toBe("connected");
			expect(warned).toHaveLength(2);

			await client.close();
			fixture.failure = { status: 400, body: "bad request" };
			await attempt();

			expect(warned).toHaveLength(3);
			expect(String(warned[2])).toBe(String(warned[0]));
		} finally {
			await server.close();
			fixture.server.close();
		}
	});
});
