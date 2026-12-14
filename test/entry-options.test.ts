import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { setEntry } from "../src/protocol/entries.ts";
import { entryOptionsPath } from "../src/protocol/entry-options.ts";
import { root, setSettings, setUp, startHost, tearDown } from "./helpers.ts";

/**
 * The second argument that each fake entry got, by the name that its module records. The entries run in this process
 * and reach it through `globalThis`.
 */
const recordedOptions = new Map<string, unknown>();

Object.assign(globalThis, { harnessEntryOptions: recordedOptions });

beforeEach(async () => {
	await setUp();
	recordedOptions.clear();
});

afterEach(async () => {
	await tearDown();
});

/** Writes a fake entry module at `path` that records its second argument under `name`. */
async function writeEntry(path: string, name: string): Promise<void> {
	await writeFile(
		path,
		`export default (handles, options) => {
	globalThis.harnessEntryOptions.set(${JSON.stringify(name)}, options);
	return { extensions: [], close: async () => {} };
};
`,
	);
}

/** Writes `text` to the options file. */
async function writeOptions(text: string): Promise<void> {
	await mkdir(join(root, "config", "harness"), { recursive: true });
	await writeFile(entryOptionsPath(), text);
}

/** Starts the host, closes it, and gives what each fake entry got. */
async function recorded(): Promise<ReadonlyMap<string, unknown>> {
	const host = await startHost();
	await host.close();

	return recordedOptions;
}

describe("the options of the entries", { timeout: 30_000 }, () => {
	it("gives an entries.json entry the options of its name, and undefined to one with no options", async () => {
		const [configured, plain] = [join(root, "configured.mjs"), join(root, "plain.mjs")];
		await writeEntry(configured, "configured");
		await writeEntry(plain, "plain");
		setEntry("opts", configured);
		setEntry("plain", plain);
		await writeOptions(JSON.stringify({ opts: { idleTimeoutMs: 1234 } }));

		const options = await recorded();

		expect(options.get("configured")).toStrictEqual({ idleTimeoutMs: 1234 });
		expect(options.has("plain")).toBe(true);
		expect(options.get("plain")).toBeUndefined();
	});

	it("gives a piDurable entry the options of its package name", async () => {
		const dir = join(root, "fake-durable");
		await mkdir(dir);
		await writeFile(
			join(dir, "package.json"),
			JSON.stringify({ name: "fake-durable", piDurable: { extensions: ["./entry.mjs"] } }),
		);
		await writeEntry(join(dir, "entry.mjs"), "durable");
		await setSettings({ packages: [dir] });
		await writeOptions(JSON.stringify({ "fake-durable": { idleTimeoutMs: 1234, cache: { cells: 2 } } }));

		expect((await recorded()).get("durable")).toStrictEqual({ idleTimeoutMs: 1234, cache: { cells: 2 } });
	});

	it("gives no options when the file does not exist", async () => {
		const module = join(root, "entry.mjs");
		await writeEntry(module, "entry");
		setEntry("entry", module);

		const options = await recorded();

		expect(options.has("entry")).toBe(true);
		expect(options.get("entry")).toBeUndefined();
	});

	it.each([
		["a value that is not an object", JSON.stringify({ opts: 5 })],
		["an array value", JSON.stringify({ opts: [1] })],
		["bad JSON syntax", "{ opts"],
	])("refuses to start with an options file with %s, before any entry loads", async (_, text) => {
		const module = join(root, "entry.mjs");
		await writeEntry(module, "entry");
		setEntry("opts", module);
		await writeOptions(text);

		await expect(startHost()).rejects.toThrow(`${entryOptionsPath()} is not an object of entry keys to JSON objects`);
		expect(recordedOptions.has("entry")).toBe(false);
	});
});
