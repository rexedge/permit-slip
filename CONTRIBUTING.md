# Contributing to permit-slip

Thanks for helping. permit-slip is small on purpose, so the bar for new features is "does a person giving an agent a slip need this?".

## Set up

```sh
pnpm install
pnpm build
pnpm test
```

You need Node.js 22.13 or newer and pnpm. `pnpm typecheck` runs the TypeScript checks, and `pnpm demo` runs the demo in `examples/`.

## The one rule: fail closed

Any error in matching, pricing or approval must block the call, never let it through. Every change that touches `src/core` needs a test that proves the failing case is blocked.

## Layout

| Path | What lives there |
| --- | --- |
| `src/slip` | The slip format (zod schema, loader, example) |
| `src/core/policy.ts` | Match, price, decide. Pure apart from a spend lookup |
| `src/core/guard.ts` | Runs the five steps for each call and writes the log |
| `src/core/proxy.ts` | The JSON-RPC proxy between client and server |
| `src/core/store.ts` | SQLite: budgets, approvals, hash-chained log |
| `src/approvals` | Web page, webhook, signatures, the approval broker |
| `src/cli.ts`, `src/run.ts` | The command line and the wiring |

## Commits and releases

- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`).
- Add a changeset for anything users will notice: `pnpm changeset`.
- Changes to the slip format need an issue first, since other tools may read slips.

## Reporting security problems

Please don't post details in a public issue. Open an issue saying you have a report, and the maintainer will set up a private way to share it.
