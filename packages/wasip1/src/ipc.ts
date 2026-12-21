// IPC abstractions: an RPC interface (request/response) and a unidirectional
// byte-stream interface, both transport-agnostic. Any transport that satisfies
// these interfaces can drive the consumers without change.

// ---- RPC ----

/** RPC client handle: call a remote method by name; `T` is the result type. */
export interface RpcClient {
  call<T = unknown>(method: string, args?: unknown[], options?: RpcCallOptions): Promise<T>;
  /** Reject all pending — and any later — calls with `reason` (by default
   *  {@link DEFAULT_DISPOSE_REASON}) and stop listening. */
  dispose(reason?: Error): void;
}

/** Serving side handle: the protocol it serves is the object passed to `createRpcServer`. */
export interface RpcServer {
  /** Stop accepting requests: later ones get no reply. Handlers already
   *  started still run to completion and still answer. */
  dispose(): void;
}

/** What `RpcClient.dispose` rejects with when it is given no reason. */
export const DEFAULT_DISPOSE_REASON = new Error('rpc client disposed');

/** A protocol: method implementations as the server writes them (sync or async). */
// biome-ignore lint/suspicious/noExplicitAny: RPC dispatch is dynamically typed
export type RpcProtocol = Record<string, (...args: any[]) => unknown>;

export interface RpcCallOptions {
  /** Per-call timeout in ms; overrides the client default. */
  timeout?: number;
}

export interface CreateRpcClientOptions {
  /** Default per-call timeout in ms. 0 (default) = no timeout. */
  defaultTimeout?: number;
}

// ---- Stream ----
//
// Implementations should follow these lifecycle & state semantics:
//
// StreamProvider:  active ──close()/error()/consumer cancels──▶ closed
//
//   Operation\State    │ active                            │ closed
//   ───────────────────┼───────────────────────────────────┼─────────────────
//   write(chunk)       │ buffer chunk, flush async         │ throw
//   close()            │ flush + send EOF, → closed        │ no-op
//   error(msg)         │ flush + send error, → closed      │ no-op
//   onCancel           │ consumer cancels → closed → fired │ impossible
//
//   Zero-length chunks should be dropped on write
//
export interface StreamProvider {
  /** Buffer `chunk` for delivery. The implementation may detach (transfer) it on flush. */
  write(chunk: ArrayBuffer): void;
  /** Signal EOF. Flushes any buffered chunks first. */
  close(): void;
  /** Fail the consumer side. Flushes any buffered chunks first. */
  error(message?: string): void;
  /** Invoked when the consumer cancels. */
  onCancel?: (reason?: string) => void;
}

//
// StreamConsumer:  reading ──EOF──▶ eof
//                           ├─error──▶ errored
//                           └─cancel()──▶ cancelled
//
//   Operation\State    │ reading                     │ closed (eof / errored / cancelled)
//   ───────────────────┼─────────────────────────────┼─────────────────────────────
//   read()             │ sync chunk if queued,       │ eof:       sync null
//                      │ else Promise that resolves  │ errored:   sync throw
//                      │ when data arrives           │ cancelled: sync throw
//   cancel()           │ send cancel, → cancelled    │ no-op
//
//   Buffered chunks are always drained before eof/error/cancel surfaces,
//   matching the provider's flush-before-marker ordering.
//
export interface StreamConsumer {
  /** Request the next chunk. When data is already available returns it directly
   *  (`ArrayBuffer`); otherwise returns a `Promise` that resolves when data
   *  arrives. Returns `null` at EOF.
   *
   *  Errors are raised synchronously (throw) when the implementation detects a
   *  failure inline, or asynchronously (Promise rejection) when the error is
   *  discovered later.
   *
   *  Single-reader: a second `read()` while one is still pending is an error. */
  read(): Promise<ArrayBuffer | null> | ArrayBuffer | null;
  /** Tell the provider to stop. */
  cancel(reason?: string): void;
}

// ---- Web Stream adapters ----

/** Wrap a provider as a WritableStream<ArrayBuffer>. */
export function toWritableStream(
  provider: StreamProvider,
  strategy?: QueuingStrategy<ArrayBuffer>,
): WritableStream<ArrayBuffer> {
  // see: https://htmlspecs.com/streams/#underlying-sink-api
  let controller!: WritableStreamDefaultController;
  return new WritableStream<ArrayBuffer>(
    {
      start(c) {
        controller = c;
        provider.onCancel = reason =>
          controller.error(new Error(`stream cancelled by consumer${reason ? `: ${reason}` : ''}`));
      },
      /**
       > Note that such signals are not always available; compare e.g. 
       > § 10.6 A writable stream with no backpressure or success signals with 
       > § 10.7 A writable stream with backpressure and success signals.
       > In such cases, it’s best to not return anything.
       */
      write(chunk) {
        provider.write(chunk);
      },
      close() {
        provider.close();
      },
      abort(reason) {
        provider.error(reason instanceof Error ? reason.message : String(reason));
      },
    },
    strategy,
  );
}

/** Wrap a consumer as a ReadableStream<ArrayBuffer>. */
export function toReadableStream(
  consumer: StreamConsumer,
  strategy?: QueuingStrategy<ArrayBuffer>,
): ReadableStream<ArrayBuffer> {
  // see: https://streams.spec.whatwg.org/#underlying-source-api
  return new ReadableStream<ArrayBuffer>(
    {
      pull(controller) {
        const onValue = (chunk: ArrayBuffer | null) => {
          if (chunk === null) controller.close();
          else controller.enqueue(chunk);
        };
        const onError = (e: unknown) => {
          controller.error(e instanceof Error ? e : new Error(String(e)));
        };
        try {
          const result = consumer.read();
          if (result instanceof Promise) return result.then(onValue, onError);
          onValue(result);
        } catch (e) {
          onError(e);
        }
      },
      cancel(reason) {
        consumer.cancel(String(reason));
      },
    },
    strategy,
  );
}
