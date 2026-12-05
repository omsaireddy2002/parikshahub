import { currentTraceId } from './trace';

/**
 * Minimal structured logger: one JSON object per line on stdout.
 * Every line carries the service name and the current trace ID, so
 * `docker compose logs | grep <traceId>` follows one request across services.
 */

type Level = 'debug' | 'info' | 'warn' | 'error';
type Fields = Record<string, unknown>;

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
// LOG_LEVEL=warn hides debug/info lines (used by the test runner to keep output readable).
const minLevel = ORDER[(process.env.LOG_LEVEL as Level) ?? 'info'] ?? ORDER.info;

function write(level: Level, msg: string, fields: Fields = {}): void {
  if (ORDER[level] < minLevel) return;
  const line = {
    level,
    time: new Date().toISOString(), // wall-clock time on purpose: logs must not use the test clock
    service: process.env.SERVICE_NAME ?? 'unknown',
    traceId: (fields.traceId as string | undefined) ?? currentTraceId() ?? null,
    msg,
    ...fields,
  };
  const out = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
  out.write(JSON.stringify(line, errorReplacer) + '\n');
}

// Error objects serialise to {} by default; keep the useful parts.
function errorReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  if (typeof value === 'bigint') return value.toString();
  return value;
}

export const logger = {
  debug: (msg: string, fields?: Fields) => write('debug', msg, fields),
  info: (msg: string, fields?: Fields) => write('info', msg, fields),
  warn: (msg: string, fields?: Fields) => write('warn', msg, fields),
  error: (msg: string, fields?: Fields) => write('error', msg, fields),
};
