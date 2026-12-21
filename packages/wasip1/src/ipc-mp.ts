// MessagePort/Worker implementation of the ipc.ts abstractions (RPC + stream),
// plus the `transfer()` marker for zero-copy moves across postMessage.

import {
  type CreateRpcClientOptions,
  DEFAULT_DISPOSE_REASON,
  type RpcCallOptions,
  type RpcClient,
  type RpcProtocol,
  type RpcServer,
  type StreamConsumer,
  type StreamProvider,
} from './ipc';

// ---- RPC client ----

export function createRpcClient(
  transport: Transport,
  options: CreateRpcClientOptions = {},
): RpcClient {
  const defaultTimeout = options.defaultTimeout ?? 0;
  let nextId = 0;
  // Once disposed, what every call rejects with.
  let disposed = false;
  let disposeReason = DEFAULT_DISPOSE_REASON;

  interface PendingEntry {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }
  const pending = new Map<number, PendingEntry>();

  const onMessage = (e: MessageEvent): void => {
    const resp = e.data as RpcResponse | undefined;
    if (!resp || typeof resp.id !== 'number') return;
    const entry = pending.get(resp.id);
    if (!entry) return; // Late response: call already settled (timed out or disposed)
    pending.delete(resp.id);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    if (resp.ok) {
      entry.resolve(resp.result);
      return;
    }
    const err = resp.error;
    entry.reject(
      err
        ? Object.assign(new Error(err.message), { name: err.name, payload: err.payload })
        : new Error('no error information'),
    );
  };

  transport.addEventListener('message', onMessage as EventListener);
  startTransport(transport);

  function call<T = unknown>(
    method: string,
    args?: unknown[],
    callOpts?: RpcCallOptions,
  ): Promise<T> {
    const id = nextId++;
    const reqArgs = args ? [...args] : [];
    const transferList: Transferable[] = [];
    collectTransfers(reqArgs, transferList);
    const req: RpcRequest = { id, method, args: reqArgs };
    const p = new Promise<T>((resolve, reject) => {
      // Nothing can answer once disposed (the listener is gone): reject here
      // rather than post a call that would never settle.
      if (disposed) {
        reject(disposeReason);
        return;
      }
      const entry: PendingEntry = {
        resolve: resolve as (v: unknown) => void,
        reject,
      };
      pending.set(id, entry);
      const timeout = callOpts?.timeout ?? defaultTimeout;
      if (timeout > 0) {
        entry.timer = setTimeout(() => {
          if (!pending.delete(id)) return;
          reject(new Error(`rpc '${method}' timed out after ${timeout}ms`));
        }, timeout);
      }
      transport.postMessage(req, transferList);
    });
    // Dispose/timeout reject pending calls asynchronously; pre-attach a no-op
    // rejection handler so the browser does not report "Uncaught (in promise)"
    // for fire-and-forget callers. Awaiters still observe the rejection.
    p.catch(() => {});
    return p;
  }

  function dispose(reason?: Error): void {
    disposed = true;
    if (reason) disposeReason = reason;
    transport.removeEventListener('message', onMessage as EventListener);
    for (const entry of pending.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.reject(disposeReason);
    }
    pending.clear();
  }

  return { call, dispose };
}

// ---- RPC server ----

export function createRpcServer(transport: Transport, protocol: RpcProtocol): RpcServer {
  const onMessage = (e: MessageEvent): void => {
    const req = e.data as RpcRequest | undefined;
    if (!req || typeof req.id !== 'number' || typeof req.method !== 'string') return;

    const fn = protocol[req.method];
    if (typeof fn !== 'function') {
      transport.postMessage({
        id: req.id,
        ok: false,
        error: { name: 'TypeError', message: `unknown method '${req.method}'` },
      } as RpcResponse);
      return;
    }

    void (async () => {
      try {
        const raw = await fn(...req.args);
        const transferList: Transferable[] = [];
        collectTransfers(raw, transferList);
        transport.postMessage({ id: req.id, ok: true, result: raw } as RpcResponse, transferList);
      } catch (err) {
        const error: RpcError =
          err instanceof Error
            ? {
                name: err.name,
                message: err.message,
                payload: (err as { payload?: unknown }).payload,
              }
            : { name: 'Error', message: String(err) };
        transport.postMessage({ id: req.id, ok: false, error } as RpcResponse);
      }
    })();
  };

  transport.addEventListener('message', onMessage as EventListener);
  startTransport(transport);

  return {
    dispose() {
      transport.removeEventListener('message', onMessage as EventListener);
    },
  };
}

