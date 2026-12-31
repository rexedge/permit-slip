import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "./canonical.js";

type SqliteModule = typeof import("node:sqlite");

let sqlite: SqliteModule | undefined;
function loadSqlite(): SqliteModule {
  if (!sqlite) {
    // node:sqlite is built into Node 22.13+. It prints an "experimental" warning
    // on first load; hide just that one so it doesn't look like a fault.
    const original = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      const text = typeof warning === "string" ? warning : warning.message;
      if (/SQLite is an experimental feature/.test(text)) return;
      return (original as (...a: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
      sqlite = process.getBuiltinModule("node:sqlite") as SqliteModule | undefined;
    } finally {
      process.emitWarning = original;
    }
    if (!sqlite) throw new Error("permit-slip needs Node 22.13 or newer (node:sqlite was not found)");
  }
  return sqlite;
}

export const GENESIS_HASH = "0".repeat(64);

export type Decision = "allow" | "deny" | "approved" | "rejected" | "timeout";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "cancelled" | "used";

export interface PriceRecord {
  amount: number;
  currency: string;
  budgets: { id: string; spentBefore: number; limit: number; window: string }[];
}

export interface UndoPlan {
  tool: string;
  args: Record<string, unknown>;
}

export interface LogEntryInput {
  id: string;
  ts: string;
  session: string;
  client: string | null;
  slip_hash: string;
  tool: string;
  args: unknown;
  price: PriceRecord | null;
  decision: Decision;
  reason: string;
  approval_id: string | null;
  approver: string | null;
  result: "ok" | "error" | "not_sent";
  undo: UndoPlan | null | false;
}

export interface LogEntry extends LogEntryInput {
  seq: number;
  prev_hash: string;
  hash: string;
}

export interface ApprovalRow {
  id: string;
  created_at: number;
  expires_at: number;
  session: string;
  tool: string;
  args: unknown;
  args_hash: string;
  price: PriceRecord | null;
  reason: string;
  note: string | null;
  status: ApprovalStatus;
  decided_at: number | null;
  decided_by: string | null;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS spend (
  id TEXT PRIMARY KEY,
  budget_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  at INTEGER NOT NULL,
  session TEXT NOT NULL,
  call_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','spent','released'))
);
CREATE INDEX IF NOT EXISTS spend_budget_at ON spend (budget_id, at);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  session TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  price_json TEXT,
  reason TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired','cancelled','used')),
  decided_at INTEGER,
  decided_by TEXT
);
CREATE INDEX IF NOT EXISTS approvals_status ON approvals (status);
CREATE TABLE IF NOT EXISTS log (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  ts TEXT NOT NULL,
  session TEXT NOT NULL,
  client TEXT,
  slip_hash TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  price_json TEXT,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL,
  approval_id TEXT,
  approver TEXT,
  result TEXT NOT NULL,
  undo_json TEXT,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS log_no_update BEFORE UPDATE ON log
  BEGIN SELECT RAISE(ABORT, 'permit-slip log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS log_no_delete BEFORE DELETE ON log
  BEGIN SELECT RAISE(ABORT, 'permit-slip log is append-only'); END;
`;

/** The fields that go into an entry's hash, in a fixed shape. */
export function entryHash(prevHash: string, e: LogEntryInput): string {
  const body = canonicalJson({
    id: e.id,
    ts: e.ts,
    session: e.session,
    client: e.client,
    slip_hash: e.slip_hash,
    tool: e.tool,
    args: e.args,
    price: e.price,
    decision: e.decision,
    reason: e.reason,
    approval_id: e.approval_id,
    approver: e.approver,
    result: e.result,
    undo: e.undo,
  });
  return createHash("sha256").update(prevHash).update("\n").update(body).digest("hex");
}

export class Store {
  readonly db: DatabaseSync;

  constructor(readonly path: string) {
    const { DatabaseSync } = loadSqlite();
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---- spending --------------------------------------------------------

  /** Total reserved or spent against a budget since `sinceMs`, or within one session for "task" budgets. */
  spentSince(budgetId: string, sinceMs: number | null, session: string): number {
    const row = (
      sinceMs === null
        ? this.db
            .prepare(`SELECT COALESCE(SUM(amount),0) AS total FROM spend WHERE budget_id = ? AND session = ? AND status != 'released'`)
            .get(budgetId, session)
        : this.db
            .prepare(`SELECT COALESCE(SUM(amount),0) AS total FROM spend WHERE budget_id = ? AND at > ? AND status != 'released'`)
            .get(budgetId, sinceMs)
    ) as { total: number };
    return Number(row.total);
  }

  reserve(budgetId: string, currency: string, amount: number, session: string, callId: string, at = Date.now()): string {
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO spend (id, budget_id, currency, amount, at, session, call_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved')`)
      .run(id, budgetId, currency, amount, at, session, callId);
    return id;
  }

  settle(callId: string, outcome: "spent" | "released"): void {
    this.db.prepare(`UPDATE spend SET status = ? WHERE call_id = ? AND status = 'reserved'`).run(outcome, callId);
  }

  /** Reservations left behind by a crash are counted as spent: the call may have gone through. */
  settleOrphans(session: string): void {
    this.db.prepare(`UPDATE spend SET status = 'spent' WHERE status = 'reserved' AND session != ?`).run(session);
  }

  // ---- approvals -------------------------------------------------------

  createApproval(a: Omit<ApprovalRow, "status" | "decided_at" | "decided_by">): void {
    this.db
      .prepare(
        `INSERT INTO approvals (id, created_at, expires_at, session, tool, args_json, args_hash, price_json, reason, note, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      )
      .run(a.id, a.created_at, a.expires_at, a.session, a.tool, JSON.stringify(a.args), a.args_hash, a.price ? JSON.stringify(a.price) : null, a.reason, a.note);
  }

  /**
   * Record a human's answer. Only a pending, unexpired approval can change, and
   * only once, so two approvers racing can't both win.
   */
  decideApproval(id: string, status: "approved" | "rejected", by: string, now = Date.now()): { ok: true } | { ok: false; why: string } {
    const res = this.db
      .prepare(`UPDATE approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending' AND expires_at > ?`)
      .run(status, now, by, id, now);
    if (Number(res.changes) === 1) return { ok: true };
    const row = this.getApproval(id);
    if (!row) return { ok: false, why: `No approval with id ${id}` };
    if (row.status !== "pending") return { ok: false, why: `Approval ${id} is already ${row.status}` };
    return { ok: false, why: `Approval ${id} has expired` };
  }

  closeApproval(id: string, status: "expired" | "cancelled", now = Date.now()): void {
    this.db.prepare(`UPDATE approvals SET status = ?, decided_at = ?, decided_by = 'permit-slip' WHERE id = ? AND status = 'pending'`).run(status, now, id);
  }

  /** Mark an approved request as used, so one yes covers exactly one call. */
  useApproval(id: string): boolean {
    const res = this.db.prepare(`UPDATE approvals SET status = 'used' WHERE id = ? AND status = 'approved'`).run(id);
    return Number(res.changes) === 1;
  }

  /** For retry mode: an approval for this exact call (same session, tool and arguments), if one exists. */
  findApprovalFor(session: string, tool: string, argsHash: string, now = Date.now()): ApprovalRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM approvals WHERE session = ? AND tool = ? AND args_hash = ?
           AND (status = 'approved' OR (status = 'pending' AND expires_at > ?) OR status = 'rejected')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(session, tool, argsHash, now) as Record<string, unknown> | undefined;
    return row ? toApproval(row) : undefined;
  }

  expireStale(now = Date.now()): void {
    this.db.prepare(`UPDATE approvals SET status = 'expired', decided_at = ?, decided_by = 'permit-slip' WHERE status = 'pending' AND expires_at <= ?`).run(now, now);
  }

  getApproval(id: string): ApprovalRow | undefined {
    const row = this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? toApproval(row) : undefined;
  }

  /** Accepts a full id or a unique prefix of at least 6 characters, for the CLI. */
  findApproval(idOrPrefix: string): ApprovalRow | undefined {
    const exact = this.getApproval(idOrPrefix);
    if (exact) return exact;
    if (idOrPrefix.length < 6) return undefined;
    const rows = this.db.prepare(`SELECT * FROM approvals WHERE id LIKE ? LIMIT 2`).all(`${idOrPrefix.replace(/[%_]/g, "")}%`) as Record<string, unknown>[];
    return rows.length === 1 ? toApproval(rows[0]!) : undefined;
  }

  pendingApprovals(now = Date.now()): ApprovalRow[] {
    const rows = this.db.prepare(`SELECT * FROM approvals WHERE status = 'pending' AND expires_at > ? ORDER BY created_at`).all(now) as Record<string, unknown>[];
    return rows.map(toApproval);
  }

  // ---- audit log -------------------------------------------------------

  append(e: LogEntryInput): LogEntry {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const last = this.db.prepare(`SELECT hash FROM log ORDER BY seq DESC LIMIT 1`).get() as { hash: string } | undefined;
      const prev = last?.hash ?? GENESIS_HASH;
      const hash = entryHash(prev, e);
      const res = this.db
        .prepare(
          `INSERT INTO log (id, ts, session, client, slip_hash, tool, args_json, price_json, decision, reason, approval_id, approver, result, undo_json, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          e.id,
          e.ts,
          e.session,
          e.client,
          e.slip_hash,
          e.tool,
          JSON.stringify(e.args),
          e.price ? JSON.stringify(e.price) : null,
          e.decision,
          e.reason,
          e.approval_id,
          e.approver,
          e.result,
          e.undo === null ? null : JSON.stringify(e.undo),
          prev,
          hash,
        );
      this.db.exec("COMMIT");
      return { ...e, seq: Number(res.lastInsertRowid), prev_hash: prev, hash };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  entries(opts: { tool?: string; decision?: string; limit?: number; afterSeq?: number } = {}): LogEntry[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts.tool) {
      where.push("tool = ?");
      params.push(opts.tool);
    }
    if (opts.decision) {
      where.push("decision = ?");
      params.push(opts.decision);
    }
    if (opts.afterSeq !== undefined) {
      where.push("seq > ?");
      params.push(opts.afterSeq);
    }
    const sql = `SELECT * FROM log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seq ${opts.limit ? "DESC LIMIT " + Math.max(1, Math.floor(opts.limit)) : "ASC"}`;
    const rows = (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(toEntry);
    return opts.limit ? rows.reverse() : rows;
  }

  /** Walk the whole chain. Any edited, removed or reordered entry breaks it. */
  verify(): { ok: true; count: number; head: string } | { ok: false; count: number; seq: number; problem: string } {
    const rows = this.db.prepare(`SELECT * FROM log ORDER BY seq ASC`).all() as Record<string, unknown>[];
    let prev = GENESIS_HASH;
    let lastSeq = 0;
    for (const raw of rows) {
      const e = toEntry(raw);
      if (e.seq !== lastSeq + 1) return { ok: false, count: rows.length, seq: e.seq, problem: `entry ${lastSeq + 1} is missing` };
      if (e.prev_hash !== prev) return { ok: false, count: rows.length, seq: e.seq, problem: "it does not point at the entry before it" };
      const expected = entryHash(prev, e);
      if (expected !== e.hash) return { ok: false, count: rows.length, seq: e.seq, problem: "its contents were changed after it was written" };
      prev = e.hash;
      lastSeq = e.seq;
    }
    return { ok: true, count: rows.length, head: prev };
  }
}

function parseJson(v: unknown): unknown {
  return typeof v === "string" ? JSON.parse(v) : null;
}

function toApproval(r: Record<string, unknown>): ApprovalRow {
  return {
    id: String(r.id),
    created_at: Number(r.created_at),
    expires_at: Number(r.expires_at),
    session: String(r.session),
    tool: String(r.tool),
    args: parseJson(r.args_json),
    args_hash: String(r.args_hash),
    price: parseJson(r.price_json) as PriceRecord | null,
    reason: String(r.reason),
    note: r.note === null ? null : String(r.note),
    status: r.status as ApprovalStatus,
    decided_at: r.decided_at === null ? null : Number(r.decided_at),
    decided_by: r.decided_by === null ? null : String(r.decided_by),
  };
}

function toEntry(r: Record<string, unknown>): LogEntry {
  return {
    seq: Number(r.seq),
    id: String(r.id),
    ts: String(r.ts),
    session: String(r.session),
    client: r.client === null ? null : String(r.client),
    slip_hash: String(r.slip_hash),
    tool: String(r.tool),
    args: parseJson(r.args_json),
    price: parseJson(r.price_json) as PriceRecord | null,
    decision: r.decision as Decision,
    reason: String(r.reason),
    approval_id: r.approval_id === null ? null : String(r.approval_id),
    approver: r.approver === null ? null : String(r.approver),
    result: r.result as LogEntry["result"],
    undo: r.undo_json === null ? null : (JSON.parse(String(r.undo_json)) as UndoPlan | false),
    prev_hash: String(r.prev_hash),
    hash: String(r.hash),
  };
}
