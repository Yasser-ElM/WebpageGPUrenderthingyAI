// For tests that only care about routing: stand-ins with the shape of sealed boxes. shared/sealed.test.ts uses the real ones.
/** Looks like a public key. */
export const KEY = "K".repeat(87);
/** Not sealed at all, so a test can see which box went where. */
export const box = (text: string) => Buffer.from(text.padEnd(30)).toString("base64url");
export const unbox = (b: string) => Buffer.from(b, "base64url").toString().trimEnd();
/** What a chat page does when a computer has been picked for its question. */
export const question = (routed: { to: string }, text = "hi") => ({ type: "question", to: routed.to, key: KEY, box: box(text) });
