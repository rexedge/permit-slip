# permit-slip

**An open source permission slip for AI agents.** You write a small file that says what an agent may do, up to what amount, and when a human must say yes. permit-slip enforces it, logs every action, and records how to reverse it where possible.

> **Status: v0.1 in development.** The proxy works from source (see [Try it](#try-it)), but there is no release yet and the `permit-slip` package on npm is still a name placeholder. The slip format may change before v0.1 is tagged. Follow along, open an issue, or star the repo to watch progress.

## Why

Agents are getting the power to spend money, send messages and change things. There is still no simple, open way to say: *this agent may do this much and no more, I approve anything beyond that, and I can see and reverse what it did.*

Existing MCP gateways can block tools and ask a human, but none combines:

- **Money limits in real currency** (₦, $, €) per call, per day and per task, across every tool, not just call counts.
- **A portable permission slip**: one small file any gateway, SDK or wallet could read.
- **Undo as a first-class idea**: each action can declare how to reverse it.

Smarter models take bigger actions, so the need for limits, consent and a trustworthy record grows. permit-slip aims to fill that gap and stay small, local and readable.

## How it works (v0.1)

permit-slip runs as a proxy in front of any MCP server. Your agent's client talks to permit-slip as if it were the server, and permit-slip talks to the real one. Every `tools/call` goes through five steps:

1. **Match** the call to a rule in the slip (tool names, glob patterns allowed).
2. **Price** it by reading the amount from the call's arguments.
3. **Decide**: allow, deny, or hold for approval, checking per-call, daily and per-task totals.
4. **Hold** if needed: notify a human and wait. No answer within 5 minutes means no.
5. **Forward and record**: send the call on and write the request, decision, result and undo plan to the log.

Tools the slip denies are hidden from `tools/list`, so the model never tries them. The core **fails closed**: any error in matching, pricing or approval blocks the call.

- **Approvals** through a local web page, a signed webhook (so a Slack, WhatsApp or phone app can sit on top), or the CLI. An approval covers exactly one call with those arguments, once.
- **Audit log** in SQLite, append-only and hash-chained, so a changed or deleted entry can be detected with `permit-slip verify`. Common secrets (passwords, tokens, card numbers) are always redacted, and the slip can name more keys.
- **Undo plan** recorded for every reversible call. Running it with one command comes in v0.2.

## A slip

Slips are YAML or JSON, checked against a published JSON Schema. Money is stored as integers in minor units (kobo, cents), never floats. Rules are read top to bottom, the first match wins, and anything not named is denied.

```yaml
version: 1
name: shop-assistant
expires: 2027-03-31
default: deny
budgets:
  - id: daily
    currency: NGN
    limit: 500000        # ₦5,000 in kobo
    window: 1d
rules:
  - tool: "search_*"
    allow: true
  - tool: create_pay_link
    cost: { amount: "$.amount", currency: NGN, unit: major }
    budget: daily
    over_budget: ask      # ask | deny
    undo: { tool: cancel_pay_link, args: { id: "$.result.id" } }
  - tool: "delete_*"
    ask: always
approvers:
  - type: web             # local page on localhost
  - type: webhook
    url: https://example.com/approve
```

The slip format is not final and may change before v0.1.

## Try it

You need Node.js 22.13 or newer (for its built-in SQLite) and pnpm (`npm install -g pnpm`, or `corepack enable`).

```sh
git clone https://github.com/rexedge/permit-slip.git
cd permit-slip
pnpm install
pnpm build
pnpm demo
```

The demo starts a small made-up shop server behind permit-slip and runs a scripted agent against it. It searches (allowed), creates a ₦2,000 pay link (inside the limits), then tries ₦8,000 (over the limit) and a delete (always asks). Those two wait for you: your browser opens the approval page, or in a second terminal run:

```sh
node dist/cli.js pending --db examples/.demo/permit-slip.db
node dist/cli.js approve <id> --db examples/.demo/permit-slip.db
```

Afterwards, read and check the log:

```sh
node dist/cli.js log --db examples/.demo/permit-slip.db
node dist/cli.js verify --db examples/.demo/permit-slip.db
```

### Wrap your own MCP server

Put `permit-slip` in front of the server command your MCP client already runs:

```sh
permit-slip --slip ./slip.yaml -- <your MCP server command>
```

For example, in a client's JSON config (Claude Desktop, Cursor and others use this shape), before the first release:

```json
{
  "mcpServers": {
    "shop": {
      "command": "node",
      "args": ["/path/to/permit-slip/dist/cli.js", "--slip", "/path/to/slip.yaml", "--", "node", "/path/to/your-server.js"]
    }
  }
}
```

Once it is published, `npx -y permit-slip` replaces `node /path/to/permit-slip/dist/cli.js`. The approval page link is printed to stderr when permit-slip starts; `--open` opens it in your browser whenever a call is held.

### Commands

| Command | What it does |
| --- | --- |
| `permit-slip --slip <file> -- <cmd...>` | Run an MCP server behind a slip. Options: `--db`, `--port`, `--no-web`, `--open` |
| `permit-slip check <file>` | Check a slip and print what it allows |
| `permit-slip init [file]` | Write an example slip |
| `permit-slip pending` | List calls waiting for a yes |
| `permit-slip approve <id>` / `reject <id>` | Answer one (`--as <name>` records who) |
| `permit-slip log [--tool t] [--limit n] [--json]` | Read the log (`--json` gives JSON lines) |
| `permit-slip verify` | Check the log has not been edited or cut |
| `permit-slip schema` | Print the slip's JSON Schema |

The log, budgets and approvals live in `~/.permit-slip/permit-slip.db` unless you pass `--db` or set `PERMIT_SLIP_DB`.

## Slip reference

| Field | Meaning |
| --- | --- |
| `version` | Always `1` for now |
| `name` | The slip's name. Budgets are kept per name |
| `expires` | Date or date-time. After it, every call is denied |
| `default` | `deny` (the default) or `ask`, for tools no rule names. There is no default allow |
| `budgets[]` | `id`, `currency` (ISO code), `limit` in minor units, `window` like `1h`, `1d`, `1w`, or `task` for one run |
| `rules[].tool` | A name or glob (`search_*`), or a list of them |
| `rules[].allow` | `false` blocks the tool and hides it |
| `rules[].ask` | `never` (default), `always`, or `irreversible` (ask when the rule has no undo) |
| `rules[].cost` | `amount` path, `currency` code or path, `unit` `major` or `minor` |
| `rules[].budget` | Budget id or ids the cost counts against |
| `rules[].max_per_call` | Most one call may cost, in minor units |
| `rules[].over_budget` | `deny` (default) or `ask` when a limit would be passed |
| `rules[].undo` | `{ tool, args }` to reverse the call (`$.x` reads the call, `$.result.x` its result), or `false` |
| `approvers[]` | `web` (`port`, default 7788), `webhook` (`url`, `secret_env`), `cli` |
| `approval_timeout` | Default `5m`. No answer means no |
| `approval_mode` | `wait` (hold the call open) or `retry` (answer at once with where to approve; the same call passes after a yes) |
| `redact[]` | Extra argument keys never to store |

The full JSON Schema is in [`schema/slip.schema.json`](schema/slip.schema.json). Editors that read the `$schema` key can autocomplete slips with it.

### How money is counted

- A call's spend is reserved before it is sent, so two calls at once can't both slip under a limit.
- If the server refuses the request itself (a JSON-RPC error), the reservation is released.
- If the tool runs but reports an error, the spend still counts, because something may have happened.
- A call a human approves over the limit still counts against the budget.

### Webhook approvals

permit-slip posts each request as JSON to the webhook URL with an `X-Permit-Slip-Signature: t=<unix>,v1=<hmac>` header, an HMAC-SHA256 of `<t>.<body>` using the secret in `PERMIT_SLIP_WEBHOOK_SECRET` (or the variable `secret_env` names). The receiver answers `{"id": "...", "decision": "approve" | "reject", "by": "..."}`, signed the same way, either in its reply or later by posting to the approval page's `/hooks/decision`. Unsigned or stale answers are ignored.

### What it does not protect against

permit-slip guards what an agent does through MCP tools. An agent that can also run shell commands as you can edit the slip, run `permit-slip approve`, or skip the proxy, so give such agents a slip only alongside a sandbox. Prices are read from a call's arguments, so a server that charges something other than what its arguments say is outside what permit-slip can see.

## Roadmap

| Phase | Focus | What ships |
| --- | --- | --- |
| **v0.1** Proxy | Enforce a slip | `npx permit-slip` MCP proxy: default-deny rules, money budgets, approvals by web page, webhook or CLI, hash-chained audit log, recorded undo plans |
| **v0.2** Trust | Make it safe to rely on | Signed slips (Ed25519), `permit-slip undo`, WhatsApp and Telegram approvers, Python SDK |
| **v0.3** Standard | Let others adopt the format | Slip spec as an RFC, JSON Schema and test vectors, servers declaring their own costs |
| **v0.4** Wallet | One place for a person's slips | An app to hold, review and revoke slips, approve requests and read the log |
| **1.0** Network | Permission and payment together | Services verify slips directly; slips can carry or issue payment mandates (AP2, x402) |

Nothing will be called 1.0 until the security has been reviewed by someone outside the project.

Not planned for v0.1, on purpose: a hosted service, multi-user teams, OPA or Cedar plug-ins, payment-provider integrations and non-TypeScript SDKs.

## Built with

TypeScript on Node 22.13+, the official MCP SDK, Node's built-in SQLite, zod and vitest.

## Contributing

It is early, so the most useful thing right now is feedback. If you build or run MCP servers, or you have thought about how agents should ask for permission, please [open an issue](https://github.com/rexedge/permit-slip/issues) with ideas, use cases or questions. See [CONTRIBUTING.md](CONTRIBUTING.md) to work on the code.

If you find a security problem, please don't post the details in a public issue. Open an issue that says you have a report, and the maintainer will set up a private way to share it.

## License

[Apache-2.0](LICENSE)