// ---- Stream provider ----

// Sends: ArrayBuffer[] | null(eof) | StreamError
// Receives: StreamCancel
export function createStreamProvider(transport: Transport): StreamProvider {
  let closed = false;
  /** Buffered chunks flushed on the next microtask. An empty array means no
   *  flush is scheduled; the first write of a batch schedules one. */
  let pending: ArrayBuffer[] = [];

  /** Flush all buffered chunks in a single postMessage. Called from a microtask
   *  (for normal writes) or synchronously from close/error (to flush before
   *  the EOF/error marker). */
  const flush = (): void => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    transport.postMessage(batch, batch);
  };

  const onMessage = (e: MessageEvent): void => {
    const msg = e.data;
    if (msg && typeof msg === 'object' && (msg as StreamCancel).kind === 'cancel') {
      closed = true;
      transport.removeEventListener('message', onMessage as EventListener);
      provider.onCancel?.((msg as StreamCancel).reason);
    }
  };
  transport.addEventListener('message', onMessage as EventListener);
  startTransport(transport);

  const provider: StreamProvider = {
    onCancel: undefined,
    write(chunk) {
      if (closed) throw new Error('stream provider is closed');
      // Byte-stream semantics: 0 bytes carries no data, so drop it rather than
      // paying a postMessage + queue + read round-trip across the boundary.
      // (See the StreamProvider note in ipc.ts)
      if (chunk.byteLength === 0) return;
      const wasEmpty = pending.length === 0;
      pending.push(chunk);
      if (wasEmpty) queueMicrotask(flush);
    },
    close() {
      if (closed) return;
      closed = true;
      flush();
      transport.postMessage(null);
      transport.removeEventListener('message', onMessage as EventListener);
    },
    error(message = 'stream error') {
      if (closed) return;
      closed = true;
      flush();
      transport.postMessage({ kind: 'error', message } as StreamError);
      transport.removeEventListener('message', onMessage as EventListener);
    },
  };
  return provider;
}

// ---- Stream consumer ----

// Sends: StreamCancel
// Receives: ArrayBuffer[] | null(eof) | StreamError
export function createStreamConsumer(transport: Transport): StreamConsumer {
  // Delayed: once set, read() still drains chunks buffered before the terminal.
  let closed = false;
  // One ordered queue holds chunks (ArrayBuffer), eof (null) and errors
  // (Error). Terminal markers are sticky — never consumed — so reads after
  // eof/error keep returning null/throwing rather than parking.
  let queue: (ArrayBuffer | null | Error)[] = [];
  let pendingReader: {
    resolve: (v: ArrayBuffer | null) => void;
    reject: (e: Error) => void;
  } | null = null;

  const pump = (): void => {
    if (!pendingReader || queue.length === 0) return;
    const reader = pendingReader;
    pendingReader = null;
    const head = queue[0]!;
    if (head instanceof ArrayBuffer) {
      queue = queue.slice(1);
      reader.resolve(head);
    } else if (head === null) reader.resolve(null);
    else reader.reject(head);
  };

  const onMessage = (e: MessageEvent): void => {
    const msg = e.data;
    if (Array.isArray(msg)) {
      queue.push(...(msg as ArrayBuffer[]));
    } else if (msg == null) {
      queue.push(null);
      closed = true;
      transport.removeEventListener('message', onMessage as EventListener);
    } else if (typeof msg === 'object' && (msg as StreamError).kind === 'error') {
      queue.push(new Error((msg as StreamError).message));
      closed = true;
      transport.removeEventListener('message', onMessage as EventListener);
    }
    pump();
  };
  transport.addEventListener('message', onMessage as EventListener);
  startTransport(transport);

  return {
    read() {
      if (pendingReader) throw new Error('StreamConsumer: only one reader allowed at a time');
      if (queue.length === 0)
        return new Promise<ArrayBuffer | null>((resolve, reject) => {
          pendingReader = { resolve, reject };
        });
      const head = queue[0]!;
      if (head instanceof ArrayBuffer) {
        queue = queue.slice(1);
        return head;
      }
      if (head === null) return null;
      throw head;
    },
    cancel(reason) {
      if (closed) return;
      closed = true;
      queue.push(new CancelledError(reason));
      transport.postMessage({ kind: 'cancel', reason } as StreamCancel);
      transport.removeEventListener('message', onMessage as EventListener);
      pump();
    },
  };
}

