import { describe, expect, it } from "vitest";
import { Store, type LogEntryInput } from "../src/core/store.js";
import { makeRedactor, REDACTED } from "../src/core/redact.js";
import { sign, verifySignature } from "../src/approvals/signing.js";

const entry = (n: number): LogEntryInput => ({
  id: `call-${n}`,
  ts: new Date(1_700_000_000_000 + n).toISOString(),
  session: "s",
  client: "test",
  slip_hash: "h",
  tool: "pay",
  args: { amount: n },
  price: { amount: n, currency: "NGN", budgets: [] },
  decision: "allow",
  reason: "ok",
  approval_id: null,
  approver: null,
  result: "ok",
  undo: { tool: "refund", args: { id: n } },
});

describe("audit log", () => {
  it("chains each entry to the one before", () => {
    const s = new Store(":memory:");
    const a = s.append(entry(1));
    const b = s.append(entry(2));
    expect(b.prev_hash).toBe(a.hash);
    expect(s.verify()).toMatchObject({ ok: true, count: 2, head: b.hash });
  });

  it("refuses updates and deletes", () => {
    const s = new Store(":memory:");
    s.append(entry(1));
    expect(() => s.db.exec("UPDATE log SET reason = 'x'")).toThrow(/append-only/);
    expect(() => s.db.exec("DELETE FROM log")).toThrow(/append-only/);
  });

  it("detects an edited entry even if someone gets past the triggers", () => {
    const s = new Store(":memory:");
    for (let i = 1; i <= 3; i++) s.append(entry(i));
    s.db.exec("DROP TRIGGER log_no_update");
    s.db.exec(`UPDATE log SET args_json = '{"amount":999}' WHERE seq = 2`);
    expect(s.verify()).toMatchObject({ ok: false, seq: 2, problem: expect.stringMatching(/changed/) });
  });

  it("detects a removed entry", () => {
    const s = new Store(":memory:");
    for (let i = 1; i <= 3; i++) s.append(entry(i));
    s.db.exec("DROP TRIGGER log_no_delete");
    s.db.exec("DELETE FROM log WHERE seq = 2");
    expect(s.verify()).toMatchObject({ ok: false, seq: 3 });
  });
});

describe("approvals", () => {
  const base = { created_at: Date.now(), session: "s", tool: "pay", args: {}, args_hash: "x", price: null, reason: "r", note: null };

  it("can be answered once", () => {
    const s = new Store(":memory:");
    s.createApproval({ ...base, id: "a1", expires_at: Date.now() + 10_000 });
    expect(s.decideApproval("a1", "approved", "me")).toEqual({ ok: true });
    expect(s.decideApproval("a1", "rejected", "you")).toMatchObject({ ok: false, why: expect.stringMatching(/already approved/) });
  });

  it("can't be answered after it expires", () => {
    const s = new Store(":memory:");
    s.createApproval({ ...base, id: "a2", expires_at: Date.now() - 1 });
    expect(s.decideApproval("a2", "approved", "me")).toMatchObject({ ok: false, why: expect.stringMatching(/expired/) });
  });

  it("finds an approval by a unique prefix", () => {
    const s = new Store(":memory:");
    s.createApproval({ ...base, id: "abcdef12-0000-0000-0000-000000000000", expires_at: Date.now() + 1000 });
    expect(s.findApproval("abcdef12")?.id).toMatch(/^abcdef12/);
    expect(s.findApproval("abc")).toBeUndefined();
  });
});

describe("spending", () => {
  it("counts reserved and spent, not released", () => {
    const s = new Store(":memory:");
    s.reserve("b", "NGN", 100, "s1", "c1");
    s.reserve("b", "NGN", 50, "s1", "c2");
    s.settle("c2", "released");
    s.reserve("b", "NGN", 25, "s2", "c3");
    expect(s.spentSince("b", 0, "s1")).toBe(125);
    expect(s.spentSince("b", null, "s1")).toBe(100);
    expect(s.spentSince("b", Date.now() + 1, "s1")).toBe(0);
  });
});

describe("redaction", () => {
  const redact = makeRedactor(["account_number"]);
  it("hides secret keys at any depth", () => {
    expect(redact({ password: "x", nested: { Api_Key: "k", account_number: "0123456789", ok: 1 } })).toEqual({
      password: REDACTED,
      nested: { Api_Key: REDACTED, account_number: REDACTED, ok: 1 },
    });
  });
  it("masks card numbers and tokens inside text", () => {
    expect(redact({ note: "card 4242 4242 4242 4242 thanks" })).toEqual({ note: `card ${REDACTED} thanks` });
    expect(redact({ note: "order 1234567890123" })).toEqual({ note: "order 1234567890123" });
    expect(redact("Bearer abcdefghijklmnop")).toBe(`Bearer ${REDACTED}`);
    expect(redact("key sk_live_abcdefgh12345678")).toBe(`key ${REDACTED}`);
  });
});

describe("webhook signatures", () => {
  it("verifies a fresh signature and rejects old or changed ones", () => {
    const now = 1_800_000_000;
    const sig = sign('{"a":1}', "secret", now);
    expect(verifySignature('{"a":1}', sig, "secret", now + 10)).toBe(true);
    expect(verifySignature('{"a":2}', sig, "secret", now)).toBe(false);
    expect(verifySignature('{"a":1}', sig, "other", now)).toBe(false);
    expect(verifySignature('{"a":1}', sig, "secret", now + 301)).toBe(false);
    expect(verifySignature('{"a":1}', null, "secret", now)).toBe(false);
    expect(verifySignature('{"a":1}', "t=x,v1=zz", "secret", now)).toBe(false);
  });
});
