/**
 * The options of the entries that the host loads, by entry key: the `name` of the package of a `piDurable` entry, or
 * the name of an `entries.json` entry. The host gives the options of a key to the default export of its entry.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { readJsonFile } from "./json-file.ts";
import { Json } from "./requests.ts";

/** The options of one entry: a JSON object. */
const ConfiguredOptions = Type.Record(Type.String(), Json);

export type ConfiguredOptions = Static<typeof ConfiguredOptions>;

const EntryOptionsFile = Type.Record(Type.String(), ConfiguredOptions);

/** The file of the options: `$XDG_CONFIG_HOME/harness/entry-options.json`, default `~/.config/harness/entry-options.json`. */
export function entryOptionsPath(): string {
	return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "harness", "entry-options.json");
}

/**
 * The options, entry key to JSON object. It is empty when the file does not exist. Throws
 * `<path> is not an object of entry keys to JSON objects` for a file that is not valid.
 */
export function readEntryOptions(): ReadonlyMap<string, ConfiguredOptions> {
	const path = entryOptionsPath();
	const invalid = new Error(`${path} is not an object of entry keys to JSON objects`);
	let options: unknown;

	try {
		options = readJsonFile(path);
	} catch (error) {
		if (error instanceof SyntaxError) throw invalid;
		throw error;
	}

	if (!Value.Check(EntryOptionsFile, options)) throw invalid;

	return new Map(Object.entries(options));
}
