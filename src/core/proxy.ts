import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Slip } from "../slip/schema.js";
import type { CallResultLike, Guard } from "./guard.js";
import { isVisible } from "./policy.js";

type Msg = Record<string, unknown> & { jsonrpc: "2.0"; id?: string | number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: unknown };

const key = (id: string | number) => `${typeof id}:${id}`;

/**
 * A transparent JSON-RPC proxy between an MCP client ("downstream", the agent's
 * app) and an MCP server ("upstream"). Everything passes through untouched
 * except two things: tools/call requests go through the guard, and tools/list
 * answers have the tools the slip never allows taken out.
 */
export class PermitSlipProxy {
  private clientName: string | null = null;
  private listRequests = new Set<string>();
  private forwarded = new Map<string, (outcome: { result: CallResultLike } | { error: unknown }) => void>();
  private held = new Map<string, AbortController>();
  private closed = false;

  constructor(
    private readonly guard: Guard,
    private readonly downstream: Transport,
    private readonly upstream: Transport,
    private readonly opts: { log?: (line: string) => void; onClose?: () => void } = {},
  ) {}

  async start(): Promise<void> {
    this.upstream.onmessage = (m) => this.fromUpstream(m as unknown as Msg);
    this.downstream.onmessage = (m) => this.fromDownstream(m as unknown as Msg);
    this.upstream.onclose = () => this.close("the MCP server stopped");
    this.downstream.onclose = () => this.close("the client disconnected");
    this.upstream.onerror = (e) => this.opts.log?.(`permit-slip: server transport error: ${e.message}`);
    this.downstream.onerror = (e) => this.opts.log?.(`permit-slip: client transport error: ${e.message}`);
    await this.upstream.start();
    await this.downstream.start();
  }

  async close(why = "closing"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.opts.log?.(`permit-slip: stopping (${why})`);
    for (const c of this.held.values()) c.abort();
    await Promise.allSettled([this.upstream.close(), this.downstream.close()]);
    this.opts.onClose?.();
  }

  private send(t: Transport, m: Msg): void {
    if (this.closed) return;
    t.send(m as unknown as JSONRPCMessage).catch((e: Error) => this.opts.log?.(`permit-slip: could not send message: ${e.message}`));
  }

  private fromDownstream(m: Msg): void {
    const isRequest = typeof m.method === "string" && m.id !== undefined;
    if (isRequest && m.method === "initialize") {
      const info = (m.params?.clientInfo ?? {}) as { name?: string; version?: string };
      this.clientName = info.name ? `${info.name}${info.version ? " " + info.version : ""}` : null;
    }
    if (isRequest && m.method === "tools/list") this.listRequests.add(key(m.id!));
    if (isRequest && m.method === "tools/call") {
      void this.gate(m);
      return;
    }
    if (m.method === "notifications/cancelled") {
      const requestId = m.params?.requestId as string | number | undefined;
      if (requestId !== undefined && this.held.has(key(requestId))) {
        this.held.get(key(requestId))!.abort();
        return; // The server never saw it, so don't tell the server.
      }
    }
    this.send(this.upstream, m);
  }

  private fromUpstream(m: Msg): void {
    if (m.id !== undefined && m.method === undefined) {
      const k = key(m.id);
      if (this.listRequests.delete(k) && m.result && Array.isArray(m.result.tools)) {
        const slip: Slip = this.guard.slip;
        m = { ...m, result: { ...m.result, tools: (m.result.tools as { name: string }[]).filter((t) => isVisible(slip, t.name)) } };
      }
      const done = this.forwarded.get(k);
      if (done) {
        this.forwarded.delete(k);
        try {
          done(m.error !== undefined ? { error: m.error } : { result: (m.result ?? {}) as CallResultLike });
        } catch (err) {
          this.opts.log?.(`permit-slip: could not write the log entry: ${(err as Error).message}`);
        }
      }
    }
    this.send(this.downstream, m);
  }

  private async gate(m: Msg): Promise<void> {
    const id = m.id!;
    const k = key(id);
    const params = (m.params ?? {}) as { name?: unknown; arguments?: unknown; _meta?: { progressToken?: string | number } };
    const tool = typeof params.name === "string" ? params.name : "";
    const controller = new AbortController();
    this.held.set(k, controller);
    const progressToken = params._meta?.progressToken;
    let progress = 0;
    try {
      const gate = await this.guard.handle({
        tool,
        args: params.arguments ?? {},
        client: this.clientName,
        signal: controller.signal,
        onWaiting: (message) => {
          this.opts.log?.(`permit-slip: ${message}`);
          if (progressToken !== undefined) {
            this.send(this.downstream, { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: ++progress, message } });
          }
        },
      });
      if (controller.signal.aborted) return; // Cancelled: the client no longer wants an answer.
      if (gate.action === "respond") {
        this.send(this.downstream, { jsonrpc: "2.0", id, result: gate.result as Record<string, unknown> });
      } else {
        this.forwarded.set(k, gate.complete);
        this.send(this.upstream, m);
      }
    } catch (err) {
      // Anything unexpected blocks the call: fail closed.
      this.opts.log?.(`permit-slip: blocked ${tool} after an internal error: ${(err as Error).message}`);
      this.send(this.downstream, {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `permit-slip blocked this call because of an internal error: ${(err as Error).message}` }], isError: true },
      });
    } finally {
      this.held.delete(k);
    }
  }
}
