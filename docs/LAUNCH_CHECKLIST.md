# Before sharing this publicly

- [ ] **Test on real GPUs.** Nothing here has run a real model on a GPU yet. Test Chrome and Edge on your PC and your other laptop, via the deployed site (WebGPU needs HTTPS). Try each model and note which ones load.
- [ ] **Test a self-hosted room on real devices.** Run `start.bat`, open the room on a second laptop, and get past the certificate warning. Try a school Chromebook too, which may block it.
- [ ] **Turnstile** keys set (see README). Without it, bots can use up people's computers.
- [ ] **Read and edit `web/privacy.html`.** It is a draft. Add a contact email for abuse reports. Consider a real legal review if this grows.
- [ ] **License.** Add a LICENSE file (MIT is common) and credit WebLLM and the model licenses (Gemma terms; Qwen3.5 is Apache 2.0; DeepSeek R1 Distill Qwen is MIT).
- [ ] **Admin token.** `npx wrangler secret put ADMIN_TOKEN`, so you can delete a room with an offensive name (`docs/RUNBOOK.md`, section F).
- [ ] **Test a sleeping tab.** Leave a helping computer's tab in the background for a while and see if it stays connected.
- [ ] **Abuse handling.** Decide how to block abusers (Cloudflare dashboard: WAF rules / IP blocks) and who watches it. Consider a kill switch: `npx wrangler delete` or a Cloudflare access rule.
- [ ] **Cost watch.** Free-plan limits can run out and take the site down. Check Cloudflare usage after launch. Do not add a paid plan unless you decide to.
- [ ] **Content risk.** People who add their computer may see offensive prompts. Decide if you want a prompt filter before launch.
- [ ] **Browser coverage.** WebGPU works in recent desktop Chrome/Edge. Safari and Firefox are limited. Phones and tablets are turned away on purpose.
- [ ] **Measure.** Record tokens/sec per device for your resume demo.
- [ ] **CI/CD secrets.** Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as GitHub repo secrets and `SITE_URL` as a repo variable (see `docs/RUNBOOK.md`). Turn on branch protection for `main`.
- [ ] **Metrics token.** `npx wrangler secret put METRICS_TOKEN` so `/metrics` is not public.
- [ ] **Uptime monitor** on `/healthz` (free options exist) and a look at `/status` after launch.
- [ ] **Run the runbook once**: do a rollback with `wrangler rollback` before you need it.
