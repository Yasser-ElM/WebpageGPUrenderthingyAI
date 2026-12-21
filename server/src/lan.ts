import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { X509Certificate } from "node:crypto";
import { generate } from "selfsigned";

/** Private IPv4 addresses other devices on the same network can reach, most likely one first. */
export function lanAddresses(ifaces = os.networkInterfaces()): string[] {
  const rank = (name: string, ip: string) => (/^(v(irtual)?eth|docker|br-|vmnet|vbox|utun|tun|tap|wg|tailscale|zt)/i.test(name) || /virtual|vpn|wsl|hyper-v/i.test(name) ? 10 : 0) + (ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : 2);
  return Object.entries(ifaces)
    .flatMap(([name, list]) => (list ?? []).filter((a) => a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")).map((a) => ({ ip: a.address, r: rank(name, a.address) })))
    .sort((a, b) => a.r - b.r).map((x) => x.ip);
}

/**
 * Browsers only allow WebGPU on https:// (or localhost), so other devices need HTTPS even at home.
 * This makes a self-signed certificate for this machine's addresses and reuses it until an address
 * is missing or it is about to expire. The private key stays in the data folder.
 */
export async function certificate(dir: string, hosts: string[]): Promise<{ key: string; cert: string }> {
  const keyFile = path.join(dir, "tls-key.pem"), certFile = path.join(dir, "tls-cert.pem");
  const all = ["localhost", "127.0.0.1", ...hosts];
  const isIp = (h: string) => /^\d+\.\d+\.\d+\.\d+$/.test(h);
  if (fs.existsSync(keyFile) && fs.existsSync(certFile)) {
    const cert = fs.readFileSync(certFile, "utf8"), x = new X509Certificate(cert);
    if (all.every((h) => (isIp(h) ? x.checkIP(h) : x.checkHost(h))) && Date.parse(x.validTo) - Date.now() > 7 * 864e5) return { key: fs.readFileSync(keyFile, "utf8"), cert };
  }
  const p = await generate([{ name: "commonName", value: "GPU Share (self-hosted)" }], {
    keyType: "ec", algorithm: "sha256", notAfterDate: new Date(Date.now() + 365 * 864e5),
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true },
      { name: "extKeyUsage", serverAuth: true },
      { name: "subjectAltName", altNames: all.map((h) => (isIp(h) ? { type: 7, ip: h } : { type: 2, value: h })) },
    ],
  });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keyFile, p.private, { mode: 0o600 }); fs.writeFileSync(certFile, p.cert);
  return { key: p.private, cert: p.cert };
}
