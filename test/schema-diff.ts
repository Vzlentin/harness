/** The breaking changes between two JSON schemas of the protocol: what a reader or a writer of the old schema loses. */
import type { JsonValue } from "@earendil-works/chord/json";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

/** One breaking change: the path of the schema node, and why it breaks. */
export type Break = { readonly path: string; readonly reason: string };

/** The keywords of a lower bound, which a higher value makes stricter. */
const MINIMA = ["minLength", "minItems", "minProperties", "minimum", "exclusiveMinimum"] as const;

/** The keywords of an upper bound, which a lower value makes stricter. */
const MAXIMA = ["maxLength", "maxItems", "maxProperties", "maximum", "exclusiveMaximum"] as const;

/** The TypeBox schema of a schema node of a snapshot: an object of keywords, with the shape of each keyword that the comparer reads. */
const SchemaNodeSchema = Type.Cyclic(
	{
		Node: Type.Object(
			{
				properties: Type.Optional(Type.Record(Type.String(), Type.Ref("Node"))),
				patternProperties: Type.Optional(Type.Record(Type.String(), Type.Ref("Node"))),
				$defs: Type.Optional(Type.Record(Type.String(), Type.Ref("Node"))),
				anyOf: Type.Optional(Type.Array(Type.Ref("Node"))),
				items: Type.Optional(Type.Ref("Node")),
				required: Type.Optional(Type.Array(Type.String())),
				enum: Type.Optional(Type.Array(Type.Unknown())),
				additionalProperties: Type.Optional(Type.Union([Type.Boolean(), Type.Ref("Node")])),
				minLength: Type.Optional(Type.Number()),
				minItems: Type.Optional(Type.Number()),
				minProperties: Type.Optional(Type.Number()),
				minimum: Type.Optional(Type.Number()),
				exclusiveMinimum: Type.Optional(Type.Number()),
				maxLength: Type.Optional(Type.Number()),
				maxItems: Type.Optional(Type.Number()),
				maxProperties: Type.Optional(Type.Number()),
				maximum: Type.Optional(Type.Number()),
				exclusiveMaximum: Type.Optional(Type.Number()),
			},
			{ additionalProperties: true },
		),
	},
	"Node",
);

/** A schema node of a snapshot. */
type SchemaNode = Static<typeof SchemaNodeSchema>;

/** The keywords whose children the comparer matches by key. */
const KEYED = ["properties", "patternProperties", "$defs"] as const;

/** The keywords that have a rule of their own, or none. */
const RULED = new Set<string>([
	...KEYED,
	...MINIMA,
	...MAXIMA,
	"description",
	"anyOf",
	"items",
	"required",
	"enum",
	"additionalProperties",
]);

/**
 * The breaking changes from the schema `old` to the schema `next`, at `path`. A change breaks when it removes a property,
 * a definition or an `anyOf` branch, makes a property required or optional, loses an `enum` value, raises a minimum,
 * lowers a maximum, makes `additionalProperties` stricter, or changes any other keyword but `description`. A property
 * that becomes optional breaks a reader of a reply, as a removed one does. `$ref` is compared as text, and not followed.
 * It throws when `old` or `next` is not a schema of the shape that it reads.
 */
export function breakingChanges(old: JsonValue, next: JsonValue, path: string): Break[] {
	return changes(checked(old, `${path} (old)`), checked(next, `${path} (next)`), path);
}

/** `value` as a schema node, or an error with the path of its first wrong keyword. */
function checked(value: JsonValue, path: string): SchemaNode {
	if (Value.Check(SchemaNodeSchema, value)) return value;

	const [error] = Value.Errors(SchemaNodeSchema, value);

	throw new Error(`${path} is not a valid schema: ${error?.instancePath ?? ""} ${error?.message ?? ""}`);
}

/** The breaking changes from the node `old` to the node `next`, at `path`. */
function changes(old: SchemaNode, next: SchemaNode, path: string): Break[] {
	if (old.anyOf === undefined && next.anyOf === undefined) return nodeChanges(old, next, path);

	const breaks = old.anyOf !== undefined && next.anyOf !== undefined ? nodeChanges(old, next, path) : [];
	const nextBranches = next.anyOf ?? [next];

	for (const [index, branch] of (old.anyOf ?? [old]).entries()) {
		const at = old.anyOf === undefined ? path : `${path}/anyOf/${index}`;

		const [closest] = nextBranches
			.map((candidate) => changes(branch, candidate, at))
			.sort((a, b) => a.length - b.length);

		breaks.push(...(closest ?? [{ path: at, reason: "branch removed" }]));
	}

	return breaks;
}

