import { readFile, writeFile } from "node:fs/promises";
import type { JsonValue } from "@earendil-works/chord/json";
import { describe, expect, it } from "vite-plus/test";
import { Ask, AskList, AskWrite, ClassifyReply, RequestLine, Todo, TreeReply } from "../src/protocol/index.ts";
import { type Break, breakingChanges } from "./schema-diff.ts";

const SNAPSHOT = new URL("fixtures/protocol-schemas.json", import.meta.url);

const UPDATE = "HARNESS_UPDATE_SCHEMAS=1 npx vp test test/protocol-schema.test.ts";

/** The JSON schemas of the protocol, by name, as JSON keeps them. */
const current: Record<string, JsonValue> = JSON.parse(
	JSON.stringify({ RequestLine, TreeReply, ClassifyReply, Ask, AskList, AskWrite, Todo }),
);

/** The breaking changes from the schemas of `snapshot` to the current ones, as `<path>: <reason>` lines. */
function snapshotBreaks(snapshot: Record<string, JsonValue>): string[] {
	return Object.entries(snapshot).flatMap(([name, schema]) =>
		current[name] === undefined ? [`${name}: removed`] : breakingChanges(schema, current[name], name).map(line),
	);
}

function line({ path, reason }: Break): string {
	return `${path}: ${reason}`;
}

function paths(old: JsonValue, next: JsonValue): string[] {
	return breakingChanges(old, next, "S").map(line);
}

const hello = {
	type: "object",
	required: ["type", "version"],
	properties: {
		type: { const: "hello", type: "string" },
		version: { type: "number" },
		name: { type: "string", minLength: 1 },
		state: { enum: ["open", "done"] },
	},
};

const list = { type: "object", required: ["type"], properties: { type: { const: "list", type: "string" } } };

describe("schema diff", () => {
	it("refuses a change that removes or narrows", () => {
		const { name: _, ...withoutName } = hello.properties;
		expect(paths(hello, { ...hello, properties: withoutName })).toEqual(["S/properties/name: removed"]);
		expect(paths(hello, { ...hello, required: [...hello.required, "name"] })).toEqual([
			"S/properties/name: made required",
		]);
		expect(paths(hello, { ...hello, required: ["type"] })).toEqual(["S/properties/version: made optional"]);
		expect(paths({ anyOf: [hello, list] }, { anyOf: [hello] })).toEqual([
			"S/anyOf/1/properties/type/const: changed",
			"S/anyOf/1/properties/version: made required",
		]);
		expect(paths({ anyOf: [hello, list] }, { anyOf: [] })).toEqual([
			"S/anyOf/0: branch removed",
			"S/anyOf/1: branch removed",
		]);

		const narrowed = (field: string, schema: JsonValue) =>
			paths(hello, { ...hello, properties: { ...hello.properties, [field]: schema } });

		expect(narrowed("type", { const: "hi", type: "string" })).toEqual(["S/properties/type/const: changed"]);
		expect(narrowed("version", { type: "integer" })).toEqual(["S/properties/version/type: changed"]);
		expect(narrowed("name", { type: "string", minLength: 2 })).toEqual(["S/properties/name/minLength: raised"]);
		expect(narrowed("state", { enum: ["open"] })).toEqual(['S/properties/state/enum: lost "done"']);
		expect(paths({ type: "object" }, { type: "object", additionalProperties: false })).toEqual([
			"S/additionalProperties: made stricter",
		]);
	});

	it("allows an added optional property and an added branch", () => {
		const added = { ...hello, properties: { ...hello.properties, extra: { type: "boolean" } } };
		expect(paths(hello, added)).toEqual([]);
		expect(paths({ anyOf: [hello] }, { anyOf: [list, added] })).toEqual([]);
		expect(paths(hello, { anyOf: [list, added] })).toEqual([]);
		expect(paths(hello, { ...hello, description: "Another text" })).toEqual([]);
	});

	it("refuses a schema of another shape", () => {
		expect(() => paths({ anyOf: [{ type: "string" }] }, { anyOf: "x" })).toThrow("S (next) is not a valid schema");
		expect(() => paths({ properties: { name: true } }, hello)).toThrow("S (old) is not a valid schema");
	});
});

describe("protocol schemas", () => {
	it("only add to the snapshot, and equal it", async () => {
		const snapshot: Record<string, JsonValue> = JSON.parse(await readFile(SNAPSHOT, "utf8"));

		expect(snapshotBreaks(snapshot), "The protocol must only add: these changes break it").toEqual([]);

		if (process.env.HARNESS_UPDATE_SCHEMAS === "1") {
			await writeFile(SNAPSHOT, `${JSON.stringify(current, undefined, "\t")}\n`);

			return;
		}

		expect(current, `The protocol schemas changed. Update the snapshot with: ${UPDATE}`).toEqual(snapshot);
	});
});
