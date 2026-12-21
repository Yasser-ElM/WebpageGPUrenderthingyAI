# Run it yourself

Two ways to keep a cluster private. Both use the same web pages and the same coordinator code.

| | Private cluster on the hosted site | Your own server |
|---|---|---|
| Setup | Press **Create** on the start page | `start.bat`, `npm start` or Docker |
| Who relays the messages | The hosted coordinator (kept in memory only) | Your computer |
| Where devices can be | Anywhere | Same network, or anywhere with a tunnel |
| Certificate warning | No | Once per device (not with a tunnel) |

## Start your own server
Needs Node.js 22 or newer, or Docker.

- **Windows:** double-click `start.bat`.
- **Mac, Linux, Chromebook with Linux:** `./start.sh`
- **By hand:** `npm install`, then `npm start` (or `npm run start:server` to not open a browser)
- **Docker:** `LAN_HOST=<your computer's address> docker compose up -d`. In Windows PowerShell: `$env:LAN_HOST="192.168.1.20"; docker compose up -d`

Then use the web page for everything: open `http://localhost:8080`, create a cluster, and open its invite link or QR code on other devices.

## Why HTTPS, and the certificate warning
Browsers only expose WebGPU on `https://` or `localhost`. So self-host mode opens two ports:

- `8080`: plain HTTP, reachable from this computer only.
- `8443`: HTTPS for other devices, with a certificate the server makes for its own addresses. It is remade when the address changes or it is about to expire.

A self-made certificate causes a browser warning the first time (Advanced, then Proceed). Managed school or work devices may block that step. Use a tunnel there: `docker compose --profile tunnel up` starts a Cloudflare quick tunnel and prints a `https://....trycloudflare.com` address. Open that address, create the cluster there, and share its links. The address changes on each start, and traffic passes through Cloudflare.

## Settings
Environment variables, all optional.

| Name | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `HTTPS_PORT` | `8443` | HTTPS port, `0` turns it off (for use behind your own HTTPS proxy) |
| `HOST` | HTTP on `127.0.0.1`, HTTPS on all | Address both ports listen on |
| `LAN_HOST` | detected | Address or name for invite links and the certificate, comma separated. Required in Docker, which cannot see your real address |
| `PUBLIC_URL` | none | Address for invite links when you have a domain or proxy |
| `DATA_DIR` | `./data` | Holds `rooms.json` (cluster names and key hashes) and the certificate. Git-ignored |
| `TRUST_PROXY` | off | Set to `1` only behind a proxy that sets `X-Forwarded-For` |

Self-host mode serves private clusters only: the public network, `/api/status` and `/metrics` are off. `/healthz` stays on for monitoring, and each cluster page shows its own live status.

## Invite links
- `https://<server>/cluster#<id>.<key>`. Browsers never send the part after `#` to the server in a page request, so the key stays out of access logs. The pages send it inside the WebSocket or in an `Authorization` header.
- Anyone with the link is a full member: they can chat, add devices and see device names. Share it like a password.
- The browser that created the cluster also holds an owner key, which can reset the link or delete the cluster. If you clear that browser's data or press Forget, nobody can do either any more. The cluster is removed after 30 days without use.

## Problems
- **Other device cannot connect:** same network? Guest and school Wi-Fi often block device-to-device traffic. Allow port 8443 in the computer's firewall.
- **Invite link says `localhost`:** set `LAN_HOST`.
- **Joined but the GPU does not start:** open `/check` on that device. The first start downloads the model from Hugging Face and WebLLM from a CDN, so it needs internet access.
- **"Port 8080 is already in use":** it may already be running. Otherwise set `PORT`.
