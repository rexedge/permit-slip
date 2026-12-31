#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { short } from "./core/guard.js";
import { formatMinor } from "./core/money.js";
import { Store, type LogEntry } from "./core/store.js";
import { defaultDbPath, run } from "./run.js";
import { loadSlip, SlipError } from "./slip/load.js";
import { slipJsonSchema } from "./slip/schema.js";
import { EXAMPLE_SLIP } from "./slip/example.js";
import { VERSION } from "./version.js";

const HELP = `permit-slip ${VERSION}: a permission slip for AI agents, in front of any MCP server.

Usage:
  permit-slip --slip <file> [options] -- <server command> [args...]
      Run the MCP server behind permit-slip. Point your agent's MCP client at this command.
      --db <file>        Where to keep the log, budgets and approvals (default ${defaultDbPath()})
      --port <n>         Port for the approval page (default from the slip, usually 7788)
      --no-web           Don't start the approval page
      --open             Open the approval page in your browser when a call is held

  permit-slip check <slip>            Check a slip file and show what it allows
  permit-slip init [file]             Write an example slip (default slip.yaml)
  permit-slip pending                 List calls waiting for a yes
  permit-slip approve <id> [--as name]
  permit-slip reject <id> [--as name]
  permit-slip log [--tool t] [--limit n] [--json]
                                      Show the action log (--json prints JSON lines)
  permit-slip verify                  Check the log has not been changed or cut
  permit-slip schema                  Print the slip file's JSON Schema
  permit-slip --version | --help

Commands that read the log take --db too, or use PERMIT_SLIP_DB.
`;

const out = (s: string) => process.stdout.write(s + "\n");
const err = (s: string) => process.stderr.write(s + "\n");

// Piping into head or similar closes stdout early; that's not an error.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(0);
  throw e;
});

async function main(argv: string[]): Promise<number> {
  const dash = argv.indexOf("--");
  const own = dash === -1 ? argv : argv.slice(0, dash);
  const server = dash === -1 ? [] : argv.slice(dash + 1);
  const first = own[0];

  if (first === "--version" || first === "-v") return out(VERSION), 0;
  if (first === "--help" || first === "-h" || own.length === 0) return out(HELP), 0;

  const commands: Record<string, (args: string[]) => Promise<number> | number> = {
    check: cmdCheck,
    init: cmdInit,
    pending: cmdPending,
    approve: (a) => cmdDecide(a, "approved"),
    reject: (a) => cmdDecide(a, "rejected"),
    log: cmdLog,
    verify: cmdVerify,
    schema: () => (out(JSON.stringify(slipJsonSchema(), null, 2)), 0),
  };
  if (first && !first.startsWith("-")) {
    const fn = commands[first];
    if (!fn) {
      err(`Unknown command "${first}". Run permit-slip --help.`);
      return 2;
    }
    return fn(own.slice(1));
  }
  return cmdRun(own, server);
}

async function cmdRun(args: string[], server: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { slip: { type: "string", short: "s" }, db: { type: "string" }, port: { type: "string" }, "no-web": { type: "boolean" }, open: { type: "boolean" } },
    strict: true,
  });
  if (!values.slip) {
    err("Give a slip file with --slip. Run permit-slip init to write an example.");
    return 2;
  }
  if (server.length === 0) {
    err("Give the MCP server to wrap after --, for example:\n  permit-slip --slip slip.yaml -- node server.js");
    return 2;
  }
  const port = values.port !== undefined ? Number(values.port) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    err(`--port must be a number from 0 to 65535`);
    return 2;
  }
  const running = await run({
    slip: values.slip,
    command: server[0],
    args: server.slice(1),
    db: values.db,
    port,
    noWeb: values["no-web"],
    openBrowser: values.open,
  });
  const stop = () => void running.stop();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await running.closed;
  // The client's stdin may still be open; nothing is left to do, so leave.
  process.exit(0);
}

function cmdCheck(args: string[]): number {
  const path = args[0];
  if (!path) return err("Usage: permit-slip check <slip>"), 2;
  const { slip, hash } = loadSlip(path);
  out(`${path} is a valid slip.`);
  out(`  name: ${slip.name}${slip.expires ? `, expires ${slip.expires}` : ""}`);
  out(`  anything not named: ${slip.default}`);
  for (const b of slip.budgets) out(`  budget ${b.id}: ${formatMinor(b.limit, b.currency)} per ${b.window}`);
  slip.rules.forEach((r, i) => {
    const tools = Array.isArray(r.tool) ? r.tool.join(", ") : r.tool;
    const parts: string[] = [];
    if (!r.allow) parts.push("blocked");
    else {
      parts.push(r.ask === "always" ? "ask every time" : r.ask === "irreversible" ? "ask if it can't be undone" : "allowed");
      if (r.cost) parts.push(`priced from ${r.cost.amount} (${r.cost.unit} units)`);
      if (r.max_per_call !== undefined && r.cost && !r.cost.currency.startsWith("$")) parts.push(`at most ${formatMinor(r.max_per_call, r.cost.currency)} a call`);
      if (r.budget) parts.push(`counts against ${[r.budget].flat().join(", ")}`);
      if (r.cost) parts.push(`over the limit: ${r.over_budget}`);
      if (r.undo) parts.push(`undo with ${r.undo.tool}`);
      if (r.undo === false) parts.push("can't be undone");
    }
    out(`  ${i + 1}. ${tools}: ${parts.join("; ")}`);
  });
  out(`  approvals: ${slip.approvers.map((a) => a.type).join(", ") || "none"}, ${slip.approval_mode} mode, timeout ${slip.approval_timeout}`);
  out(`  sha256 ${hash}`);
  return 0;
}