/** The breaking changes of the keywords of `old` and `next`, but `anyOf`. */
function nodeChanges(old: SchemaNode, next: SchemaNode, path: string): Break[] {
	const breaks: Break[] = [];

	for (const keyword of KEYED) breaks.push(...keyedChanges(old[keyword], next[keyword], `${path}/${keyword}`));

	if (old.items !== undefined && next.items !== undefined) {
		breaks.push(...changes(old.items, next.items, `${path}/items`));
	} else if (next.items !== undefined) {
		breaks.push({ path: `${path}/items`, reason: "added" });
	}

	const oldRequired = new Set(old.required);
	const nextRequired = new Set(next.required);

	for (const key of nextRequired) {
		if (!oldRequired.has(key)) breaks.push({ path: `${path}/properties/${key}`, reason: "made required" });
	}

	for (const key of oldRequired) {
		if (!nextRequired.has(key)) breaks.push({ path: `${path}/properties/${key}`, reason: "made optional" });
	}

	if (old.enum !== undefined && next.enum !== undefined) {
		const kept = next.enum;

		for (const value of old.enum) {
			if (!kept.some((other) => Value.Equal(other, value))) {
				breaks.push({ path: `${path}/enum`, reason: `lost ${JSON.stringify(value)}` });
			}
		}
	} else if (next.enum !== undefined) {
		breaks.push({ path: `${path}/enum`, reason: "added" });
	}

	breaks.push(
		...additionalChanges(old.additionalProperties, next.additionalProperties, `${path}/additionalProperties`),
	);

	for (const keyword of MINIMA) {
		if (boundBreaks(old[keyword], next[keyword], (from, to) => to > from)) {
			breaks.push({ path: `${path}/${keyword}`, reason: "raised" });
		}
	}

	for (const keyword of MAXIMA) {
		if (boundBreaks(old[keyword], next[keyword], (from, to) => to < from)) {
			breaks.push({ path: `${path}/${keyword}`, reason: "lowered" });
		}
	}

	const oldKeywords = new Map(Object.entries(old));
	const nextKeywords = new Map(Object.entries(next));

	for (const keyword of new Set([...oldKeywords.keys(), ...nextKeywords.keys()])) {
		if (!RULED.has(keyword) && !Value.Equal(oldKeywords.get(keyword), nextKeywords.get(keyword))) {
			breaks.push({ path: `${path}/${keyword}`, reason: "changed" });
		}
	}

	return breaks;
}

/** The breaking changes of the children of a keyed keyword, such as `properties`, matched by key. */
function keyedChanges(
	old: Readonly<Record<string, SchemaNode>> | undefined,
	next: Readonly<Record<string, SchemaNode>> | undefined,
	path: string,
): Break[] {
	return Object.entries(old ?? {}).flatMap(([key, child]) => {
		const kept = next?.[key];

		return kept === undefined
			? [{ path: `${path}/${key}`, reason: "removed" }]
			: changes(child, kept, `${path}/${key}`);
	});
}

/** The breaking changes of `additionalProperties`: absent and `true` allow every key, `false` none. */
function additionalChanges(
	old: boolean | SchemaNode | undefined,
	next: boolean | SchemaNode | undefined,
	path: string,
): Break[] {
	if (next === undefined || next === true) return [];

	if (old === undefined || old === true) return [{ path, reason: "made stricter" }];

	if (next === false) return old === false ? [] : [{ path, reason: "made stricter" }];

	if (old === false) return [];

	return changes(old, next, path);
}

/** Whether the bound from `old` to `next` breaks: it is added, or `stricter` says so. */
function boundBreaks(
	old: number | undefined,
	next: number | undefined,
	stricter: (from: number, to: number) => boolean,
): boolean {
	if (next === undefined) return false;

	if (old === undefined) return true;

	return stricter(old, next);
}
