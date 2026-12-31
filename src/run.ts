import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ApprovalBroker, type Notifier } from "./approvals/broker.js";
import { ApprovalWebServer } from "./approvals/web.js";
import { WebhookNotifier } from "./approvals/webhook.js";
import { Guard, short } from "./core/guard.js";
import { formatMinor } from "./core/money.js";
import { PermitSlipProxy } from "./core/proxy.js";
import { Store } from "./core/store.js";
import { loadSlip, type LoadedSlip } from "./slip/load.js";

export function defaultDbPath(): string {
  return process.env.PERMIT_SLIP_DB || join(homedir(), ".permit-slip", "permit-slip.db");
}

export interface RunOptions {
  slip: string | LoadedSlip;
  /** The real MCP server to start, and its arguments. */
  command?: string;
  args?: string[];
  /** Or an already-built transport to the server (used by tests). */
  upstream?: Transport;
  /** Transport to the agent's client. Defaults to this process's stdin and stdout. */
  downstream?: Transport;
  db?: string;
  /** Override the web approver's port from the slip. */
  port?: number;
  /** Don't start the approval web page even if the slip lists it. */
  noWeb?: boolean;
  /** Open the approval page in the browser when a call is held. */
  openBrowser?: boolean;
  log?: (line: string) => void;
  pollMs?: number;
}

export interface Running {
  guard: Guard;
  store: Store;
  web?: ApprovalWebServer;
  proxy: PermitSlipProxy;
  stop(): Promise<void>;
  closed: Promise<void>;
}

export async function run(opts: RunOptions): Promise<Running> {
  const log = opts.log ?? ((line: string) => process.stderr.write(line + "\n"));
  const loaded = typeof opts.slip === "string" ? loadSlip(opts.slip) : opts.slip;
  const { slip } = loaded;
  const store = new Store(opts.db ?? defaultDbPath());
  const broker = new ApprovalBroker(store, { pollMs: opts.pollMs, log });

  const webCfg = slip.approvers.find((a) => a.type === "web");
  const hookCfg = slip.approvers.find((a) => a.type === "webhook");
  const cliOn = slip.approvers.some((a) => a.type === "cli");
  const hookSecret = hookCfg ? process.env[hookCfg.secret_env] : undefined;

  let web: ApprovalWebServer | undefined;
  if (webCfg && !opts.noWeb) {
    web = new ApprovalWebServer({ host: webCfg.host, port: opts.port ?? webCfg.port, store, webhookSecret: hookSecret, log });
    await web.start();
  }

  if (hookCfg) {
    if (!hookSecret) {
      log(`permit-slip: the webhook approver is off because ${hookCfg.secret_env} is not set. Set it to a long random secret shared with the receiver.`);
    } else {
      broker.addNotifier(new WebhookNotifier(hookCfg.url, hookSecret, store, { callbackUrl: web?.callbackUrl, log }));
    }
  }

  let lastOpen = 0;
  const stderrNotifier: Notifier = {
    name: "terminal",
    notify(a) {
      const price = a.price ? ` for ${formatMinor(a.price.amount, a.price.currency)}` : "";
      const ways = [web ? `open ${web.url}` : null, cliOn ? `run: permit-slip approve ${short(a.id)}` : null].filter(Boolean).join(", or ");
      log(`permit-slip: approval needed: ${a.tool}${price}. ${a.reason}.${ways ? ` To answer, ${ways}` : ""}`);
      if (opts.openBrowser && web && Date.now() - lastOpen > 30_000) {
        lastOpen = Date.now();
        openInBrowser(web.url, log);
      }
    },
  };
  broker.addNotifier(stderrNotifier);

  const ways = [web ? "open the permit-slip approval page (its link is in permit-slip's output)" : null, cliOn ? "run `permit-slip approve <id>`" : null, hookCfg && hookSecret ? "answer the approval request sent to them" : null].filter(Boolean) as string[];
  const guard = new Guard({
    slip: loaded,
    store,
    broker,
    log,
    howToApprove: (id) => (ways.length ? `They can ${ways.join(", or ").replace("<id>", short(id))}.` : "No approver is set up in the slip, so it can't be approved."),
  });

  const upstream =
    opts.upstream ??
    new StdioClientTransport({
      command: requireCommand(opts.command),
      args: opts.args ?? [],
      env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string")),
      stderr: "inherit",
    });
  const downstream = opts.downstream ?? new StdioServerTransport();

  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  const proxy = new PermitSlipProxy(guard, downstream, upstream, {
    log,
    onClose: () => {
      void web?.stop();
      try {
        store.close();
      } catch {
        /* already closed */
      }
      resolveClosed();
    },
  });
  await proxy.start();

  const expires = slip.expires ? `, expires ${slip.expires}` : "";
  log(`permit-slip: enforcing slip "${slip.name}" (${slip.rules.length} rules${expires}). Log: ${store.path}`);
  if (web) log(`permit-slip: approval page: ${web.url}`);

  return { guard, store, web, proxy, closed, stop: () => proxy.close("stopped") };
}

function requireCommand(cmd: string | undefined): string {
  if (!cmd) throw new Error("Give the MCP server to wrap after --, for example: permit-slip --slip slip.yaml -- node server.js");
  return cmd;
}

export function openInBrowser(url: string, log: (l: string) => void): void {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", '""', url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true, windowsVerbatimArguments: process.platform === "win32" });
    child.on("error", () => log("permit-slip: could not open a browser; open the approval page link yourself"));
    child.unref();
  } catch {
    log("permit-slip: could not open a browser; open the approval page link yourself");
  }
}
