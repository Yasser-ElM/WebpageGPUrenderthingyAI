/**
 * Structured JSON logging. One line per event, so Cloudflare Workers Logs, `wrangler tail`
 * and `docker logs | jq` can all filter on fields. Never pass prompt or reply text in here:
 * `redact` drops any field that could carry it, as a second line of defence.
 */
export type Level = "debug" | "info" | "warn" | "error";
export type LogFn = (level: Level, event: string, fields?: Record<string, unknown>) => void;

const FORBIDDEN = new Set(["content", "messages", "text", "prompt", "reply", "turnstile", "token", "ip", "key", "ownerKey", "roomCode", "box", "access"]);

export function redact(fields: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) if (!FORBIDDEN.has(k)) out[k] = v;
  return out;
}

export function jsonLogger(sink: (line: string) => void = console.log, now: () => number = Date.now): LogFn {
  return (level, event, fields) => {
    sink(JSON.stringify({ ts: new Date(now()).toISOString(), level, event, ...redact(fields) }));
  };
}

export const nullLogger: LogFn = () => {};
