# Upstream

- Source: https://github.com/dmmulroy/anti-slop
- Commit: 13909c9e07590f5a85d93c62712259fe14a883f7
- Copied from `skills/install-anti-slop/assets/anti-slop/` at that commit, which is `src/` without the rule tests.
- Entry point: `tools/oxlint/rules/anti-slop/index.ts`, registered in the `lint` section of `vite.config.ts`. The Effect plugin in `effect/` is copied but not registered.
- Oxlint and `@oxlint/plugins`: 1.91.0, from `vite-plus` 1.5.0.
- Local changes: the files import from `vite-plus/lint/plugins`, not from `@oxlint/plugins`. `rules/no-module-mocking.ts` also finds `vi` imported from `vite-plus/test`. The private helpers with identical copies have one exported copy each: `typeReferenceName`, `isNode`, `VisitorKeys`, `unwrapParentheses` (the paren unwrap of three rules) and `isConstAssertion` live in `shared/ast.ts`, and `equalityOperators` is exported from `effect/shared/tagged-values.ts`.
