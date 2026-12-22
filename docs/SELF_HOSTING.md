# Run it yourself

Same web pages and matchmaker code as the public site, on your own computer.

| | Locked room on the public site | Your own server |
|---|---|---|
| Setup | Press **Start a room** | `start.bat`, `npm start` or Docker |
| Who relays the messages | The site (kept in memory only) | Your computer |
| Where devices can be | Anywhere | Same network, or anywhere with a tunnel |
| Certificate warning | No | Once per device (not with a tunnel) |

## Start your own server
Needs Node.js 22 or newer, or Docker.

- **Windows:** double-click `start.bat`.
- **Mac, Linux, Chromebook with Linux:** `./start.sh`
- **By hand:** `npm install`, then `npm start` (or `npm run start:server` to not open a browser)
- **Docker:** `LAN_HOST=<your computer's address> docker compose up -d`. In Windows PowerShell: `$env:LAN_HOST="192.168.1.20"; docker compose up -d`

Then use the web page for everything: open `http://localhost:8080`, start a room, and open its address on other devices.

## Why HTTPS, and the certificate warning
Browsers only expose WebGPU on `https://` or `localhost`. So self-host mode opens two ports:

- `8080`: plain HTTP, reachable from this computer only.
- `8443`: HTTPS for other devices, with a certificate the server makes for its own addresses. It is remade when the address changes or it is about to expire.

A self-made certificate causes a browser warning the first time (Advanced, then Proceed). Managed school or work devices may block that step. Use a tunnel there: `docker compose --profile tunnel up` starts a Cloudflare quick tunnel and prints a `https://....trycloudflare.com` address. Open that address, start the room there, and share its address. The address changes on each start, and traffic passes through Cloudflare.

## Settings
Environment variables, all optional.

| Name | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `HTTPS_PORT` | `8443` | HTTPS port, `0` turns it off (for use behind your own HTTPS proxy) |
| `HOST` | HTTP on `127.0.0.1`, HTTPS on all | Address both ports listen on |
| `LAN_HOST` | detected | Address or name for room addresses and the certificate, comma separated. Required in Docker, which cannot see your real address |
| `PUBLIC_URL` | none | Address for rooms when you have a domain or proxy. Required for a domain: the server refuses names it does not know. Addresses like `192.168.1.5`, names like `mypc` or `mypc.local`, and the built-in tunnel work without it |
| `DATA_DIR` | `./data` | Holds `rooms.json` (room names, models and hashes) and the certificate. Git-ignored |
| `ADMIN_TOKEN` | none | Lets you delete any room |
| `METRICS_TOKEN` | none | Password for `/metrics` |
| `TRUST_PROXY` | off | Set to `1` only behind one proxy that sets `X-Forwarded-For`. The last address in it is used |

`/status`, `/healthz` and `/metrics` work as on the public site.

## Who can get in
- Anyone who can reach the server sees its list of rooms and can start one. Lock your room if that is a problem.
- `https://<server>/#<id>` is a room's address. The code of a locked room is never part of it, so pass the code on separately.
- Only the browser that made a room can lock, unlock or delete it. If you clear that browser's data, set `ADMIN_TOKEN` and use the command in `docs/RUNBOOK.md`, section F. Rooms unused for 7 days are deleted.

## Problems
- **Other device cannot connect:** same network? Guest and school Wi-Fi often block device-to-device traffic. Allow port 8443 in the computer's firewall.
- **Room address says `localhost`:** set `LAN_HOST`.
- **Joined but the GPU does not start:** open `/check` on that device. The first start downloads the model from Hugging Face and WebLLM from a CDN, so it needs internet access.
- **"Port 8080 is already in use":** it may already be running. Otherwise set `PORT`.
