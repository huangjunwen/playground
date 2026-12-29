/** Minimal LSP transport */

export interface LspTransport {
  /**
   * Send a raw LSP message (already-shaped JSON-RPC object) to the peer.
   * Implementations frame the message (e.g. `Content-Length` header) before writing.
   */
  send(msg: Record<string, unknown>): void;

  /**
   * Subscribe to every framed message decoded from the peer.
   * May be called multiple times; each subscription is independent.
   * Returns an unsubscribe function.
   */
  onMessage(handler: (msg: Record<string, unknown>) => void): () => void;

  /**
   * Be told the peer is gone: the connection ended or failed, so nothing more
   * will be read and no reply will ever come. `reason` is the error that broke
   * it, or null when the stream simply ended.
   * Each subscription is told once — at once, if the connection is already
   * gone. Returns an unsubscribe function.
   */
  onClose(handler: (reason: Error | null) => void): () => void;
}

/** A transport decorator: wraps a transport and returns a replacement. */
export type LspTransportMiddleware = (inner: LspTransport) => LspTransport;
