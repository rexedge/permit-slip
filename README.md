# permit-slip

**An open source permission slip for AI agents.** You write a small file that says what an agent may do, up to what amount, and when a human must say yes. permit-slip enforces it, logs every action, and records how to reverse it where possible.

> **Status: in development, not usable yet.** There is no working release. The `permit-slip` package on npm is a name placeholder with no code in it. Everything below describes what v0.1 is being built to do. Follow along, open an issue, or star the repo to watch progress.

## Why

Agents are getting the power to spend money, send messages and change things. There is still no simple, open way to say: *this agent may do this much and no more, I approve anything beyond that, and I can see and reverse what it did.*

Existing MCP gateways can block tools and ask a human, but none combines:

- **Money limits in real currency** (₦, $, €) per call, per day and per task, across every tool, not just call counts.
- **A portable permission slip**: one small file any gateway, SDK or wallet could read.
- **Undo as a first-class idea**: each action can declare how to reverse it.

Smarter models take bigger actions, so the need for limits, consent and a trustworthy record grows. permit-slip aims to fill that gap and stay small, local and readable.

## How it will work (v0.1)

permit-slip runs as a proxy in front of any MCP server. Your agent's client talks to permit-slip as if it were the server, and permit-slip talks to the real one. Every `tools/call` goes through five steps:

1. **Match** the call to a rule in the slip (tool names, glob patterns allowed).
2. **Price** it by reading the amount from the call's arguments.
3. **Decide**: allow, deny, or hold for approval, checking per-call, daily and per-task totals.
4. **Hold** if needed: notify a human and wait. No answer within 5 minutes means no.
5. **Forward and record**: send the call on and write the request, decision, result and undo plan to the log.

Tools the slip denies are hidden from `tools/list`, so the model never tries them. The core **fails closed**: any error in matching, pricing or approval blocks the call.

- **Approvals** through a local web page, a signed webhook (so a Slack, WhatsApp or phone app can sit on top), or the CLI. An approval covers exactly one call with those arguments.
- **Audit log** in SQLite, append-only and hash-chained, so a changed or deleted entry can be detected. Secrets can be redacted by rule.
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

## Quickstart (planned, not working yet)

The goal for v0.1 is a single command that wraps an existing MCP server:

```sh
# Planned. This does not work yet.
npx permit-slip --slip ./slip.yaml -- <your MCP server command>
```

The exact flags will be settled during development.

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

TypeScript on Node 22+, the official MCP SDK, SQLite, zod and vitest.

## Contributing

It is early, so the most useful thing right now is feedback. If you build or run MCP servers, or you have thought about how agents should ask for permission, please [open an issue](https://github.com/rexedge/permit-slip/issues) with ideas, use cases or questions. Contribution guidelines will follow once there is code to contribute to.

If you find a security problem, please don't post the details in a public issue. Open an issue that says you have a report, and the maintainer will set up a private way to share it.

## License

[Apache-2.0](LICENSE)
