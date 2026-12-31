import { describe, expect, it } from "vitest";
import { formatMinor, minorDigits, toMinor } from "../src/core/money.js";
import { readPath } from "../src/core/jsonpath.js";
import { matchesAny } from "../src/core/glob.js";

describe("money", () => {
  it("knows each currency's minor units", () => {
    expect(minorDigits("NGN")).toBe(2);
    expect(minorDigits("JPY")).toBe(0);
    expect(minorDigits("KWD")).toBe(3);
  });

  it("turns major units into minor units without floats", () => {
    expect(toMinor(5000, "NGN", "major")).toBe(500000);
    expect(toMinor("49.99", "USD", "major")).toBe(4999);
    expect(toMinor(0.1, "USD", "major")).toBe(10);
    expect(toMinor("1.50", "USD", "major")).toBe(150);
    expect(toMinor(1200, "JPY", "major")).toBe(1200);
    expect(toMinor(250, "NGN", "minor")).toBe(250);
  });

  it("refuses anything that isn't a plain amount", () => {
    for (const bad of [-1, "-5", "1e5", "abc", "", null, undefined, {}, [], NaN, Infinity, "1.234"]) {
      expect(() => toMinor(bad, "USD", "major")).toThrow();
    }
    expect(() => toMinor("1.5", "NGN", "minor")).toThrow();
    expect(() => toMinor(1.5, "JPY", "major")).toThrow();
    expect(() => toMinor("99999999999999999999", "NGN", "minor")).toThrow(/too large/);
  });

  it("formats minor units for people", () => {
    expect(formatMinor(500000, "NGN")).toBe("₦5,000.00");
    expect(formatMinor(4999, "USD")).toBe("$49.99");
    expect(formatMinor(5, "USD")).toBe("$0.05");
    expect(formatMinor(1200, "JPY")).toBe("¥1,200");
  });
});

describe("json paths", () => {
  const doc = { amount: 5, order: { total: "10.00", items: [{ price: 3 }] }, "x-y": 1 };
  it("reads simple paths", () => {
    expect(readPath(doc, "$.amount")).toEqual({ found: true, value: 5 });
    expect(readPath(doc, "$.order.items[0].price")).toEqual({ found: true, value: 3 });
    expect(readPath(doc, "$.x-y")).toEqual({ found: true, value: 1 });
    expect(readPath(doc, "$")).toEqual({ found: true, value: doc });
  });
  it("reports missing paths instead of guessing", () => {
    expect(readPath(doc, "$.nope").found).toBe(false);
    expect(readPath(doc, "$.order.items[3]").found).toBe(false);
    expect(readPath(doc, "$.amount.toString").found).toBe(false);
    expect(readPath(doc, "$.constructor").found).toBe(false);
    expect(readPath(doc, "$..amount").found).toBe(false);
    expect(readPath(doc, "amount").found).toBe(false);
  });
});

describe("tool globs", () => {
  it("matches * and ? only", () => {
    expect(matchesAny("search_products", "search_*")).toBe(true);
    expect(matchesAny("delete", "delete_*")).toBe(false);
    expect(matchesAny("a.b", "a?b")).toBe(true);
    expect(matchesAny("axb", "a.b")).toBe(false);
    expect(matchesAny("x", ["y", "x"])).toBe(true);
  });
});
