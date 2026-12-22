/** Builds web/matchmaker.js: the Matchmaker that runs inside a tab, from the same code as the server's. */
import fs from "node:fs";
import { build } from "esbuild";

export async function bundle(): Promise<string> {
  const r = await build({ entryPoints: ["shared/browser.ts"], bundle: true, format: "esm", target: "es2022", write: false, banner: { js: "// Generated from shared/ by `npm run build`. Do not edit." } });
  return r.outputFiles[0].text;
}
if (process.argv[1]?.endsWith("build.ts")) fs.writeFileSync("web/matchmaker.js", await bundle());
