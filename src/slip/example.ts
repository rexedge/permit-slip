export const EXAMPLE_SLIP = `# A permit-slip: what an agent may do, up to what amount, and when a human must say yes.
# Rules are read top to bottom, the first match wins, and any tool not named is denied.
# Money is in minor units (kobo, cents): 500000 kobo is NGN 5,000.
version: 1
name: my-agent
expires: 2027-12-31
default: deny

budgets:
  - id: daily
    currency: NGN
    limit: 500000          # NGN 5,000 a day
    window: 1d

rules:
  - tool: ["search_*", "list_*", "get_*"]
    allow: true            # reading is fine

  - tool: create_pay_link
    cost: { amount: "$.amount", currency: NGN, unit: major }   # the tool takes naira
    budget: daily
    max_per_call: 300000   # NGN 3,000 in one call
    over_budget: ask       # past a limit, ask a human instead of refusing
    undo: { tool: cancel_pay_link, args: { id: "$.result.id" } }

  - tool: "delete_*"
    ask: always            # a human says yes to every delete
    undo: false

approvers:
  - type: web              # a page on http://127.0.0.1:7788
  - type: cli              # or: permit-slip approve <id>

approval_timeout: 5m       # no answer means no
redact: [card_number, account_number]
`;
