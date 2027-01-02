/** LSP message transport over byte streams (ReadableStream / WritableStream). */

import { encodeLspMessage, LspFrameDecoder } from './frame-codec';
import type { LspTransport } from './transport';

/** LspTransport backed by byte streams — transport-agnostic, works with any WritableStream/ReadableStream pair. */
export class ByteStreamLspTransport implements LspTransport {
  private readonly decoder!: LspFrameDecoder;
  private readonly handlers = new Set<(msg: Record<string, unknown>) => void>();
  private readonly closeHandlers = new Set<(reason: Error | null) => void>();
  private readonly inputWriter: WritableStreamDefaultWriter<ArrayBuffer>;
  private readonly outputReader: ReadableStreamDefaultReader<ArrayBuffer>;
  private closed = false;
  /** Set once `closed`: what broke the connection; null when the stream simply ended. */
  private closeReason: Error | null = null;

  constructor(input: WritableStream<ArrayBuffer>, output: ReadableStream<ArrayBuffer>) {
    this.inputWriter = input.getWriter();
    this.outputReader = output.getReader();
    this.decoder = new LspFrameDecoder(
      msg => {
        if (msg && typeof msg === 'object') {
          this.dispatch(msg as Record<string, unknown>);
        }
      },
      err => console.warn('[lsp-transport]', err),
    );

    // Either stream ending means the peer is gone.
    void this.readOutput();
  }

  send(msg: Record<string, unknown>): void {
    this.inputWriter
      .write(encodeLspMessage(msg).buffer as ArrayBuffer)
      .catch((e: unknown) => this.close(e instanceof Error ? e : new Error(String(e))));
  }

  onMessage(handler: (msg: Record<string, unknown>) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  onClose(handler: (reason: Error | null) => void): () => void {
    this.closeHandlers.add(handler);
    if (this.closed) handler(this.closeReason);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  /** Read the peer's bytes until the output stream ends or fails: either way the peer is gone. */
  private async readOutput(): Promise<void> {
    let reason: Error | null = null;
    try {
      while (true) {
        const { done, value } = await this.outputReader.read();
        if (done) break;
        this.decoder.push(new Uint8Array(value));
      }
    } catch (e) {
      reason = e instanceof Error ? e : new Error(String(e));
    } finally {
      this.outputReader.releaseLock();
    }
    this.close(reason);
  }

  /** Tell every subscriber. The first reason is the one that counts. */
  private close(reason: Error | null): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    for (const h of this.closeHandlers) {
      try {
        h(reason);
      } catch {
        /* continue to next handler */
      }
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    for (const h of this.handlers) {
      try {
        h(msg);
      } catch {
        /* continue to next handler */
      }
    }
  }
}
