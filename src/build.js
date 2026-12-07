// Builds dist/index.html: one self-contained page (SQLite wasm, engines and answer keys inlined, no outside loads).
// Answer-key tiers are graded here with the real graders, so the page shows what each tier should score.
const fs = require("fs"), path = require("path"), initSqlJs = require("sql.js");
const SIM = require("./core.js"), MS = require("./ms.js"), SQL_KEY = require("./sql_key.js"), MS_KEY = require("./ms_key.js");
const read = f => fs.readFileSync(path.join(__dirname, f), "utf8");

async function gradeKeys() {
  const db = SIM.buildDb(await initSqlJs()), key = {};
  for (const q of SIM.QUESTIONS) {
    const exp = SIM.expected(db, q); key[q.id] = {};
    for (const [tier, v] of Object.entries(SQL_KEY[q.id])) {
      let pass = false, score = null;
      try { const got = SIM.run(db, v.sql); pass = SIM.checkCorrect(got, exp).ok; if (pass) score = SIM.readability(v.sql, got.columns, q.ref).score; } catch (e) {}
      key[q.id][tier] = { sql: v.sql, pass, score };
    }
  }
  MS.installReferenceViews(db); MS.ensureViews(db, {});
  for (const [id, tiers] of Object.entries(MS_KEY)) {
    const q = MS.QUESTIONS.find(x => x.id === id); key[id] = {};
    for (const [tier, sql] of Object.entries(tiers)) {
      const r = tier === "alert" ? MS.gradeAlert(db, sql) : q.type === "config" ? MS.gradeConfig(sql) : q.type === "view" ? MS.gradeView(db, q, sql) : q.type === "dax" ? MS.gradeDax(db, sql) : MS.gradeReport(JSON.parse(sql));
      key[id][tier] = { sql, pass: r.ok, score: r.ok ? r.rd.score : null };
    }
    MS.ensureViews(db, {});
  }
  return key;
}

async function build(out = path.join(__dirname, "..", "dist", "index.html")) {
  const key = await gradeKeys();
  const wasmPath = require.resolve("sql.js/dist/sql-wasm.wasm");
  let html = read("template.html").replace(/\\u([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
  const parts = {
    "/*SQLJS*/": fs.readFileSync(require.resolve("sql.js/dist/sql-wasm.js"), "utf8"),
    "/*CORE*/": read("core.js"), "/*DAX*/": read("dax.js"), "/*TSQL*/": read("tsql.js"), "/*MS*/": read("ms.js"),
    "/*WASM*/": fs.readFileSync(wasmPath).toString("base64"),
    "/*UAT*/": "var UAT_KEY = " + JSON.stringify(key).replace(/</g, "\\u003c") + ";"
  };
  for (const [k, v] of Object.entries(parts)) html = html.split(k).join(v);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);
  return { out, bytes: html.length, key };
}
module.exports = { build, gradeKeys };
if (require.main === module) build().then(r => console.log("built", r.out, r.bytes, "bytes"));
