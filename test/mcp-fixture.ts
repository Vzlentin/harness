/** The shared parts of the MCP tests: an MCP server over Streamable HTTP, and a helper that runs a codemode script in a child. */
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { cellResults, cli, handleOf, scripts } from "./helpers.ts";

/** Runs a child whose model calls `codemode` with `code`, and gives the text of the result. */
export async function runScript(prompt: string, code: string): Promise<string> {
	scripts.set(`Task:\n${prompt}`, [{ name: "codemode", arguments: { code } }]);
	await cli(["wait", handleOf(await cli(["spawn", "--prompt", prompt]))]);

	return cellResults.get(`Task:\n${prompt}`)?.[0] ?? "";
}

/** A JSON-RPC message that the fixture reads. */
const Message = Type.Object({
	id: Type.Optional(Type.Union([Type.String(), Type.Number()])),
	method: Type.Optional(Type.String()),
	params: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

const EchoArguments = Type.Object({ arguments: Type.Object({ text: Type.String() }) });

/**
 * An MCP server over Streamable HTTP with the tool `echo`. With `token`, it answers 401 to a request that does not
 * carry that bearer token. With `failure`, it answers each `POST /mcp` with that status and body. With `gate`, it holds
 * its answer to `initialize` until the gate resolves.
 */
export class Fixture {
	readonly server: Server;
	/** The `tools/list` requests that the fixture answered. */
	listed = 0;
	/** The `Authorization` headers of the requests, in order. */
	readonly authorizations: (string | undefined)[] = [];
	failure: { status: number; body: string } | undefined;
	readonly #token: string | undefined;
	readonly #gate: Promise<void> | undefined;

	constructor(token?: string, gate?: Promise<void>) {
		this.#token = token;
		this.#gate = gate;
		this.server = createServer((request, response) => {
			if (this.failure !== undefined && request.method === "POST" && request.url === "/mcp") {
				response.writeHead(this.failure.status, { "content-type": "text/plain" });
				response.end(this.failure.body);

				return;
			}

			void this.#answer(request).then(({ status, body }) => {
				response.writeHead(status, body === undefined ? {} : { "content-type": "application/json" });
				response.end(body === undefined ? undefined : JSON.stringify(body));
			});
		});
	}

	async listen(): Promise<string> {
		this.server.listen(0, "127.0.0.1");
		await once(this.server, "listening");
		// SAFETY: a server that listens on TCP has an address of this type.
		const { port } = this.server.address() as AddressInfo;

		return `http://127.0.0.1:${port}/mcp`;
	}

	async #answer(request: IncomingMessage): Promise<{ status: number; body?: unknown }> {
		if (request.method !== "POST" || request.url !== "/mcp") return { status: request.method === "GET" ? 405 : 404 };
		let text = "";

		for await (const chunk of request) text += String(chunk);
		this.authorizations.push(request.headers.authorization);

		if (this.#token !== undefined && request.headers.authorization !== `Bearer ${this.#token}`) {
			return { status: 401 };
		}

		const message: unknown = JSON.parse(text);

		if (!Value.Check(Message, message) || message.id === undefined) return { status: 202 };
		const { id, method, params } = message;

		if (method === "initialize") {
			await this.#gate;

			const result = {
				protocolVersion: params?.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "fixture", version: "1.0.0" },
			};

			return { status: 200, body: { jsonrpc: "2.0", id, result } };
		}

		if (method === "tools/list") {
			this.listed++;

			const echo = {
				name: "echo",
				description: "Gives back the text",
				inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
			};

			return { status: 200, body: { jsonrpc: "2.0", id, result: { tools: [echo] } } };
		}

		if (method === "tools/call" && Value.Check(EchoArguments, params)) {
			const result = { content: [{ type: "text", text: `echo: ${params.arguments.text}` }] };

			return { status: 200, body: { jsonrpc: "2.0", id, result } };
		}

		return { status: 200, body: { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } } };
	}
}
