// End to end: a clean clone builds the page, and the built page boots and grades in a headless-free check.
import { test } from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { build } = require("../src/build.js");

test("build produces one self-contained page with every answer key graded as expected", async () => {
  const out = new URL("../dist/test-build.html", import.meta.url).pathname;
  const r = await build(out);
  const html = readFileSync(out, "utf8");
  assert.ok(r.bytes > 500000, "wasm and engines are inlined");
  assert.ok(!/<script[^>]+src=/i.test(html), "no external scripts");
  assert.ok(!/<link[^>]+stylesheet/i.test(html), "no external stylesheets");
  for (const [id, tiers] of Object.entries(r.key)) {
    if (tiers.wrong) assert.equal(tiers.wrong.pass, false, `${id} wrong tier must fail`);
    if (tiers.perfect) assert.deepEqual([tiers.perfect.pass, tiers.perfect.score], [true, 100], `${id} perfect tier`);
    for (const t of ["weak", "mid"]) if (tiers[t]) assert.ok(tiers[t].pass && tiers[t].score < 100, `${id} ${t} passes below 100`);
  }
});
