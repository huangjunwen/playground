/**
 * What a request rejects with when the server answers with a JSON-RPC error:
 * an `Error` carrying the server's `code`, `message` and `data` as sent.
 */
export class LspResponseError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'LspResponseError';
  }

  /** Whatever the server sent becomes an Error; an unexpected shape is kept as `cause`. */
  static from(error: unknown): Error {
    if (isJsonRpcError(error)) return new LspResponseError(error.code, error.message, error.data);
    return new Error(`malformed error Response: ${JSON.stringify(error)}`, { cause: error });
  }
}

// ---- Internal ----

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

function isJsonRpcError(e: unknown): e is JsonRpcError {
  if (typeof e !== 'object' || e === null) return false;
  const { code, message } = e as Record<string, unknown>;
  return typeof code === 'number' && typeof message === 'string';
}
