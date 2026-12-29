# @playground/lsp

A zero-dependency, transport-agnostic LSP client library. It provides JSON-RPC request/notification semantics, the `initialize` handshake, `Content-Length` frame encoding/decoding, and currently a byte-stream transport (Web Streams) — so anything that exposes a stdin/stdout byte-stream pair (child process, Web Worker, …) can be driven as an LSP server.

## API surface

| Export | Purpose |
| --- | --- |
| `LspClient` | Core class: `request(method, params)` (auto id allocation, pending-promise tracking), `notify`, `start()` (initialize/initialized handshake, caches server capabilities), `onServerRequest` / `onServerNotification`. An error Response rejects with a `LspResponseError`; once the transport reports the connection gone, every pending request — and every later one — rejects with the error that broke it (or `lsp connection closed` when it merely ended); notifications are dropped |
| `LspResponseError` | What `request()` rejects with on an error Response: an `Error` carrying the server's `code`, `message` and `data` as sent (a malformed error still rejects with a plain `Error`) |
| `LspTransport` | Transport interface: `send(msg)` + `onMessage(handler)` + `onClose(handler)` (the peer is gone; the handler gets the error that broke the connection, or `null` when the stream simply ended) |
| `LspTransportMiddleware` | Transport decorator type (tap into both directions; forward `onClose`, or the client never learns the peer is gone) |
| `ByteStreamLspTransport` | Transport built on `WritableStream` + `ReadableStream` — runtime-agnostic; reports the connection gone when either stream ends (`null`) or fails (the stream's error) |
| `encodeLspMessage` / `LspFrameDecoder` | Frame encoder and incremental decoder (geometric buffer growth, zero-copy parse on empty buffer) |
| `LoggingTransport` / `LspLogSink` | Observe both directions (defaults to `console.debug`) |

## Usage

```ts
const transport = new ByteStreamLspTransport(handle.stdin, handle.stdout); // process or worker stdio
const client = new LspClient(transport);
await client.start({ rootUri: 'file:///root/workspace', capabilities: { /* … */ } });
const result = await client.request('agda', { /* … */ }); // any custom method
client.onServerNotification('window/logMessage', params => { /* … */ });
```

## Caveats

- `send` is synchronous fire-and-forget: no backpressure; a failed write is not reported to the sender but closes the connection (`onClose`)
- There is no request timeout: a request only settles on its Response or when the connection is gone
- Unhandled server requests are auto-answered with `MethodNotFound (-32601)`; handler errors with `-32603`; notification handler exceptions are swallowed
- The decoder tolerates non-standard servers inserting extra headers (e.g. `Content-Type`)

