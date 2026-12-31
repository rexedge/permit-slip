import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Store } from "../core/store.js";
import { SIGNATURE_HEADER } from "./signing.js";
import { applySignedDecision } from "./webhook.js";
import { PAGE_HTML } from "./page.js";

export interface WebServerOptions {
  host: string;
  port: number;
  store: Store;
  /** Shared secret for signed answers at /hooks/decision. Without it that route is off. */
  webhookSecret?: string;
  log?: (line: string) => void;
}

/**
 * The local approval page. It only listens on loopback, checks the Host
 * header (against DNS rebinding) and needs a per-run token on every API call,
 * sent in a custom header so another website can't post to it from a browser.
 */
export class ApprovalWebServer {
  readonly token = randomBytes(18).toString("base64url");
  private server?: Server;
  private address?: AddressInfo;

  constructor(private readonly opts: WebServerOptions) {}

  get url(): string {
    if (!this.address) throw new Error("server not started");
    const host = this.address.family === "IPv6" ? `[${this.address.address}]` : this.address.address;
    return `http://${host}:${this.address.port}/#t=${this.token}`;
  }

  get callbackUrl(): string | undefined {
    if (!this.address || !this.opts.webhookSecret) return undefined;
    const host = this.address.family === "IPv6" ? `[${this.address.address}]` : this.address.address;
    return `http://${host}:${this.address.port}/hooks/decision`;
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      this.handle(req, res).catch((err: Error) => {
        this.opts.log?.(`permit-slip web: ${err.message}`);
        if (!res.headersSent) send(res, 500, { error: "internal error" });
      });
    });
    const listen = (port: number) =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, this.opts.host, () => {
          server.off("error", reject);
          resolve();
        });
      });
    try {
      await listen(this.opts.port);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE" || this.opts.port === 0) throw err;
      this.opts.log?.(`permit-slip: port ${this.opts.port} is busy, using a free one instead`);
      await listen(0);
    }
    this.server = server;
    this.address = server.address() as AddressInfo;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
  }

  private hostAllowed(req: IncomingMessage): boolean {
    const host = (req.headers.host ?? "").toLowerCase();
    const port = this.address?.port;
    return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host);
  }

  private tokenOk(req: IncomingMessage): boolean {
    const given = Buffer.from(String(req.headers["x-permit-slip-token"] ?? ""));
    const want = Buffer.from(this.token);
    return given.length === want.length && timingSafeEqual(given, want);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.hostAllowed(req)) return send(res, 403, { error: "unexpected host" });
    const url = new URL(req.url ?? "/", "http://local");
    const { store } = this.opts;

    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      });
      res.end(PAGE_HTML);
      return;
    }

    if (req.method === "POST" && url.pathname === "/hooks/decision") {
      if (!this.opts.webhookSecret) return send(res, 404, { error: "no webhook approver is set up" });
      const body = await readBody(req);
      const refused = applySignedDecision(store, body, req.headers[SIGNATURE_HEADER] as string | undefined, this.opts.webhookSecret, "webhook");
      return refused ? send(res, 400, { error: refused }) : send(res, 200, { ok: true });
    }

    if (url.pathname.startsWith("/api/")) {
      if (!this.tokenOk(req)) return send(res, 401, { error: "missing or wrong token" });

      if (req.method === "GET" && url.pathname === "/api/pending") {
        store.expireStale();
        return send(res, 200, { now: Date.now(), pending: store.pendingApprovals() });
      }
      if (req.method === "GET" && url.pathname === "/api/log") {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 30) || 30));
        return send(res, 200, { entries: store.entries({ limit }) });
      }
      const m = /^\/api\/approvals\/([0-9a-f-]{36})\/(approve|reject)$/.exec(url.pathname);
      if (req.method === "POST" && m) {
        const result = store.decideApproval(m[1]!, m[2] === "approve" ? "approved" : "rejected", "web page");
        return result.ok ? send(res, 200, { ok: true }) : send(res, 409, { error: result.why });
      }
    }
    send(res, 404, { error: "not found" });
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, max = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
