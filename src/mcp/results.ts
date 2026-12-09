// MCP tool results: JSON text, or an error result instead of a crash.

export function json(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

export function errorResult(err: unknown) {
  return { isError: true, content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }] };
}

/** Wraps a handler so thrown errors become MCP tool errors instead of crashing the server. */
export function safe<A>(fn: (args: A) => unknown | Promise<unknown>) {
  return async (args: A) => {
    try {
      return json(await fn(args));
    } catch (err) {
      return errorResult(err);
    }
  };
}