/** Thrown by StreamConsumer.read() after cancel(): distinguishes an intentional
 *  teardown from a genuine stream error (mirrors the AbortError convention). */
export class CancelledError extends Error {
  constructor(reason?: string) {
    super(reason ? `stream consumer cancelled: ${reason}` : 'stream consumer cancelled');
    this.name = 'CancelledError';
  }
}

// ---- Transfer marker ----

/** Move `value` into the next RPC message that carries it instead of
 *  structured-cloning it. Returns the value unchanged, so the call goes exactly
 *  where the value goes. The mark is spent by the next message that contains
 *  the value — a later message gets a clone — so mark inline in the argument or
 *  result being sent, not ahead of time. */
export function transfer<T extends Transferable>(value: T): T {
  toBeTransferred.add(value);
  return value;
}

// ---- internal ----

type Transport = Worker | MessagePort;

/** Values marked by `transfer()` that no message has carried yet. */
const toBeTransferred = new WeakSet<object>();

// ---- Wire format ----

interface RpcRequest {
  id: number;
  method: string;
  args: unknown[];
}

interface RpcError {
  name: string;
  message: string;
  /** Structured data preserved across the wire (e.g. { errno: 44 } for FsError). */
  payload?: unknown;
}

interface RpcResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: RpcError;
}

interface StreamError {
  kind: 'error';
  message: string;
}

interface StreamCancel {
  kind: 'cancel';
  reason?: string;
}

// ---- Helpers ----

/** MessagePort.start() / Worker.start() is a no-op in the browser but required
 *  in Node ≥22 to begin message delivery on a port obtained from a pending
 *  MessageChannel port2 (worker_threads). Call this after addEventListener. */
function startTransport(transport: Transport): void {
  const startable = transport as { start?: () => void };
  if (startable.start) startable.start();
}

/** Collect every value marked by `transfer()` under `node` into `out`. `node`
 *  itself is left as is: the structured clone follows the transfer list wherever
 *  the value sits, so an ArrayBuffer nested inside a container (object/Map/Set)
 *  is still transferred — it appears in the transfer list. A value is collected
 *  once per message, however often it occurs under `node`. */
function collectTransfers(node: unknown, out: Transferable[]): void {
  if (typeof node !== 'object' || node === null) return;
  if (toBeTransferred.has(node)) {
    toBeTransferred.delete(node);
    out.push(node as Transferable);
  }
  if (Array.isArray(node)) {
    for (const item of node) collectTransfers(item, out);
  } else if (node instanceof Map) {
    for (const val of node.values()) collectTransfers(val, out);
  } else if (node instanceof Set) {
    for (const item of node) collectTransfers(item, out);
  } else if (isPlainObject(node)) {
    for (const key of Object.keys(node)) collectTransfers(node[key], out);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
