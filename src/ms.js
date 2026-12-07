/* OnBoard Microsoft stack track: Data Factory -> Fabric Warehouse -> Power BI semantic model -> report.
   Depends on SIM (core.js) and DAX (dax.js). */
var MS = (function () {
  "use strict";
  var SIMr = typeof SIM !== "undefined" ? SIM : require("./core.js");
  var DAXr = typeof DAX !== "undefined" ? DAX : require("./dax.js");
  var TSQLr = typeof TSQL !== "undefined" ? TSQL : require("./tsql.js");
  function toLite(sql) { return TSQLr.translate(sql).sql; }
  var Q3 = "BETWEEN 20260701 AND 20260930";

  /* ---------- reference warehouse views (Fabric Warehouse layer) ---------- */
  var REF = {
    vw_ed_visit: [
      "CREATE VIEW vw_ed_visit AS",
      "SELECT",
      "  enc.encounter_key,",
      "  dept.facility_key,",
      "  fac.facility_code,",
      "  enc.arrival_date_key,",
      "  disp.disposition_std,",
      "  enc.bh_flag,",
      "  (strftime('%s', enc.depart_ts) - strftime('%s', enc.arrival_ts)) / 60.0 AS minutes",
      "FROM fact_encounter AS enc",
      "JOIN dim_department AS dept ON dept.department_key = enc.department_key",
      "JOIN dim_facility AS fac ON fac.facility_key = dept.facility_key",
      "JOIN dim_patient AS pt ON pt.patient_key = enc.patient_key",
      "JOIN dim_disposition AS disp ON disp.disposition_key = enc.disposition_key",
      "WHERE dept.service_line = 'EMERGENCY'",
      "  AND UPPER(enc.record_status) <> 'VOID'",
      "  AND pt.is_test = 0;"
    ].join("\n"),
    vw_ed_financials_at_close: [
      "CREATE VIEW vw_ed_financials_at_close AS",
      "WITH at_close AS (",
      "  SELECT",
      "    encounter_key,",
      "    net_revenue,",
      "    direct_cost,",
      "    ROW_NUMBER() OVER (PARTITION BY encounter_key ORDER BY version DESC) AS version_rank",
      "  FROM fact_encounter_financials",
      "  WHERE posted_date_key <= 20261031",
      "),",
      "charges AS (",
      "  SELECT",
      "    encounter_key,",
      "    SUM(charge_amount) AS gross_charges",
      "  FROM fact_charge_line",
      "  GROUP BY encounter_key",
      ")",
      "SELECT",
      "  visit.encounter_key,",
      "  visit.facility_key,",
      "  visit.arrival_date_key,",
      "  ch.gross_charges,",
      "  ac.net_revenue,",
      "  ac.direct_cost",
      "FROM vw_ed_visit AS visit",
      "JOIN at_close AS ac ON ac.encounter_key = visit.encounter_key",
      "JOIN charges AS ch ON ch.encounter_key = visit.encounter_key",
      "WHERE ac.version_rank = 1;"
    ].join("\n")
  };
  var VIEW_COLS = {
    vw_ed_visit: ["encounter_key", "facility_key", "facility_code", "arrival_date_key", "disposition_std", "bh_flag", "minutes"],
    vw_ed_financials_at_close: ["encounter_key", "facility_key", "arrival_date_key", "gross_charges", "net_revenue", "direct_cost"]
  };
  // aggregate fingerprints used to grade a view against the reference
  var CHECK = {
    vw_ed_visit: "SELECT fac.facility_code, COUNT(*) AS visits, COUNT(DISTINCT v.encounter_key) AS encounters, SUM(v.disposition_std = 'LWBS') AS lwbs, SUM(v.bh_flag) AS bh, ROUND(SUM(v.minutes)) AS minutes FROM {v} AS v JOIN dim_facility AS fac ON fac.facility_key = v.facility_key WHERE v.arrival_date_key " + Q3 + " GROUP BY fac.facility_code",
    vw_ed_financials_at_close: "SELECT fac.facility_code, COUNT(*) AS rows_n, COUNT(DISTINCT v.encounter_key) AS encounters, ROUND(SUM(v.gross_charges)) AS gross, ROUND(SUM(v.net_revenue)) AS net, ROUND(SUM(v.direct_cost)) AS cost FROM {v} AS v JOIN dim_facility AS fac ON fac.facility_key = v.facility_key WHERE v.arrival_date_key " + Q3 + " GROUP BY fac.facility_code"
  };

  /* ---------- Power BI semantic model over the views ---------- */
  var SEMANTIC = {
    tables: [
      { name: "vw_ed_visit", columns: VIEW_COLS.vw_ed_visit },
      { name: "vw_ed_financials_at_close", columns: VIEW_COLS.vw_ed_financials_at_close },
      { name: "dim_facility", columns: ["facility_key", "facility_code", "facility_name", "city", "licensed_beds"] },
      { name: "dim_date", columns: ["date_key", "full_date", "year", "quarter", "month", "month_name", "day_of_week", "is_weekend", "fiscal_year", "fiscal_quarter"] }
    ],
    rels: [
      { from: "vw_ed_visit", fromCol: "facility_key", to: "dim_facility", toCol: "facility_key" },
      { from: "vw_ed_visit", fromCol: "arrival_date_key", to: "dim_date", toCol: "date_key" },
      { from: "vw_ed_financials_at_close", fromCol: "facility_key", to: "dim_facility", toCol: "facility_key" },
      { from: "vw_ed_financials_at_close", fromCol: "arrival_date_key", to: "dim_date", toCol: "date_key" }
    ]
  };
  var BY_FACILITY = { table: "dim_facility", col: "facility_code" };
  var PAGE_FILTERS = {
    q3_2026: { label: "Calendar Q3 2026", filters: [{ table: "dim_date", col: "year", value: 2026 }, { table: "dim_date", col: "quarter", value: 3 }] },
    fy27_q1: { label: "Fiscal FY27 Q1", filters: [{ table: "dim_date", col: "fiscal_year", value: 2027 }, { table: "dim_date", col: "fiscal_quarter", value: 1 }] },
    fy27_q3: { label: "Fiscal FY27 Q3", filters: [{ table: "dim_date", col: "fiscal_year", value: 2027 }, { table: "dim_date", col: "fiscal_quarter", value: 3 }] },
    all: { label: "All dates", filters: [] }
  };
  var GROUPS = { none: null, facility_code: BY_FACILITY, month_name: { table: "dim_date", col: "month_name" } };

  var REF_MEASURES = [
    "ED Visits = COUNTROWS(vw_ed_visit)",
    "LWBS Rate =",
    "    DIVIDE(",
    "        CALCULATE([ED Visits], vw_ed_visit[disposition_std] = \"LWBS\"),",
    "        [ED Visits]",
    "    )",
    "Net Revenue = SUM(vw_ed_financials_at_close[net_revenue])",
    "Contribution Margin =",
    "    SUMX(",
    "        vw_ed_financials_at_close,",
    "        vw_ed_financials_at_close[net_revenue] - vw_ed_financials_at_close[direct_cost]",
    "    )",
    "Margin % = DIVIDE([Contribution Margin], [Net Revenue])",
    "// Optional examples (not graded): FILTER and time intelligence",
    "Long Stay Visits = COUNTROWS(FILTER(vw_ed_visit, vw_ed_visit[minutes] > 240))",
    "ED Visits YTD = TOTALYTD([ED Visits], dim_date[full_date])",
    "ED Visits Fiscal YTD = TOTALYTD([ED Visits], dim_date[full_date], \"6/30\")",
    "ED Visits Last Year = CALCULATE([ED Visits], SAMEPERIODLASTYEAR(dim_date[full_date]))"
  ].join("\n");
  var REQUIRED_MEASURES = ["ED Visits", "LWBS Rate", "Net Revenue", "Contribution Margin", "Margin %"];

  /* ---------- Data Factory pipeline (config) ---------- */
  var PIPELINE_START = JSON.stringify({
    name: "pl_copy_encounter_financials",
    source_table: "fact_encounter_financials",
    load_type: "incremental",
    watermark_column: "arrival_date_key",
    lookback_days: 0,
    write_mode: "append",
    upsert_key: null
  }, null, 2);
  var PIPELINE_RULES = [
    { field: "source_table", ok: function (v) { return v === "fact_encounter_financials"; }, fail: "source_table must stay fact_encounter_financials." },
    { field: "load_type", ok: function (v) { return v === "incremental"; }, fail: "Keep load_type incremental. A full reload every night is the expensive way out." },
    { field: "watermark_column", ok: function (v) { return v === "posted_date_key"; }, fail: "The watermark must track when a row was posted. arrival_date_key isn't on this table, and adjustments post weeks after the visit." },
    { field: "lookback_days", ok: function (v) { return typeof v === "number" && v >= 1; }, fail: "Re-read at least a day behind the watermark so a late or failed run doesn't skip rows." },
    { field: "write_mode", ok: function (v) { return v === "upsert"; }, fail: "With a lookback, append writes the overlap twice. Upsert instead." },
    { field: "upsert_key", ok: function (v) { return v === "financial_key"; }, fail: "Upsert on the table's primary key, financial_key. encounter_key would collapse billing versions." }
  ];

  /* ---------- the week ---------- */
  var QUESTIONS = [
    { id: "ms_mon", day: "Mon", title: "Fix the pipeline", type: "config", layer: "Data Factory",
      from: "Rafael Ortiz", role: "Data Engineering Lead",
      ask: "Welcome to the Fabric team. Finance says Q3 revenue changes after we publish it, and last week's rerun double counted. Our Data Factory copy activity for billing is the suspect. Can you fix its settings?",
      spec: ["Edit the pipeline JSON in the editor.", "It must pick up late-arriving billing adjustments and be safe to rerun.", "Fields: source_table, load_type (full | incremental), watermark_column, lookback_days (number), write_mode (append | upsert | overwrite), upsert_key."],
      hints: ["Open the ER diagram: which date column on fact_encounter_financials changes when an adjustment posts?", "A lookback re-reads rows you already loaded. What write mode keeps that from duplicating them?", "Upsert needs the column that uniquely identifies a row in this table."],
      starter: PIPELINE_START,
      perfect: JSON.stringify({ name: "pl_copy_encounter_financials", source_table: "fact_encounter_financials", load_type: "incremental", watermark_column: "posted_date_key", lookback_days: 3, write_mode: "upsert", upsert_key: "financial_key" }, null, 2),
      wrong: JSON.stringify({ name: "pl_copy_encounter_financials", source_table: "fact_encounter_financials", load_type: "incremental", watermark_column: "posted_date_key", lookback_days: 3, write_mode: "append", upsert_key: null }, null, 2),
      read: function () { return "The copy activity now catches adjustments that post after the visit and can be rerun without double counting. That's why Thursday's numbers will match Finance's close."; } },
    { id: "ms_tue", day: "Tue", title: "Visit view", type: "view", layer: "Fabric Warehouse", view: "vw_ed_visit",
      from: "Rafael Ortiz", role: "Data Engineering Lead",
      ask: "The Power BI team shouldn't touch raw tables. Build the clean ED visit view in the warehouse; the semantic model will sit on it.",
      spec: ["Write CREATE VIEW vw_ed_visit AS … in T-SQL or SQLite. OnBoard translates common T-SQL (TOP, ISNULL, DATEDIFF, CONVERT, CREATE OR ALTER) to SQLite.", "One row per real ED visit, all dates: ED service line only, no voids, no test patients.", "Columns: encounter_key, facility_key, facility_code, arrival_date_key, disposition_std, bh_flag, minutes (arrival to departure; NULL when there's no departure)."],
      hints: ["This is Monday's ed_visits CTE from the SQL track, without the Q3 filter, saved as a view.", "minutes: DATEDIFF(MINUTE, arrival_ts, depart_ts) in T-SQL, or (strftime('%s', depart_ts) - strftime('%s', arrival_ts)) / 60.0. Both are NULL when depart_ts is NULL."],
      read: function () { return "vw_ed_visit is live in the warehouse. Everything downstream (the financial view, the semantic model and the report) builds on it."; } },
    { id: "ms_wed", day: "Wed", title: "Financials view", type: "view", layer: "Fabric Warehouse", view: "vw_ed_financials_at_close",
      from: "Marcus Ellery", role: "Director, Finance & Decision Support",
      ask: "I need one row per ED visit with its billing as of the Q3 close, so the Power BI model can't double count. Build it on Rafael's visit view.",
      spec: ["Write CREATE VIEW vw_ed_financials_at_close AS …", "One row per vw_ed_visit encounter that has financials.", "net_revenue and direct_cost from the highest version posted on or before 2026-10-31; gross_charges summed from fact_charge_line.", "Columns: encounter_key, facility_key, arrival_date_key, gross_charges, net_revenue, direct_cost."],
      hints: ["Select FROM vw_ed_visit so voids and test patients are already gone.", "Rank versions per encounter after filtering posted_date_key <= 20261031, and sum charge lines per encounter before joining."],
      read: function () { return "The financial view is one row per visit at the close version, so any SUM in Power BI is safe."; } },
    { id: "ms_thu", day: "Thu", title: "DAX measures", type: "dax", layer: "Power BI semantic model",
      from: "Nina Park", role: "Power BI Lead",
      ask: "Your views are in the semantic model. Write the measures the CFO's scorecard needs. We test them in a visual with rows by dim_facility[facility_code] and a page filter for calendar Q3 2026.",
      spec: ["One measure per line: Measure Name = DAX expression (indented lines continue it).", "ED Visits: count of visits.", "LWBS Rate: share of visits with disposition_std \"LWBS\" (a fraction, 0 to 1).", "Net Revenue: sum of net_revenue.", "Contribution Margin: net_revenue minus direct_cost, summed.", "Margin %: Contribution Margin ÷ Net Revenue.", "Model tables: vw_ed_visit, vw_ed_financials_at_close, dim_facility, dim_date.", "Optional, not graded: try FILTER(), TOTALYTD and SAMEPERIODLASTYEAR. The clean solution has hospital examples."],
      hints: ["COUNTROWS(vw_ed_visit) counts rows in the current filter context.", "CALCULATE([ED Visits], vw_ed_visit[disposition_std] = \"LWBS\") reuses a measure under an extra filter. DAX compares text without caring about case.", "Use DIVIDE instead of / so a facility with no revenue shows blank rather than an error, and reuse [ED Visits] instead of repeating it."],
      starter: "ED Visits = COUNTROWS(vw_ed_visit)\n",
      perfect: REF_MEASURES,
      wrong: REF_MEASURES.replace("        [ED Visits]", "        CALCULATE([ED Visits], ALL(dim_facility[facility_code]))"),
      wrongWhy: "Divides by the whole chain's visits (ALL removes the facility filter), so each hospital's rate shrinks.",
      read: function (vals) { return vals; } },
    { id: "ms_fri", day: "Fri", title: "CFO scorecard", type: "report", layer: "Power BI report",
      from: "Elaine Cho", role: "Chief Financial Officer",
      ask: "Build me one page I can read on my phone before the board meeting: the ED's Q3 margin, where walkouts are worst, and a per-hospital summary.",
      spec: ["Ship either deliverable.", "Dashboard: page filter Q3 2026 (calendar); a card showing Contribution Margin; a bar chart of LWBS Rate by facility_code; a table by facility_code with ED Visits, Net Revenue and Margin %.", "Or automation: an Activator alert that messages ED leadership when any hospital's LWBS Rate crosses a threshold, with a cooldown."],
      hints: ["Elaine reads on her phone: the alert route means she never has to open the page unless something's wrong.", "Hospitals report on a fiscal year starting July 1, so calendar Q3 2026 is the same as fiscal FY27 Q1. Either filter works; FY27 Q3 does not.", "Tiles use the measures you defined Thursday."],
      read: function () { return "Scorecard published. Elaine sees HRMC's thin margin and high walkout rate on one screen."; } }
  ];

  /* ---------- environment: keep the semantic model's views present ---------- */
  function viewSql(name) { return REF[name]; }
  function ensureViews(db, userSql) {
    ["vw_ed_visit", "vw_ed_financials_at_close"].forEach(function (v) {
      try { db.run("DROP VIEW IF EXISTS " + v); } catch (e) {}
      var sql = userSql && userSql[v];
      try { db.run(sql ? toLite(sql) : REF[v]); } catch (e) { db.run("DROP VIEW IF EXISTS " + v); db.run(REF[v]); }
    });
  }
  function installReferenceViews(db) {
    db.run(REF.vw_ed_visit.replace(/vw_ed_visit/g, "ref_vw_ed_visit"));
    db.run(REF.vw_ed_financials_at_close.replace("CREATE VIEW vw_ed_financials_at_close", "CREATE VIEW ref_vw_ed_financials_at_close").replace("FROM vw_ed_visit", "FROM ref_vw_ed_visit"));
  }

  /* ---------- row-level security: static roles on the semantic model ---------- */
  var ROLES = {
    everyone: { label: "Everyone (no RLS)", filters: [] },
    hrmc_director: { label: "HRMC ED director", filters: [{ table: "dim_facility", col: "facility_code", value: "HRMC" }] },
    bayv_director: { label: "BAYV ED director", filters: [{ table: "dim_facility", col: "facility_code", value: "BAYV" }] },
    npt_director: { label: "NPT ED director", filters: [{ table: "dim_facility", col: "facility_code", value: "NPT" }] }
  };

  /* ---------- Activator alert (Friday's automation deliverable) ---------- */
  var ALERT_START = JSON.stringify({
    name: "",
    object: "",
    measure: "",
    condition: { operator: ">", value: 0 },
    window: "q3_2026",
    action: { type: "", recipients: [] },
    cooldown_hours: 0
  }, null, 2);
  var ALERT_PERFECT = JSON.stringify({
    name: "ED walkouts above threshold",
    object: "dim_facility[facility_code]",
    measure: "LWBS Rate",
    condition: { operator: ">", value: 0.03 },
    window: "q3_2026",
    action: { type: "teams", recipients: ["ed-leadership"] },
    cooldown_hours: 24
  }, null, 2);
  var ALERT_RULES = [
    { ok: function (a) { return typeof a.name === "string" && a.name.trim().length > 3; }, fail: "Give the alert a name people will recognize in Teams." },
    { ok: function (a) { return a.object === "dim_facility[facility_code]"; }, fail: "object: alert per hospital, so use dim_facility[facility_code]. One alert for the whole chain hides which ED is in trouble." },
    { ok: function (a) { return a.measure === "LWBS Rate"; }, fail: "measure: watch the walkout measure from Thursday, [LWBS Rate]." },
    { ok: function (a) { return a.condition && a.condition.operator === ">" && typeof a.condition.value === "number" && a.condition.value >= 0.02 && a.condition.value <= 0.05; }, fail: "condition: LWBS Rate is a fraction. Trigger above a threshold between 0.02 (the national rate) and 0.05." },
    { ok: function (a) { return a.action && ["teams", "email"].indexOf(a.action.type) >= 0 && Array.isArray(a.action.recipients) && a.action.recipients.length > 0; }, fail: "action: send a Teams message or email to at least one recipient." },
    { ok: function (a) { return typeof a.cooldown_hours === "number" && a.cooldown_hours >= 1; }, fail: "cooldown_hours: at least 1, or a bad night pages leadership every refresh." }
  ];
  function fireAlert(db, measuresText, a) {
    var res = evalMeasures(db, measuresText, [a.measure], "facility_code", a.window);
    return res.values.map(function (r) { return { object: r[0], value: r[1], fired: r[1] !== null && (a.condition.operator === ">" ? r[1] > a.condition.value : r[1] < a.condition.value) }; });
  }

  /* ---------- graders ---------- */
  function result(ok, why, items, score) { return { ok: ok, why: why, rd: { score: score, items: items || [], rank: score >= 95 ? "Staff-level" : score >= 85 ? "Senior" : score >= 70 ? "Solid" : "Needs a review" } }; }

  function gradeConfig(text) {
    var cfg;
    try { cfg = JSON.parse(text); } catch (e) { return result(false, "That isn't valid JSON: " + e.message); }
    var fails = PIPELINE_RULES.filter(function (r) { return !r.ok(cfg[r.field]); });
    if (fails.length) return result(false, fails.map(function (r) { return r.field + ": " + r.fail; }).join("\n"));
    return result(true, "", [], 100);
  }

  function gradeView(db, q, sql) {
    var name = q.view;
    var raw = sql;
    try { sql = toLite(sql); } catch (e) { return result(false, "T-SQL: " + e.message); }
    if (!new RegExp("create\\s+view\\s+(?:\\[?dbo\\]?\\.)?\\[?" + name + "\\]?\\s", "i").test(sql)) return result(false, "Start with CREATE VIEW " + name + " AS … (CREATE OR ALTER VIEW works too).");
    var saved = null;
    try { saved = db.exec("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = '" + name + "'"); } catch (e) {}
    try { db.run("DROP VIEW IF EXISTS " + name); db.run(sql); }
    catch (e) { restore(); return result(false, "SQL error: " + e.message); }
    var cols = db.exec("PRAGMA table_info(" + name + ")");
    var have = cols.length ? cols[0].values.map(function (r) { return String(r[1]).toLowerCase(); }) : [];
    var missing = VIEW_COLS[name].filter(function (c) { return have.indexOf(c) < 0; });
    if (missing.length) { restore(); return result(false, "The view is missing column" + (missing.length > 1 ? "s" : "") + ": " + missing.join(", ") + "."); }
    var got, exp;
    try { got = SIMr.run(db, CHECK[name].replace("{v}", name)); exp = SIMr.run(db, CHECK[name].replace("{v}", "ref_" + name)); }
    catch (e) { restore(); return result(false, "SQL error while checking the view: " + e.message); }
    var chk = SIMr.checkCorrect(got, exp);
    if (!chk.ok) { restore(); return result(false, chk.why.replace("Check your filters.", "Q3 totals by facility (visits, rows, keys, sums) don't match. Check filters and grain.")); }
    var rd = SIMr.readability(raw, VIEW_COLS[name], REF[name]);
    return { ok: true, why: "", rd: rd };
    function restore() {
      try { db.run("DROP VIEW IF EXISTS " + name); if (saved && saved.length) db.run(saved[0].values[0][0]); else db.run(REF[name]); } catch (e) {}
    }
  }

  function evalMeasures(db, text, names, groupKey, filterKey, roleKey) {
    var defs = DAXr.parseMeasures(text);
    var filters = (PAGE_FILTERS[filterKey || "q3_2026"] || PAGE_FILTERS.q3_2026).filters;
    var role = ROLES[roleKey || "everyone"] || ROLES.everyone;
    return DAXr.evaluate(db, SEMANTIC, defs, names, GROUPS[groupKey || "facility_code"], filters, role.filters);
  }

  function gradeDax(db, text) {
    var defs;
    try { defs = DAXr.parseMeasures(text); } catch (e) { return result(false, "DAX syntax: " + e.message); }
    var names = defs.map(function (d) { return d.name.toLowerCase(); });
    var missing = REQUIRED_MEASURES.filter(function (m) { return names.indexOf(m.toLowerCase()) < 0; });
    if (missing.length) return result(false, "Define " + missing.map(function (m) { return "[" + m + "]"; }).join(", ") + ".");
    var got, exp;
    try { got = evalMeasures(db, text, REQUIRED_MEASURES); }
    catch (e) { return result(false, "DAX error: " + e.message); }
    exp = evalMeasures(db, REF_MEASURES, REQUIRED_MEASURES);
    for (var i = 0; i < exp.values.length; i++) {
      for (var j = 1; j < exp.columns.length; j++) {
        var a = got.values[i] ? got.values[i][j] : undefined, b = exp.values[i][j];
        var same = (a === null && b === null) || (typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= Math.max(1e-4, Math.abs(b) * 1e-6));
        if (!same) return result(false, "[" + exp.columns[j] + "] for " + exp.values[i][0] + " is " + fmt(exp.columns[j], a) + "; expected a different value. Check its filter context.");
      }
    }
    // DAX style rules (deterministic)
    var items = [];
    var slash = defs.filter(function (d) { return /\)\s*\/|\]\s*\//.test(d.src); });
    if (slash.length) items.push({ rule: "Division with /", pts: -10, note: slash.map(function (d) { return "[" + d.name + "]"; }).join(", ") + ": use DIVIDE so empty denominators return blank." });
    var bodies = defs.map(function (d) { return { name: d.name, body: d.src.replace(/\s+/g, "").toLowerCase() }; });
    var repeated = defs.filter(function (d) { return bodies.some(function (b) { return b.name !== d.name && b.body.length > 12 && d.src.replace(/\s+/g, "").toLowerCase().indexOf(b.body) >= 0 && d.src.replace(/\s+/g, "").toLowerCase() !== b.body; }); });
    if (repeated.length) items.push({ rule: "Repeated logic", pts: -5, note: repeated.map(function (d) { return "[" + d.name + "]"; }).join(", ") + " repeats another measure's formula. Reference the measure instead." });
    var long = text.split("\n").filter(function (l) { return l.length > 100; }).length;
    if (long) items.push({ rule: "Long lines", pts: -Math.min(6, long * 2), note: "Break long DAX across indented lines." });
    var score = Math.max(0, 100 + items.reduce(function (s, x) { return s + x.pts; }, 0));
    return result(true, "", items, score);
  }

  var REPORT_REQS = [
    { label: "Page filter is calendar Q3 2026 (or fiscal FY27 Q1)", ok: function (r) { return r.filter === "q3_2026" || r.filter === "fy27_q1"; } },
    { label: "A card showing Contribution Margin", ok: function (r) { return r.tiles.some(function (t) { return t.visual === "card" && t.measures.indexOf("Contribution Margin") >= 0; }); } },
    { label: "A bar chart of LWBS Rate by facility_code", ok: function (r) { return r.tiles.some(function (t) { return t.visual === "bar" && t.group === "facility_code" && t.measures.indexOf("LWBS Rate") >= 0; }); } },
    { label: "A table by facility_code with ED Visits, Net Revenue and Margin %", ok: function (r) { return r.tiles.some(function (t) { return t.visual === "table" && t.group === "facility_code" && ["ED Visits", "Net Revenue", "Margin %"].every(function (m) { return t.measures.indexOf(m) >= 0; }); }); } }
  ];
  function gradeAlert(db, text, measuresText) {
    var a;
    try { a = JSON.parse(text); } catch (e) { return result(false, "That isn't valid JSON: " + e.message); }
    var fails = ALERT_RULES.filter(function (r) { return !r.ok(a); });
    if (fails.length) return result(false, fails.map(function (r) { return r.fail; }).join("\n"));
    var fired;
    try { fired = fireAlert(db, measuresText || REF_MEASURES, a); } catch (e) { return result(false, "The alert couldn't evaluate: " + e.message); }
    var r = result(true, "", [], 100); r.fired = fired; return r;
  }
  function gradeReport(report) {
    if (report.alert && report.alertPassed) return result(true, "", [], 100);
    var fails = REPORT_REQS.filter(function (r) { return !r.ok(report); });
    if (fails.length) return result(false, "Still missing:\n" + fails.map(function (r) { return "• " + r.label; }).join("\n"));
    var extra = report.tiles.length - 3, items = extra > 1 ? [{ rule: "Busy page", pts: -Math.min(15, (extra - 1) * 5), note: report.tiles.length + " tiles. Executives read three; cut the rest." }] : [];
    return result(true, "", items, Math.max(0, 100 + items.reduce(function (s, x) { return s + x.pts; }, 0)));
  }
  var PERFECT_REPORT = { filter: "q3_2026", tiles: [
    { visual: "card", measures: ["Contribution Margin"], group: "none" },
    { visual: "bar", measures: ["LWBS Rate"], group: "facility_code" },
    { visual: "table", measures: ["ED Visits", "Net Revenue", "Margin %"], group: "facility_code" }] };
  var WRONG_REPORT = { filter: "fy27_q3", tiles: PERFECT_REPORT.tiles };

  function fmt(name, v) {
    if (v === null || v === undefined) return "(blank)";
    if (/rate|%/i.test(name)) return (100 * v).toFixed(1) + "%";
    if (/revenue|margin|cost|charges/i.test(name)) return SIMr.money(v);
    return Math.round(v).toLocaleString();
  }

  return { QUESTIONS: QUESTIONS, SEMANTIC: SEMANTIC, PAGE_FILTERS: PAGE_FILTERS, GROUPS: GROUPS, REF: REF, VIEW_COLS: VIEW_COLS,
           REF_MEASURES: REF_MEASURES, REQUIRED_MEASURES: REQUIRED_MEASURES, PIPELINE_START: PIPELINE_START,
           PERFECT_REPORT: PERFECT_REPORT, WRONG_REPORT: WRONG_REPORT, REPORT_REQS: REPORT_REQS,
           ensureViews: ensureViews, installReferenceViews: installReferenceViews, viewSql: viewSql,
           ROLES: ROLES, ALERT_START: ALERT_START, ALERT_PERFECT: ALERT_PERFECT, gradeAlert: gradeAlert, fireAlert: fireAlert,
           gradeConfig: gradeConfig, gradeView: gradeView, gradeDax: gradeDax, gradeReport: gradeReport, evalMeasures: evalMeasures, fmt: fmt };
})();
if (typeof module !== "undefined") module.exports = MS;
