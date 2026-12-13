import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { McpServer } from "../src/host/mcp-server.ts";
import { type Host, runHost } from "../src/host/run.ts";
import { MAIN_HOST, hostDir } from "../src/protocol/hosts.ts";
import { models, root, setUp, tearDown, until } from "./helpers.ts";
import { Fixture, runScript } from "./mcp-fixture.ts";

// The gated server has a host of its own: a script that waits for all servers would otherwise wait on its gate.
const slowGate = Promise.withResolvers<void>();
const slow = new Fixture(undefined, slowGate.promise);
let host: Host | undefined;

beforeAll(async () => {
	await setUp();
	const mcpServers = { slow: { url: await slow.listen() } };

	await writeFile(join(root, "agent", "mcp.json"), JSON.stringify({ mcpServers }));
	host = await runHost({ host: MAIN_HOST, cwd: hostDir(MAIN_HOST), models });
});

afterAll(async () => {
	slowGate.resolve();
	await host?.close();
	slow.server.close();
	await tearDown();
});

describe("the MCP servers that still connect", { timeout: 30_000 }, () => {
	it("makes a script that calls api() wait for the servers that still connect", async () => {
		const ready = vi.spyOn(McpServer.prototype, "ready");
		const result = runScript("Api discovery", 'return await api("x");');

		try {
			await until(() => ready.mock.contexts.some((server) => server instanceof McpServer && server.name === "slow"));
		} finally {
			slowGate.resolve();
			ready.mockRestore();
		}

		expect(await result).toContain('MCP server "slow" connected while the script started. Run the script again.');
	});
});
