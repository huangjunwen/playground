/** LspTransport decorator that taps inbound/outbound messages for observation. */

import type { LspTransport } from './transport';

/** Sink for observed messages. `dir` is 'out' for send, 'in' for received. */
export type LspLogSink = (dir: 'out' | 'in', msg: Record<string, unknown>) => void;

const defaultSink: LspLogSink = (dir, msg) => {
  console.debug(`[lsp ${dir}]`, msg);
};

/** Wraps a transport, logging every outbound send and inbound message. */
export class LoggingTransport implements LspTransport {
  private readonly inner: LspTransport;
  private readonly log: LspLogSink;

  constructor(inner: LspTransport, log: LspLogSink = defaultSink) {
    this.inner = inner;
    this.log = log;
    this.inner.onMessage(msg => {
      this.log('in', msg);
    });
  }

  send(msg: Record<string, unknown>): void {
    this.log('out', msg);
    this.inner.send(msg);
  }

  onMessage(handler: (msg: Record<string, unknown>) => void): () => void {
    return this.inner.onMessage(handler);
  }

  onClose(handler: (reason: Error | null) => void): () => void {
    return this.inner.onClose(handler);
  }
}
