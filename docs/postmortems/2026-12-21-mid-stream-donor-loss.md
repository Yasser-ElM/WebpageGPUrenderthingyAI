# Post-mortem: answers lost when a donor tab closes mid-answer

- **Date:** 2026-12-21
- **Severity:** SEV3 (found by the load test before launch, no users affected)
- **Status:** fixed and verified

## Summary
The first chaos load test killed 6 of 20 donors while 80 simulated users were chatting. 5 of 400 requests (1.25%) failed with `worker_lost`. The coordinator only retried a request on another donor if the dead donor had not streamed a token yet; if even one token had gone out, the user got an error. Real donors are browser tabs, so this is the most likely failure in production.

## Impact
Measured in the test (`2026-12-21-chaos-run-before-fix.json`): 395 of 400 succeeded, 5 `worker_lost`, only 1 request was failed over. In production this would be a visible error for any user whose donor closed mid-answer.

## Timeline
| Step | Event |
|---|---|
| 1 | Chaos scenario added to `scripts/loadtest.ts`: kill 30% of donors abruptly at t=12 s |
| 2 | First run: 5 `worker_lost` errors, `failovers` = 1 on `/api/status` |
| 3 | Root cause found in `Hub.cleanup`: failover guarded by `!job.gotFirst` |
| 4 | Fix: retry from scratch up to `LIMITS.maxRetries` even after streaming started, send `restart` so the chat page clears the partial text; same logic for donor `error` messages |
| 5 | Re-run: 400 of 400 succeeded, 6 failovers, 0 `worker_lost` |

## Root cause
The original rule was "retry only before the first token, because the user already saw output". That protected against showing duplicated or inconsistent text, but ignored that the client can simply discard partial text. A conservative correctness rule turned into an availability gap. The test suite had a unit test for failover before the first token only, so nothing covered the mid-stream case.

## Detection
Found by the chaos load test. No metric would have pointed at it earlier because the coordinator had no counter for failovers or error codes; those now exist (`failovers`, `failovers_mid_stream`, `errorsByCode` on `/api/status`).

## What went well / badly
- Well: the failure was reproducible on demand and the metrics showed the exact error code.
- Badly: the earlier test suite only exercised the happy path of failover.

## Fix and verification
- Code: `shared/hub.ts` (`retryOrFail`, `requeue`, worker-lost branch), `web/index.html` (`restart` message).
- Tests: "donor dies mid-answer: answer restarts elsewhere and completes", "worker error mid-stream restarts ... a second failure is surfaced" in `shared/ops.test.ts`.
- Load test: chaos scenario 395/400 before, 400/400 after (`docs/loadtest-results.md`).

## Action items
| Action | Type | Done |
|---|---|---|
| Restart mid-stream on another donor | mitigate | yes |
| Failover counters and error codes on `/api/status` and `/metrics` | detect | yes |
| Chaos scenario kept in the load test, rerun after hub changes (runbook weekly checks) | prevent | yes |
| Cap on retries (`maxRetries` = 1) so a poisonous request cannot loop forever | prevent | yes |
| Open: a user-visible `restart` costs the donor's work twice; consider streaming resume only if it becomes common | mitigate | no |
