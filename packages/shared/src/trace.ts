import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Trace IDs let us follow one request, job or event across every service.
 *
 * The current trace ID lives in AsyncLocalStorage, so any code running "inside"
 * a request or job (including the logger) can read it without it being passed
 * through every function call.
 */

export const TRACE_HEADER = 'x-trace-id';

interface TraceContext {
  traceId: string;
}

const storage = new AsyncLocalStorage<TraceContext>();

export function newTraceId(): string {
  return randomUUID();
}

/** The trace ID of the code that is currently running, if any. */
export function currentTraceId(): string | undefined {
  return storage.getStore()?.traceId;
}

/** Run `fn` with the given trace ID as the current one. */
export function runWithTrace<T>(traceId: string, fn: () => T): T {
  return storage.run({ traceId }, fn);
}

/**
 * Express middleware: reuse the caller's x-trace-id (so a trace can start in a
 * browser, simulator or another service) or create a new one, echo it back in
 * the response, and make it current for the rest of the request.
 */
export function traceMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header(TRACE_HEADER);
  // Accept only sane values so a caller cannot inject junk into our logs.
  const traceId = incoming && /^[A-Za-z0-9._-]{1,128}$/.test(incoming) ? incoming : newTraceId();
  res.setHeader(TRACE_HEADER, traceId);
  runWithTrace(traceId, () => next());
}
