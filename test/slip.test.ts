import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSlip, SlipError } from "../src/slip/load.js";
import { EXAMPLE_SLIP } from "../src/slip/example.js";
import { slipJsonSchema } from "../src/slip/schema.js";

describe("slip files", () => {
  it("accepts the example slips", () => {
    expect(parseSlip(EXAMPLE_SLIP).slip.name).toBe("my-agent");
    const demo = parseSlip(readFileSync(new URL("../examples/shop.slip.yaml", import.meta.url), "utf8"));
    expect(demo.slip.rules).toHaveLength(4);
    expect(demo.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fills in safe defaults", () => {
    const { slip } = parseSlip("version: 1\nname: x\n");
    expect(slip.default).toBe("deny");
    expect(slip.approval_timeout).toBe("5m");
    expect(slip.approval_mode).toBe("wait");
    expect(slip.approvers.map((a) => a.type)).toEqual(["web", "cli"]);
  });

  it("explains what is wrong", () => {
    const bad = `
version: 1
name: x
default: allow
budgets: [{ id: d, currency: naira, limit: 1.5, window: 1day }]
rules:
  - tool: pay
    budget: nope
  - tool: x
    alow: true
`;
    try {
      parseSlip(bad);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SlipError);
      const msg = (e as Error).message;
      expect(msg).toMatch(/default/);
      expect(msg).toMatch(/budgets\[0\]\.currency/);
      expect(msg).toMatch(/budgets\[0\]\.limit/);
      expect(msg).toMatch(/budgets\[0\]\.window/);
      expect(msg).toMatch(/alow/);
    }
  });

  it("checks budget references and costs", () => {
    expect(() => parseSlip("version: 1\nname: x\nrules: [{ tool: pay, budget: nope }]")).toThrow(/No budget has id "nope"/);
    expect(() =>
      parseSlip("version: 1\nname: x\nbudgets: [{ id: d, currency: NGN, limit: 1, window: 1d }]\nrules: [{ tool: pay, budget: d }]"),
    ).toThrow(/needs a cost/);
  });

  it("rejects duplicate keys and bad YAML", () => {
    expect(() => parseSlip("version: 1\nname: x\nname: y\n")).toThrow(SlipError);
    expect(() => parseSlip("version: [1\n")).toThrow(/not valid YAML/);
  });

  it("publishes a JSON Schema", () => {
    const schema = slipJsonSchema() as { properties: Record<string, unknown> };
    expect(schema.properties).toHaveProperty("rules");
    expect(schema.properties).toHaveProperty("budgets");
  });
});
