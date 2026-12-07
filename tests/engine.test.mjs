import { test } from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const initSqlJs = require("sql.js");
const SIM = require("../src/core.js"), MS = require("../src/ms.js"), DAX = require("../src/dax.js"), TSQL = require("../src/tsql.js");
const db = SIM.buildDb(await initSqlJs());
MS.installReferenceViews(db); MS.ensureViews(db, {});
const exp = Object.fromEntries(SIM.QUESTIONS.map(q => [q.id, SIM.expected(db, q)]));

test("warehouse is seeded and deterministic", () => {
  assert.deepEqual(exp.mon.values, [["BAYV", 1451], ["HRMC", 3386], ["NPT", 2144]]);
});

test("every SQL reference grades correct at 100 readability", () => {
  for (const q of SIM.QUESTIONS) {
    assert.ok(SIM.checkCorrect(SIM.run(db, q.ref), exp[q.id]).ok, q.id);
    assert.equal(SIM.readability(q.ref, exp[q.id].columns, q.ref).score, 100, q.id);
  }
});

test("warehouse traps are real", () => {
  const n = s => db.exec(s)[0].values[0][0];
  assert.ok(n("SELECT COUNT(*) FROM fact_encounter e JOIN dim_provider p ON p.provider_key = e.provider_key JOIN dim_provider p2 ON p2.npi = p.npi") >
            n("SELECT COUNT(*) FROM fact_encounter e JOIN dim_provider p ON p.provider_key = e.provider_key"), "SCD2 npi join duplicates");
  assert.ok(n("SELECT COUNT(*) FROM fact_encounter_financials WHERE posted_date_key > 20261031") > 0, "late-arriving adjustments exist");
  assert.equal(n("SELECT COUNT(*) FROM (SELECT f.encounter_key, f.gross_charges g, (SELECT ROUND(SUM(charge_amount), 2) FROM fact_charge_line c WHERE c.encounter_key = f.encounter_key) s FROM fact_encounter_financials f WHERE version = 1) WHERE ABS(g - s) > 0.01"), 0, "charge lines sum to gross");
});

test("DAX engine matches the SQL track", () => {
  const r = MS.evalMeasures(db, MS.REF_MEASURES, ["LWBS Rate", "Net Revenue"]);
  r.values.forEach((row, i) => {
    assert.ok(Math.abs(row[1] * 100 - exp.wed.values[i][3]) < 0.051, "LWBS " + row[0]);
    assert.ok(Math.abs(row[2] - exp.thu.values[i][2]) <= 1, "net revenue " + row[0]);
  });
});

test("DAX filter context: override, REMOVEFILTERS, case-insensitive text, FILTER, YTD", () => {
  const m = MS.REF_MEASURES + '\nH = CALCULATE([ED Visits], dim_facility[facility_code] = "hrmc")\nAll Sites = CALCULATE([ED Visits], REMOVEFILTERS(dim_facility))';
  const r = MS.evalMeasures(db, m, ["H", "All Sites", "Long Stay Visits", "ED Visits YTD", "ED Visits Fiscal YTD"]);
  assert.ok(r.values.every(v => v[1] === 3386 && v[2] === 6981));
  const ls = db.exec("SELECT COUNT(*) FROM vw_ed_visit WHERE minutes > 240 AND facility_key = 1 AND arrival_date_key BETWEEN 20260701 AND 20260930")[0].values[0][0];
  assert.equal(r.values.find(v => v[0] === "HRMC")[3], ls);
  const ytd = db.exec("SELECT COUNT(*) FROM vw_ed_visit WHERE facility_key = 1 AND arrival_date_key BETWEEN 20260101 AND 20260930")[0].values[0][0];
  assert.equal(r.values.find(v => v[0] === "HRMC")[4], ytd);
  assert.equal(r.values.find(v => v[0] === "HRMC")[5], 3386, "fiscal YTD at FY27 Q1 equals the quarter");
  assert.throws(() => DAX.parseMeasures("X = SUM("), /ends too early|Expected/);
});

test("T-SQL translates and runs", () => {
  const one = s => db.exec(TSQL.translate(s).sql)[0].values;
  assert.deepEqual(one("SELECT TOP 2 facility_code FROM dbo.dim_facility ORDER BY facility_code"), [["BAYV"], ["HRMC"]]);
  assert.deepEqual(one("SELECT ISNULL(NULL, 5), LEN('ab  '), N'a' + 'b'"), [[5, 2, "ab"]]);
  assert.deepEqual(one("SELECT DATEDIFF(MINUTE, '2026-07-01 10:00:00', '2026-07-01 13:35:00'), CAST('2026-07-01 10:00:00' AS DATE)"), [[215, "2026-07-01"]]);
  const tue = SIM.QUESTIONS[1];
  const tsql = tue.ref.replace("(strftime('%s', depart_ts) - strftime('%s', arrival_ts)) / 60.0", "DATEDIFF(MINUTE, arrival_ts, depart_ts)");
  assert.ok(SIM.checkCorrect(db.exec(TSQL.translate(tsql).sql).pop(), exp.tue).ok);
});

test("row-level security limits every visual and survives REMOVEFILTERS", () => {
  const r = MS.evalMeasures(db, MS.REF_MEASURES, ["ED Visits"], "facility_code", "q3_2026", "hrmc_director");
  assert.deepEqual(r.values, [["HRMC", 3386]]);
  const t = MS.evalMeasures(db, MS.REF_MEASURES + "\nAll = CALCULATE([ED Visits], REMOVEFILTERS(dim_facility))", ["All"], "none", "q3_2026", "bayv_director");
  assert.deepEqual(t.values, [[1451]]);
});

test("Activator alert: rules gate it, then it fires only where LWBS crosses the threshold", () => {
  assert.equal(MS.gradeAlert(db, MS.ALERT_START).ok, false);
  const a = MS.gradeAlert(db, MS.ALERT_PERFECT);
  assert.ok(a.ok);
  assert.deepEqual(a.fired.filter(f => f.fired).map(f => f.object), ["HRMC"]);
  const noCooldown = JSON.parse(MS.ALERT_PERFECT); noCooldown.cooldown_hours = 0;
  assert.match(MS.gradeAlert(db, JSON.stringify(noCooldown)).why, /cooldown/);
});
