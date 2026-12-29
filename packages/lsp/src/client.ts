/** Generic LSP client: JSON-RPC request/notification API + handshake. */

import { LspResponseError } from './response-error';
import type { LspTransport } from './transport';

export interface InitializeParams {
  processId: number | null;
  rootUri: string;
  capabilities: Record<string, unknown>;
  [key: string]: unknown;
}

export interface InitializeResult {
  capabilities: Record<string, unknown>;
  [key: string]: unknown;
}

/** Handler for a server→client Request of a specific method. See {@link LspClient.onServerRequest}. */
export type RequestHandler = (params: unknown) => unknown | Promise<unknown>;

const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

/**
 * Generic LSP client over a {@link LspTransport}. Provides request/notification
 * send/receive pairs mirroring JSON-RPC, plus an `initialize` handshake.
 *
 * `request` auto-assigns an id and tracks the pending Promise; `notify` sends
 * without id. `onServerRequest` / `onServerNotification` register per-method
 * handlers for incoming messages: server Requests get an auto-Response
 * (result/error), unregistered methods get `MethodNotFound` (-32601).
 *
 * Once the transport reports the connection gone, every pending request
 * rejects — with the error that broke it, or `lsp connection closed` when it
 * merely ended — and so does every later one.
 */
export class LspClient {
  private readonly transport: LspTransport;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly reqHandlers = new Map<string, RequestHandler>();
  private readonly notifHandlers = new Map<string, (params: unknown) => void>();
  #serverCapabilities: Record<string, unknown> = {};
  /** Set once the connection is gone: what every pending and later request rejects with. */
  private closeReason: Error | null = null;

  constructor(transport: LspTransport) {
    this.transport = transport;
    this.transport.onMessage(msg => this.onMessage(msg));
    this.transport.onClose(reason => this.onClose(reason));
  }

  /** Server capabilities captured by {@link start}. Empty before handshake. */
  get serverCapabilities(): Record<string, unknown> {
    return this.#serverCapabilities;
  }

  /** Perform `initialize` + `initialized` handshake; store server capabilities. `partial` overrides defaults. */
  async start(partial?: Partial<InitializeParams>): Promise<void> {
    const params: InitializeParams = {
      processId: null,
      rootUri: 'file:///',
      capabilities: {},
      ...(partial as Partial<InitializeParams> | undefined),
    };
    const result = await this.request<InitializeResult>('initialize', params);
    this.#serverCapabilities = result?.capabilities ? result.capabilities : {};
    this.notify('initialized', {});
  }

  /** Send a client→server Request (auto id) and await the matching Response. Rejects with an {@link LspResponseError} on an error Response, and at once once the connection is gone. */
  request<T>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      if (this.closeReason) {
        reject(this.closeReason);
        return;
      }
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** Send a client→server Notification (no id, no reply expected). Dropped once the connection is gone. */
  notify(method: string, params: unknown): void {
    if (this.closeReason) return;
    this.send({ jsonrpc: '2.0', method, params });
  }

  /**
   * Register a handler for server→client Requests of `method`.
   * Handler return value → auto-sent `{jsonrpc, id, result}`; `return null` is
   * a valid (empty) result — useful for an automatic no-data ACK; throw / reject
   * → `{jsonrpc, id, error:{code:-32603, ...}}`. Unregistered method →
   * `MethodNotFound` (-32601). One handler per method; re-registering replaces.
   * Returns an unsubscribe function.
   */
  onServerRequest(method: string, handler: RequestHandler): () => void {
    this.reqHandlers.set(method, handler);
    return () => {
      if (this.reqHandlers.get(method) === handler) {
        this.reqHandlers.delete(method);
      }
    };
  }

  /**
   * Register a listener for server→client Notifications of `method`.
   * One handler per method; re-registering replaces.
   * Returns an unsubscribe function.
   */
  onServerNotification(method: string, handler: (params: unknown) => void): () => void {
    this.notifHandlers.set(method, handler);
    return () => {
      if (this.notifHandlers.get(method) === handler) {
        this.notifHandlers.delete(method);
      }
    };
  }

  // ---- Internal ----

  private send(msg: Record<string, unknown>): void {
    this.transport.send(msg);
  }

  /** The connection is gone: nothing pending can be answered any more, whichever way it went. */
  private onClose(reason: Error | null): void {
    if (this.closeReason) return;
    this.closeReason = reason ?? new Error('lsp connection closed');
    for (const p of this.pending.values()) p.reject(this.closeReason);
    this.pending.clear();
  }

  private onMessage(msg: Record<string, unknown>): void {
    // server response
    if ('id' in msg && ('result' in msg || 'error' in msg)) {
      const id = (msg as { id: number }).id;
      const p = this.pending.get(id);
      if (p) {
        this.pending.delete(id);
        if ('error' in msg) p.reject(LspResponseError.from((msg as { error: unknown }).error));
        else p.resolve((msg as { result: unknown }).result);
      }
      return;
    }
    // server request
    if ('method' in msg && 'id' in msg) {
      void this.handleServerRequest(msg as { id: unknown; method: string; params?: unknown });
      return;
    }
    // server notification
    if ('method' in msg) {
      const { method, params } = msg as { method: string; params?: unknown };
      const h = this.notifHandlers.get(method);
      if (h) {
        try {
          h(params);
        } catch {
          /* isolate handler */
        }
      }
    }
  }

  private async handleServerRequest(msg: {
    id: unknown;
    method: string;
    params?: unknown;
  }): Promise<void> {
    const { id, method, params } = msg;
    const handler = this.reqHandlers.get(method);
    if (!handler) {
      this.send({
        jsonrpc: '2.0',
        id,
        error: { code: METHOD_NOT_FOUND, message: 'Method not found' },
      });
      return;
    }
    try {
      const result = await handler(params);
      this.send({ jsonrpc: '2.0', id, result });
    } catch (e) {
      this.send({
        jsonrpc: '2.0',
        id,
        error: { code: INTERNAL_ERROR, message: e instanceof Error ? e.message : String(e) },
      });
    }
  }
}
