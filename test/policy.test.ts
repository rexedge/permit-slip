import { describe, expect, it } from "vitest";
import { buildUndo, evaluate, isVisible } from "../src/core/policy.js";
import { parseSlip } from "../src/slip/load.js";
import { SHOP_SLIP } from "./helpers.js";

const slip = parseSlip(SHOP_SLIP).slip;
const none = { spent: () => 0 };

describe("policy", () => {
  it("denies anything not named, and hides it", () => {
    const e = evaluate(slip, "export_customers", {}, none);
    expect(e.kind).toBe("deny");
    expect(isVisible(slip, "export_customers")).toBe(false);
    expect(isVisible(slip, "search_products")).toBe(true);
  });

  it("asks for unnamed tools when the slip's default is ask", () => {
    const s = parseSlip("version: 1\nname: x\ndefault: ask\n").slip;
    expect(evaluate(s, "anything", {}, none).kind).toBe("ask");
    expect(isVisible(s, "anything")).toBe(true);
  });

  it("allows within limits and prices the call", () => {
    const e = evaluate(slip, "create_pay_link", { amount: 2000 }, none);
    expect(e.kind).toBe("allow");
    expect(e.price).toMatchObject({ amount: 200000, currency: "NGN", budgets: [{ id: "daily", spentBefore: 0, limit: 500000 }] });
  });

  it("asks past the per-call limit", () => {
    const e = evaluate(slip, "create_pay_link", { amount: 3000.01 }, none);
    expect(e.kind).toBe("ask");
    expect(e.reason).toMatch(/over the ₦3,000.00 limit for one call/);
  });

  it("asks past the budget, counting what was already spent", () => {
    const e = evaluate(slip, "create_pay_link", { amount: 2000 }, { spent: () => 400000 });
    expect(e.kind).toBe("ask");
    expect(e.reason).toMatch(/₦1,000.00 of ₦5,000.00 left/);
  });

  it("denies past the budget when over_budget is deny (the default)", () => {
    expect(evaluate(slip, "refund", { kobo: 600000 }, none).kind).toBe("deny");
    expect(evaluate(slip, "refund", { kobo: 500000 }, none).kind).toBe("allow");
  });

  it("fails closed when it can't price a call", () => {
    for (const args of [{}, { amount: "lots" }, { amount: -5 }, { amount: null }, null]) {
      const e = evaluate(slip, "create_pay_link", args, none);
      expect(e.kind).toBe("deny");
      expect(e.reason).toMatch(/could not check this call/);
    }
  });

  it("fails closed on a currency mismatch", () => {
    const s = parseSlip(`
version: 1
name: x
budgets: [{ id: d, currency: NGN, limit: 100, window: 1d }]
rules: [{ tool: pay, cost: { amount: "$.a", currency: "$.cur" }, budget: d }]
`).slip;
    expect(evaluate(s, "pay", { a: 1, cur: "USD" }, none).reason).toMatch(/priced in USD but budget "d" is in NGN/);
    expect(evaluate(s, "pay", { a: 1, cur: "ngn" }, none).kind).toBe("allow");
    expect(evaluate(s, "pay", { a: 1, cur: 7 }, none).kind).toBe("deny");
  });

  it("asks every time when told to, and for irreversible calls", () => {
    expect(evaluate(slip, "delete_product", { id: "1" }, none).kind).toBe("ask");
    const s = parseSlip("version: 1\nname: x\nrules: [{ tool: a, ask: irreversible }, { tool: b, ask: irreversible, undo: { tool: c } }]").slip;
    expect(evaluate(s, "a", {}, none).kind).toBe("ask");
    expect(evaluate(s, "b", {}, none).kind).toBe("allow");
  });

  it("uses the first rule that matches", () => {
    const s = parseSlip("version: 1\nname: x\nrules: [{ tool: send_email, allow: false }, { tool: 'send_*' }]").slip;
    expect(evaluate(s, "send_email", {}, none).kind).toBe("deny");
    expect(evaluate(s, "send_sms", {}, none).kind).toBe("allow");
  });

  it("denies everything after the slip expires", () => {
    const s = parseSlip("version: 1\nname: x\nexpires: 2026-01-31\nrules: [{ tool: '*' }]").slip;
    expect(evaluate(s, "a", {}, none, Date.parse("2026-01-31T23:00:00Z")).kind).toBe("allow");
    expect(evaluate(s, "a", {}, none, Date.parse("2026-02-01T00:00:01Z")).kind).toBe("deny");
  });

  it("builds undo plans from the call and its result", () => {
    const rule = slip.rules[1]!;
    expect(buildUndo(rule, { amount: 1 }, { id: "pl_9" })).toEqual({ tool: "cancel_pay_link", args: { id: "pl_9" } });
    expect(() => buildUndo(rule, { amount: 1 }, {})).toThrow(/undo needs \$\.result\.id/);
    expect(buildUndo(slip.rules[3]!, {}, {})).toBe(false);
    expect(buildUndo(slip.rules[0]!, {}, {})).toBeNull();
  });
});
