import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { bundle } from "../../scripts/build.js";

test("web/matchmaker.js is up to date (npm run build)", async () => {
  assert.equal(fs.readFileSync("web/matchmaker.js", "utf8"), await bundle());
});
