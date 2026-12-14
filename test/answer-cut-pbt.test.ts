import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { describe, expect } from "vite-plus/test";
import { CUT_LINE, MAX_ANSWER, cutAnswer } from "../src/protocol/answer-cut.ts";

const CUT_NOTICE = `\n${CUT_LINE}`;

/** One character of 1, 2, 3 or 4 bytes in UTF-8, or any Unicode scalar but U+FFFD. */
const character = gen.oneOf(
	gen.constantFrom("a", "\u00e9", "\u20ac", "\u{1F600}"),
	gen.char({ charset: "unicode" }).map((value) => (value === "\uFFFD" ? "\u{10FFFF}" : value)),
);

/** A short run of mixed characters that the text repeats. */
const piece = gen.stringOf(character, { minLength: 1, maxLength: 8 });

/** A UTF-8 size below, near and well above `MAX_ANSWER`. */
const target = gen.oneOf(
	gen.int(0, MAX_ANSWER.bytes - 64),
	gen.constantFrom(0, MAX_ANSWER.bytes - 1, MAX_ANSWER.bytes, MAX_ANSWER.bytes + 1),
	gen.int(MAX_ANSWER.bytes - 64, MAX_ANSWER.bytes + 64, MAX_ANSWER.bytes),
	gen.int(MAX_ANSWER.bytes + 64, 2 * MAX_ANSWER.bytes),
);

/**
 * A text of `size` bytes when `tail` fits in it: ASCII padding, `head` repeated, then `tail`, so that the cut falls at
 * many offsets in a character.
 */
function textOf(head: string, size: number, tail: string): string {
	const room = Math.max(0, size - bytes(tail));

	return `${"a".repeat(room % bytes(head))}${head.repeat(Math.floor(room / bytes(head)))}${tail}`;
}

function bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

describe("cutAnswer", () => {
	propTest(
		"keeps a text in MAX_ANSWER, and cuts a longer text to its longest start on a character boundary",
		property(piece, target, gen.stringOf(character, { maxLength: 8 }), (head, size, tail) => {
			const text = textOf(head, size, tail);

			expect(text.isWellFormed() && !text.includes("\uFFFD")).toBe(true);
			const result = cutAnswer(text);

			expect(result.isWellFormed()).toBe(true);
			expect(result.includes("\uFFFD")).toBe(false);

			if (bytes(text) <= MAX_ANSWER.bytes) {
				expect(result).toBe(text);

				return;
			}

			expect(result.endsWith(CUT_NOTICE)).toBe(true);
			const prefix = result.slice(0, -CUT_NOTICE.length);

			expect(text.startsWith(prefix)).toBe(true);
			expect(bytes(prefix)).toBeLessThanOrEqual(MAX_ANSWER.bytes);
			const next = String.fromCodePoint(text.codePointAt(prefix.length) ?? 0);

			expect(bytes(prefix) + bytes(next)).toBeGreaterThan(MAX_ANSWER.bytes);
		}),
	);
});
