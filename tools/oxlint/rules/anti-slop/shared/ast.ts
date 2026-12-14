import type { ESTree } from "vite-plus/lint/plugins";

export type VisitorKeys = Readonly<Record<string, readonly string[]>>;

export function isNode(value: unknown): value is ESTree.Node {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		typeof value.type === "string"
	);
}

export function typeReferenceName(type: ESTree.TSTypeReference): string | null {
	return type.typeName.type === "Identifier" ? type.typeName.name : null;
}

export function unwrapParentheses(expression: ESTree.Expression): ESTree.Expression {
	let current = expression;
	while (current.type === "ParenthesizedExpression") current = current.expression;
	return current;
}

export function isConstAssertion(node: ESTree.TSAsExpression | ESTree.TSTypeAssertion): boolean {
	const { typeAnnotation } = node;
	return (
		typeAnnotation.type === "TSTypeReference" &&
		typeAnnotation.typeName.type === "Identifier" &&
		typeAnnotation.typeName.name === "const"
	);
}
