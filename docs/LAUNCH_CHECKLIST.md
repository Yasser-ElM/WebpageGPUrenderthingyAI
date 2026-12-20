# Before sharing this publicly

- [ ] **Test on real GPUs.** Nothing here has run a real model on a GPU yet. Test Chrome and Edge on your PC and your other laptop, via the deployed site (WebGPU needs HTTPS). Try each model and note which ones load.
- [ ] **Turnstile** keys set (see README). Without it, bots can drain donors.
- [ ] **Read and edit `web/privacy.html`.** It is a draft. Add a contact email for abuse reports. Consider a real legal review if this grows.
- [ ] **License.** Add a LICENSE file (MIT is common) and credit WebLLM and the model licenses (Gemma terms, Llama 3.2 community license).
- [ ] **Abuse handling.** Decide how to block abusers (Cloudflare dashboard: WAF rules / IP blocks) and who watches it. Consider a kill switch: `npx wrangler delete` or a Cloudflare access rule.
- [ ] **Cost watch.** Free-plan limits can run out and take the site down. Check Cloudflare usage after launch. Do not add a paid plan unless you decide to.
- [ ] **Content risk.** Donors may see offensive prompts. Decide if you want a prompt filter before launch.
- [ ] **Browser coverage.** WebGPU works in recent desktop Chrome/Edge. Safari and Firefox are limited, and phones are unreliable. Say so on the page if you want.
- [ ] **Measure.** Record tokens/sec per device for your resume demo.
