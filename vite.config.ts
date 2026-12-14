import { defineConfig } from "vite-plus";
import type { OxlintOverride } from "vite-plus/lint";

/** A `no-restricted-imports` pattern: the import paths that match `group` or `regex`. */
type ImportPattern = { message: string; allowTypeImports?: boolean } & ({ group: string[] } | { regex: string });

/** An override that refuses, in `files`, the imports that match one of `patterns`. */
function restrictImports(files: string[], ...patterns: ImportPattern[]): OxlintOverride {
	return { files, rules: { "no-restricted-imports": ["error", { patterns }] } };
}

// An override replaces the options of a rule, so the later overrides of `src/host/` repeat the pattern of `src/host/**`.
const hostImports: ImportPattern = {
	group: ["../**", "!../protocol/**", "!../children/**", "!../bridge/**", "!../tool.ts"],
	message: "host/ imports only protocol/, children/, bridge/ and tool.ts.",
};

export default defineConfig({
	// The pre-commit hook in `.vite-hooks/pre-commit` runs this on the staged files. It fixes what it can and refuses the
	// commit on any other error. CI runs the full check.
	staged: { "*": "vp check --fix" },
	fmt: {
		useTabs: true,
		printWidth: 120,
		singleQuote: false,
		sortImports: { newlinesBetween: false },
		ignorePatterns: [
			"dist/**",
			"tools/oxlint/rules/anti-slop/**",
			".release-please-manifest.json",
			"CHANGELOG.md",
			"test/fixtures/protocol-schemas.json",
		],
	},
	lint: {
		ignorePatterns: [
			".agent/**",
			".agents/**",
			".claude/**",
			".codex/**",
			".continue/**",
			".cursor/**",
			".gemini/**",
			".opencode/**",
			".pi/**",
			".roo/**",
			".windsurf/**",
			"tools/oxlint/rules/anti-slop/**",
			"dist/**",
		],
		// The `plugins` key replaces the defaults, so it keeps them. The `import` plugin only finds cycles when it is on here.
		plugins: ["unicorn", "typescript", "oxc", "import"],
		jsPlugins: [
			{ name: "anti-slop", specifier: "./tools/oxlint/rules/anti-slop/index.ts" },
			{ name: "local", specifier: "./tools/oxlint/rules/index.ts" },
		],
		rules: {
			"oxc/no-accumulating-spread": "error",
			"local/no-breadcrumbs": "error",
			"local/no-focused-or-skipped-tests": "error",
			"local/no-ts-or-lint-suppression": "error",
			"local/one-transaction-per-commit": "error",
			"local/no-outer-read-in-commit": "error",
			"anti-slop/no-array-filter-map": "error",
			"anti-slop/no-reduce-accumulator-copy": "error",
			"anti-slop/no-chained-type-assertions": "error",
			"anti-slop/no-conditional-empty-object-spread": "error",
			"anti-slop/no-known-value-widening": "error",
			"anti-slop/no-module-mocking": "error",
			"anti-slop/no-object-parameters": "error",
			"anti-slop/no-reflect-apply": "error",
			"anti-slop/no-reflect-get": "error",
			"anti-slop/no-runtime-typeof": "error",
			"anti-slop/no-shape-in-symbol-names": "error",
			"anti-slop/no-unknown-parameters": "error",
			"anti-slop/no-unknown-returns": "error",
			"anti-slop/no-unknown-type-aliases": "error",
			"anti-slop/no-unsafe-dictionary-type": "error",
			"anti-slop/no-widen-then-assert": "error",
			"anti-slop/require-readable-spacing": "error",
			"anti-slop/require-safety-comment-for-type-assertion": "error",
		},
		overrides: [
			// No module import cycle in `src/`. A type-only import does not count.
			{ files: ["src/**/*.ts"], rules: { "import/no-cycle": ["error", { ignoreTypes: true }] } },
			// Other repositories copy `tools/oxlint/rules/` as it is, so its files import nothing from outside it.
			restrictImports(["tools/oxlint/rules/**"], {
				group: ["**", "!vite-plus/lint/plugins", "!node:*", "!node:*/**", "!./*"],
				message:
					"A rule in tools/oxlint/rules/ imports only vite-plus/lint/plugins, Node built-ins and the files of its folder.",
			}),
			restrictImports(
				["pi/**"],
				{
					regex: "^\\.\\./dist/",
					allowTypeImports: true,
					message:
						"pi/ is published without dist/: import its types only, and take the modules from the Harness object.",
				},
				{
					group: ["../dist/**", "!../dist/protocol/**", "!../dist/client/**", "!../dist/bridge/**", "!../dist/tool.js"],
					message: "pi/ loads only protocol/, client/, bridge/ and tool.ts.",
				},
			),
			restrictImports(["src/protocol/**"], { group: ["../**"], message: "protocol/ imports nothing else from src/." }),
			restrictImports(["src/children/**"], {
				group: ["../**", "!../protocol/**"],
				message: "children/ imports only protocol/ from src/.",
			}),
			restrictImports(["src/client/**"], {
				group: ["../**", "!../protocol/**"],
				message: "client/ imports only protocol/ from src/.",
			}),
			restrictImports(
				["src/bridge/**"],
				{
					group: ["../**", "!../protocol/**"],
					message: "bridge/ imports only protocol/ from src/.",
				},
				{
					group: ["@earendil-works/**"],
					allowTypeImports: true,
					message: "The Pi extension loads bridge/ from dist/: import the types of Pi packages only.",
				},
			),
			restrictImports(["src/host/**"], hostImports),
			restrictImports(["src/host/durable-entry.ts"], hostImports, {
				group: ["@earendil-works/*"],
				allowTypeImports: true,
				message:
					"The durable entry runs on the host's pi-durable and pi-ai: import their types only, and take the modules from the options.",
			}),
			restrictImports(["src/tool.ts"], {
				group: ["./**", "../**", "!./protocol/**", "!./client/**"],
				message: "tool.ts imports only protocol/ and client/.",
			}),
		],
		options: { typeAware: true, typeCheck: true },
	},
	test: {
		// The tests change `process.env`, such as `HOME`, so each test file runs in its own process.
		// `test/setup.ts` clears the caller's `GIT_*` variables in each of these processes.
		pool: "forks",
		setupFiles: ["test/setup.ts"],
		// Files and the tests in each file run in a random order. Vitest prints the seed, and `--sequence.seed <seed>` repeats an order.
		sequence: { shuffle: true },
	},
	pack: {
		entry: ["src/**/*.ts"],
		outDir: "dist",
		format: ["esm"],
		platform: "node",
		unbundle: true,
		fixedExtension: false,
		dts: true,
		deps: { neverBundle: true },
	},
});
