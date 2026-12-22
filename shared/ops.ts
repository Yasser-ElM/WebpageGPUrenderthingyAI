/** Something with a status: the whole site (Directory) or one room (Hub). */
export interface Reporter { status(): { uptimeSeconds: number; workers: { healthy: number } }; prometheus(): string }
export interface OpsResult { status: number; headers: Record<string, string>; body: string }

/**
 * Operational endpoints shared by the Node server and the Cloudflare Durable Object:
 *   GET /healthz     liveness + readiness (200 when the coordinator answers; "ready" says whether anyone is sharing)
 *   GET /api/status  JSON snapshot for the status page (public, aggregate only, CORS open)
 *   GET /metrics     Prometheus text (bearer-token protected when METRICS_TOKEN is set)
 * Returns null for any other path.
 */
export function handleOps(hub: Reporter, pathname: string, authorization: string | null, metricsToken?: string): OpsResult | null {
  const json = (o: unknown, extra: Record<string, string> = {}): OpsResult => ({ status: 200, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra }, body: JSON.stringify(o) });
  if (pathname === "/healthz") {
    const s = hub.status();
    return json({ ok: true, ready: s.workers.healthy > 0, healthyWorkers: s.workers.healthy, uptimeSeconds: s.uptimeSeconds });
  }
  if (pathname === "/api/status") return json(hub.status(), { "access-control-allow-origin": "*" });
  if (pathname === "/metrics") {
    if (metricsToken && authorization !== `Bearer ${metricsToken}`) return { status: 401, headers: { "www-authenticate": "Bearer" }, body: "unauthorized" };
    return { status: 200, headers: { "content-type": "text/plain; version=0.0.4", "cache-control": "no-store" }, body: hub.prometheus() };
  }
  return null;
}
