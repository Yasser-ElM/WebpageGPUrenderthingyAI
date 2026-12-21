// Browser half of passkey sign-in. The server half is shared/accounts.ts.
import { accountApi } from "/app.js";
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const challenge = async () => bytes((await accountApi("/challenge", { method: "POST" })).challenge);

export async function createPasskey(name) {
  const c = await navigator.credentials.create({ publicKey: {
    challenge: await challenge(), rp: { name: "GPU Share", id: location.hostname },
    user: { id: crypto.getRandomValues(new Uint8Array(16)), name, displayName: name },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "preferred" }, attestation: "none",
  } });
  return { id: b64u(c.rawId), publicKey: b64u(c.response.getPublicKey()), alg: c.response.getPublicKeyAlgorithm(), clientData: b64u(c.response.clientDataJSON), authData: b64u(c.response.getAuthenticatorData()) };
}
export async function usePasskey() {
  const c = await navigator.credentials.get({ publicKey: { challenge: await challenge(), rpId: location.hostname, userVerification: "preferred" } });
  return { id: b64u(c.rawId), clientData: b64u(c.response.clientDataJSON), authData: b64u(c.response.authenticatorData), signature: b64u(c.response.signature) };
}