function cmdInit(args: string[]): number {
  const path = args[0] ?? "slip.yaml";
  if (existsSync(path)) return err(`${path} already exists, so I left it alone.`), 1;
  writeFileSync(path, EXAMPLE_SLIP, { flag: "wx" });
  out(`Wrote ${path}. Edit the tool names to match your MCP server, then run: permit-slip check ${path}`);
  return 0;
}

type OptionSpec = Record<string, { type: "string" | "boolean"; short?: string }>;

function dbFrom(args: string[], extra: OptionSpec = {}) {
  const parsed = parseArgs({ args, options: { db: { type: "string" }, ...extra }, allowPositionals: true, strict: true });
  const values = parsed.values as Record<string, unknown>;
  return { store: new Store(String(values.db ?? defaultDbPath())), values, positionals: parsed.positionals };
}

function cmdPending(args: string[]): number {
  const { store } = dbFrom(args);
  store.expireStale();
  const rows = store.pendingApprovals();
  if (!rows.length) return out("Nothing is waiting for a yes."), 0;
  for (const a of rows) {
    const left = Math.max(0, Math.round((a.expires_at - Date.now()) / 1000));
    out(`${short(a.id)}  ${a.tool}${a.price ? `  ${formatMinor(a.price.amount, a.price.currency)}` : ""}  (${left}s left)`);
    out(`          ${a.reason}`);
    out(`          args: ${JSON.stringify(a.args)}`);
  }
  out(`\nAnswer with: permit-slip approve <id>  or  permit-slip reject <id>`);
  return 0;
}

function cmdDecide(args: string[], status: "approved" | "rejected"): number {
  const { store, values, positionals } = dbFrom(args, { as: { type: "string" } });
  const id = positionals[0];
  if (!id) return err(`Usage: permit-slip ${status === "approved" ? "approve" : "reject"} <id>`), 2;
  const row = store.findApproval(id);
  if (!row) return err(`No single approval starts with "${id}". Run permit-slip pending to see the ids.`), 1;
  const who = `cli${values.as ? `:${String(values.as)}` : ""}`;
  const res = store.decideApproval(row.id, status, who);
  if (!res.ok) return err(res.why), 1;
  out(`${status === "approved" ? "Approved" : "Rejected"} ${row.tool}${row.price ? ` for ${formatMinor(row.price.amount, row.price.currency)}` : ""} (${short(row.id)}).`);
  return 0;
}

function cmdLog(args: string[]): number {
  const { store, values } = dbFrom(args, { tool: { type: "string" }, limit: { type: "string" }, json: { type: "boolean" }, decision: { type: "string" } });
  const entries = store.entries({ tool: values.tool as string | undefined, decision: values.decision as string | undefined, limit: values.limit ? Number(values.limit) : undefined });
  if (values.json) {
    for (const e of entries) out(JSON.stringify(e));
    return 0;
  }
  if (!entries.length) return out("The log is empty."), 0;
  for (const e of entries) out(formatEntry(e));
  return 0;
}

function formatEntry(e: LogEntry): string {
  const price = e.price ? ` ${formatMinor(e.price.amount, e.price.currency)}` : "";
  const who = e.approver ? ` by ${e.approver}` : "";
  const undo = e.undo ? `  undo: ${e.undo.tool} ${JSON.stringify(e.undo.args)}` : e.undo === false ? "  (no undo)" : "";
  return `#${e.seq} ${e.ts}  ${e.tool}${price}  ${e.decision}${who}  ${e.result}${undo}\n     ${e.reason}`;
}

function cmdVerify(args: string[]): number {
  const { store } = dbFrom(args);
  const res = store.verify();
  if (res.ok) {
    out(`The log is intact: ${res.count} entries, head ${res.head.slice(0, 16)}…`);
    return 0;
  }
  err(`The log has been tampered with at entry #${res.seq}: ${res.problem}.`);
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    if (e instanceof SlipError) err(e.message);
    else if (e && typeof e === "object" && "code" in e && String((e as { code: string }).code).startsWith("ERR_PARSE_ARGS")) err(`${(e as unknown as Error).message}. Run permit-slip --help.`);
    else err(`permit-slip: ${(e as Error)?.message ?? String(e)}`);
    process.exitCode = 1;
  },
);
