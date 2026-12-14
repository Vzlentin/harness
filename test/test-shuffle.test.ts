import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { McpServer } from "../src/host/mcp-server.ts";
import { type Host, runHost } from "../src/host/run.ts";
import { MAIN_HOST, hostDir } from "../src/protocol/hosts.ts";
import config from "../vite.config.ts";
import { models, root, setUp, tearDown, until } from "./helpers.ts";
import { Fixture, runScript } from "./mcp-fixture.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VP = join(ROOT, "node_modules", "vite-plus", "bin", "vp");
const TEST_FILE = "test/test-shuffle.test.ts";

/** Set in the nested test run: it runs only the planted order-dependent suite. */
const PLANTED = "HARNESS_TEST_SHUFFLE_PLANTED";
const planted = process.env[PLANTED] !== undefined;

/** A seed that runs the namespace test of the planted suite before its `api()` test. */
const REVERSING_SEED = "3";

/** The status and the output of `vp test --run <args> <file>`. */
function vpTest(args: readonly string[], file: string, env: NodeJS.ProcessEnv = process.env) {
	const run = spawnSync(process.execPath, [VP, "test", "--run", ...args, file], { cwd: ROOT, encoding: "utf8", env });

	return { status: run.status, output: run.stdout + run.stderr };
}

describe("the order of the tests", { timeout: 120_000 }, () => {
	it.runIf(!planted)("shuffles the test files and the tests in each file", () => {
		expect([true, { files: true, tests: true }]).toContainEqual(config.test?.sequence?.shuffle);
	});

	it.runIf(!planted)("prints a new seed on each run, and the seed that --sequence.seed gives", () => {
		const fresh = vpTest([], "test/protocol.test.ts");
		const repeated = vpTest(["--sequence.seed", "42"], "test/protocol.test.ts");

		expect(fresh.status, fresh.output).toBe(0);
		expect(fresh.output).toMatch(/Running tests with seed "\d+"/);
		expect(repeated.status, repeated.output).toBe(0);
		expect(repeated.output).toContain('Running tests with seed "42"');
	});

	it.runIf(!planted)("fails on the order dependence of harness 74b22a8, which passes in the declared order", () => {
		const env = { ...process.env, [PLANTED]: "1" };
		const declared = vpTest(["--sequence.shuffle=false"], TEST_FILE, env);
		const shuffled = vpTest(["--sequence.seed", REVERSING_SEED], TEST_FILE, env);

		expect(declared.status, declared.output).toBe(0);
		expect(shuffled.status, shuffled.output).not.toBe(0);
		expect(shuffled.output).toContain("gives each server a codemode namespace with its description and its tools");
		expect(shuffled.output).toContain("Test timed out");
	});
});

// The suite of `test/mcp.test.ts` at harness 74b22a8: only the `api()` test opens the gate of the slow server, and the
// namespace test waits for all servers, so it passes only after the `api()` test.
describe.runIf(planted)("the planted order dependence of harness 74b22a8", { timeout: 20_000 }, () => {
	const open = new Fixture();
	const slowGate = Promise.withResolvers<void>();
	const slow = new Fixture(undefined, slowGate.promise);
	let host: Host | undefined;

	beforeAll(async () => {
		await setUp();

		const mcpServers = {
			fixture: { url: await open.listen(), description: "Echoes text" },
			slow: { url: await slow.listen() },
		};

		await writeFile(join(root, "agent", "mcp.json"), JSON.stringify({ mcpServers }));
		host = await runHost({ host: MAIN_HOST, cwd: hostDir(MAIN_HOST), models });
		await until(() => open.listed > 0);
	}, 30_000);

	afterAll(async () => {
		slowGate.resolve();
		await host?.close();
		open.server.close();
		slow.server.close();
		await tearDown();
	}, 30_000);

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

	it("gives each server a codemode namespace with its description and its tools", async () => {
		const found = await runScript("Namespace", 'return JSON.stringify(await describeNamespace("mcp__fixture"));');

		expect(found).toContain('"description":"Echoes text"');
		expect(found).toContain("mcp__fixture__echo");
	});
});
