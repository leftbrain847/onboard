/* OnBoard core: data generator, questions, grading, readability scoring. Pure JS, no DOM. */
var SIM = (function () {
  "use strict";

  /* ---------- config objects (swap these to make a new company/season) ---------- */
  var CLOSE_DATE_KEY = 20261031; // Q3 books close; later postings belong to Q4
  var COMPANY = {
    name: "Harbor Ridge Health",
    season: "Season 1 · Week 1",
    track: "Emergency Department",
    seed: 20261206,
    start: "2026-06-15", end: "2026-10-15",          // data window (wider than Q3 on purpose)
    testShare: 0.01, voidShare: 0.015, missingDepart: 0.004
  };

  var FACILITIES = [
    { id: 1, code: "HRMC", name: "Harbor Ridge Medical Center", city: "Baltimore", beds: 412, edDept: 10, cardDept: 11, edName: "Emergency Department",
      perDay: 40, lwbs: 0.046, admit: 0.21, d2p: 36, los: 214, board: 230, netDc: 640, costRatio: 0.99,
      codes: { DISCHARGED: "DC Home", ADMITTED: "Admit", TRANSFERRED: "TRF-ACUTE", LWBS: "LWBS", LEFT_AFTER_SEEN: "AMA", EXPIRED: "Expired" } },
    { id: 2, code: "BAYV", name: "Bayview Community Hospital", city: "Annapolis", beds: 168, edDept: 20, cardDept: 21, edName: "Emergency Dept",
      perDay: 18, lwbs: 0.012, admit: 0.14, d2p: 14, los: 141, board: 85, netDc: 560, costRatio: 0.71,
      codes: { DISCHARGED: "01", ADMITTED: "09", TRANSFERRED: "02", LWBS: "LWOBS", LEFT_AFTER_SEEN: "07", EXPIRED: "20" } },
    { id: 3, code: "NPT", name: "Northpoint Hospital", city: "Frederick", beds: 236, edDept: 30, cardDept: 31, edName: "ED - Northpoint",
      perDay: 26, lwbs: 0.024, admit: 0.17, d2p: 22, los: 169, board: 130, netDc: 600, costRatio: 0.84,
      codes: { DISCHARGED: "Discharged", ADMITTED: "Admitted", TRANSFERRED: "Transferred", LWBS: "Left w/o being seen", LEFT_AFTER_SEEN: "Eloped", EXPIRED: "Deceased" } }
  ];

  /* ---------- seeded randomness ---------- */
  function rng(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function normal(r) { var u = 1 - r(), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
  function logn(r, median, sigma) { return median * Math.exp(sigma * normal(r)); }
  function pick(r, arr) { return arr[Math.floor(r() * arr.length)]; }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function ts(ms) { var d = new Date(ms); return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()) + " " + pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes()) + ":00"; }
  function day(ms) { return ts(ms).slice(0, 10); }
  var MIN = 60000;

  /* ---------- warehouse model (drives DDL, schema panel and ER diagram) ---------- */
  var MODEL = {
    tables: [
      { name: "fact_encounter", kind: "fact", grain: "One row per encounter (ED and cardiology)", x: 355, y: 236,
        cols: [["encounter_key", "INTEGER", "PK"], ["encounter_id", "TEXT", "NK"], ["patient_key", "INTEGER", "FK"], ["department_key", "INTEGER", "FK"], ["provider_key", "INTEGER", "FK"], ["disposition_key", "INTEGER", "FK"], ["arrival_date_key", "INTEGER", "FK"],
               ["arrival_ts", "TEXT", ""], ["provider_seen_ts", "TEXT", ""], ["admit_decision_ts", "TEXT", ""], ["depart_ts", "TEXT", ""], ["esi_level", "INTEGER", ""], ["bh_flag", "INTEGER", ""], ["record_status", "TEXT", ""]],
        notes: ["Voided encounters stay in the table. record_status casing varies by source system.", "Cardiology direct admits share this table; filter on dim_department.service_line.", "provider_key is NULL for LWBS visits (no provider saw them). An INNER JOIN to dim_provider silently drops every walkout."] },
      { name: "fact_encounter_financials", kind: "fact", grain: "One row per encounter per billing version", x: 355, y: 600,
        cols: [["financial_key", "INTEGER", "PK"], ["encounter_key", "INTEGER", "FK"], ["version", "INTEGER", ""], ["posted_date_key", "INTEGER", "FK"], ["gross_charges", "REAL", ""], ["net_revenue", "REAL", ""], ["direct_cost", "REAL", ""], ["indirect_cost", "REAL", ""]],
        notes: ["Several rows per encounter. Use the highest version or you double count.", "Late-arriving adjustments: versions keep posting after the quarter closes. Reported numbers use only versions posted by the close date.", "Some voided encounters still have rows here."] },
      { name: "fact_charge_line", kind: "fact", grain: "One row per charge line (CPT code) per encounter", x: 10, y: 444,
        cols: [["charge_line_key", "INTEGER", "PK"], ["encounter_key", "INTEGER", "FK"], ["cpt_code", "TEXT", ""], ["charge_description", "TEXT", ""], ["units", "INTEGER", ""], ["charge_amount", "REAL", ""]],
        notes: ["Finer grain than fact_encounter_financials. Joining the two directly repeats each financial row once per charge line. Aggregate charges to the encounter first."] },
      { name: "dim_provider", kind: "dim", grain: "One row per provider per assignment period (SCD type 2)", x: 700, y: 370,
        cols: [["provider_key", "INTEGER", "PK"], ["npi", "TEXT", "NK"], ["provider_name", "TEXT", ""], ["specialty", "TEXT", ""], ["department_key", "INTEGER", "FK"], ["effective_from", "TEXT", ""], ["effective_to", "TEXT", ""], ["is_current", "INTEGER", ""]],
        notes: ["Type 2: a provider who changes departments gets a new row. Join facts on provider_key, never npi, or visits duplicate.", "is_current = 1 shows today's assignment, not the one at the time of the visit."] },
      { name: "metric_catalog", kind: "ref", grain: "One row per governed metric definition", x: 10, y: 640,
        cols: [["metric_id", "TEXT", "PK"], ["metric_name", "TEXT", ""], ["owner", "TEXT", ""], ["definition", "TEXT", ""], ["notes", "TEXT", ""]],
        notes: ["Two teams define ED length of stay differently. Tickets say which definition they want."] },
      { name: "dim_patient", kind: "dim", grain: "One row per patient MRN per facility (SCD type 1)", x: 355, y: 16,
        cols: [["patient_key", "INTEGER", "PK"], ["mrn", "TEXT", "NK"], ["facility_key", "INTEGER", "FK"], ["enterprise_id", "TEXT", ""], ["birth_year", "INTEGER", ""], ["sex", "TEXT", ""], ["is_test", "INTEGER", ""]],
        notes: ["Test patients live in production. Exclude is_test = 1.", "enterprise_id is NULL for some patients, so cross-facility matching is incomplete."] },
      { name: "dim_department", kind: "dim", grain: "One row per department per facility", x: 700, y: 196,
        cols: [["department_key", "INTEGER", "PK"], ["facility_key", "INTEGER", "FK"], ["department_name", "TEXT", ""], ["service_line", "TEXT", ""], ["cost_center", "TEXT", "NK"]],
        notes: ["department_name differs by hospital. service_line is the conformed attribute."] },
      { name: "dim_facility", kind: "dim", grain: "One row per hospital", x: 700, y: 16,
        cols: [["facility_key", "INTEGER", "PK"], ["facility_code", "TEXT", "NK"], ["facility_name", "TEXT", ""], ["city", "TEXT", ""], ["licensed_beds", "INTEGER", ""]],
        notes: [] },
      { name: "dim_disposition", kind: "dim", grain: "One row per source disposition code per source system", x: 10, y: 290,
        cols: [["disposition_key", "INTEGER", "PK"], ["source_code", "TEXT", "NK"], ["source_system", "TEXT", ""], ["disposition_std", "TEXT", ""]],
        notes: ["Each EHR uses its own codes. Filter on disposition_std, never source_code."] },
      { name: "dim_date", kind: "dim", grain: "One row per calendar day", x: 10, y: 16,
        cols: [["date_key", "INTEGER", "PK"], ["full_date", "TEXT", "NK"], ["year", "INTEGER", ""], ["quarter", "INTEGER", ""], ["month", "INTEGER", ""], ["month_name", "TEXT", ""], ["day_of_week", "TEXT", ""], ["is_weekend", "INTEGER", ""], ["fiscal_year", "INTEGER", ""], ["fiscal_quarter", "INTEGER", ""]],
        notes: ["Harbor Ridge's fiscal year starts July 1. Calendar Q3 is fiscal Q1."] }
    ],
    rels: [
      ["fact_encounter", "patient_key", "dim_patient"], ["fact_encounter", "department_key", "dim_department"],
      ["fact_encounter", "disposition_key", "dim_disposition"], ["fact_encounter", "arrival_date_key", "dim_date"],
      ["fact_encounter_financials", "encounter_key", "fact_encounter"], ["fact_encounter_financials", "posted_date_key", "dim_date"],
      ["dim_department", "facility_key", "dim_facility"], ["dim_patient", "facility_key", "dim_facility"],
      ["fact_encounter", "provider_key", "dim_provider"], ["dim_provider", "department_key", "dim_department"],
      ["fact_charge_line", "encounter_key", "fact_encounter"]
    ]
  };

  /* ---------- build the warehouse ---------- */
  function buildDb(SQL) {
    var r = rng(COMPANY.seed), db = new SQL.Database();
    db.run(MODEL.tables.map(function (t) {
      return "CREATE TABLE " + t.name + " (" + t.cols.map(function (c) { return c[0] + " " + c[1] + (c[2] === "PK" ? " PRIMARY KEY" : ""); }).join(", ") + ");";
    }).join("\n"));
    function ins(table, vals) { db.run("INSERT INTO " + table + " VALUES (" + vals.map(function () { return "?"; }).join(",") + ")", vals); }
    function dkey(s) { return +s.slice(0, 10).replace(/-/g, ""); }

    db.run("BEGIN");
    var DOW = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"], MON = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    for (var t = Date.parse("2026-06-01T00:00:00Z"); t <= Date.parse("2027-06-30T00:00:00Z"); t += 1440 * MIN) {
      var dt = new Date(t), m = dt.getUTCMonth() + 1, yr = dt.getUTCFullYear();
      ins("dim_date", [dkey(day(t)), day(t), yr, Math.ceil(m / 3), m, MON[m - 1], DOW[dt.getUTCDay()], dt.getUTCDay() % 6 === 0 ? 1 : 0, m >= 7 ? yr + 1 : yr, Math.ceil(((m + 5) % 12 + 1) / 3)]);
    }
    var sys = { 1: "Epic-HRMC", 2: "Meditech-BAYV", 3: "Cerner-NPT" }, dispKey = {}, dk = 1;
    FACILITIES.forEach(function (f) {
      ins("dim_facility", [f.id, f.code, f.name, f.city, f.beds]);
      ins("dim_department", [f.edDept, f.id, f.edName, "EMERGENCY", "CC-" + f.id + "4100"]);
      ins("dim_department", [f.cardDept, f.id, f.id === 2 ? "Cardiology / Cath Lab" : "Cardiology", "CARDIOVASCULAR", "CC-" + f.id + "5200"]);
      dispKey[f.id] = {};
      Object.keys(f.codes).forEach(function (std) { dispKey[f.id][std] = dk; ins("dim_disposition", [dk++, f.codes[std], sys[f.id], std]); });
    });

    var r2 = rng(COMPANY.seed + 7), prov = {}, pk = 1, npi = 9234500000;   // real NPIs start with 1 or 2, so 9 can never collide with a registered provider
    var FIRST = ["Alicia", "Ben", "Chidi", "Dana", "Elena", "Farid", "Grace", "Hector", "Ines", "Jamal", "Keiko", "Luis", "Maya", "Nate", "Olu", "Pilar", "Quinn", "Rosa", "Sam", "Tara", "Umar", "Vera", "Wes", "Yara"];
    var LAST = ["Abara", "Brandt", "Castillo", "Dunn", "Ekwueme", "Ferris", "Gupta", "Hale", "Ito", "Jensen", "Kowalski", "Lindqvist", "Moreno", "Nakamura", "Osei", "Park", "Quint", "Rahman", "Santos", "Tran", "Usman", "Vance", "Walsh", "Young"];
    var nameI = 0;
    FACILITIES.forEach(function (f) {
      prov[f.id] = [];
      for (var i = 0; i < 8; i++) {
        var nm = "Dr. " + FIRST[nameI] + " " + LAST[(nameI * 7) % LAST.length]; nameI++;
        var card = i >= 6, n = String(npi++);
        if (i === 2 || i === 5) {
          // moved from the ED to cardiology mid-quarter: two rows (SCD type 2)
          var sw = f.id === 1 ? "2026-08-15" : f.id === 2 ? "2026-08-01" : "2026-09-01";
          prov[f.id].push({ key: pk, dept: f.edDept, from: "2024-01-01", to: sw });
          ins("dim_provider", [pk++, n, nm, "Emergency Medicine", f.edDept, "2024-01-01", sw, 0]);
          prov[f.id].push({ key: pk, dept: f.cardDept, from: sw, to: "9999-12-31" });
          ins("dim_provider", [pk++, n, nm, "Cardiology", f.cardDept, sw, "9999-12-31", 1]);
        } else {
          prov[f.id].push({ key: pk, dept: card ? f.cardDept : f.edDept, from: "2024-01-01", to: "9999-12-31" });
          ins("dim_provider", [pk++, n, nm, card ? "Cardiology" : "Emergency Medicine", card ? f.cardDept : f.edDept, "2024-01-01", "9999-12-31", 1]);
        }
      }
    });
    function providerFor(fid, dept, dateStr) {
      var ok = prov[fid].filter(function (p) { return p.dept === dept && p.from <= dateStr && dateStr < p.to; });
      return ok[Math.floor(r2() * ok.length)].key;
    }
    [["ed_los_ops", "ED length of stay (Operations)", "ED Operations", "Minutes from arrival to departure for every ED visit, any disposition.", "Used for staffing and throughput dashboards."],
     ["ed_los_op18b", "ED length of stay (Quality, CMS OP-18b)", "Quality & Patient Safety", "Median minutes from arrival to departure for discharged ED patients, excluding behavioral health and transfers.", "Matches the CMS public reporting measure."],
     ["lwbs_rate", "Left without being seen rate", "Quality & Patient Safety", "LWBS visits divided by all ED visits, as a percent.", "LWBS = left before any provider saw the patient."],
     ["gross_charges", "Gross charges", "Revenue Cycle", "Sum of charge_amount across an encounter's charge lines.", "Charges are list price, not what is collected."],
     ["contribution_margin", "ED contribution margin", "Finance", "Net revenue minus direct cost, using each encounter's latest version posted by the quarter close date.", "Close date for Q3 2026 is 2026-10-31."]
    ].forEach(function (m) { ins("metric_catalog", m); });
    var CPT = { 1: ["99285", "ED visit, level 5"], 2: ["99285", "ED visit, level 5"], 3: ["99284", "ED visit, level 4"], 4: ["99283", "ED visit, level 3"], 5: ["99282", "ED visit, level 2"] };
    var ANC = [["80053", "Comprehensive metabolic panel"], ["85025", "Complete blood count"], ["71045", "Chest X-ray, single view"], ["93010", "ECG interpretation"], ["96374", "IV push, single drug"], ["70450", "CT head without contrast"]];
    var lineIns = null, lk = 1;

    var pid = 1000, pools = {}, tests = {};
    FACILITIES.forEach(function (f) {
      pools[f.id] = []; tests[f.id] = [];
      for (var i = 0; i < f.perDay * 75; i++) {
        var ent = r() < 0.08 ? null : "E" + (100000 + Math.floor(r() * 900000));
        ins("dim_patient", [pid, f.code + "-" + (200000 + pid), f.id, ent, 1935 + Math.floor(r() * 85), r() < 0.52 ? "F" : "M", 0]);
        pools[f.id].push(pid++);
      }
      for (var j = 0; j < 12; j++) {
        ins("dim_patient", [pid, "ZZTEST" + f.code + j, f.id, null, 1980, j % 2 ? "F" : "M", 1]);
        tests[f.id].push(pid++);
      }
    });

    var encIns = db.prepare("INSERT INTO fact_encounter VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    lineIns = db.prepare("INSERT INTO fact_charge_line VALUES (?,?,?,?,?,?)");
    var finIns = db.prepare("INSERT INTO fact_encounter_financials (encounter_key, version, posted_date_key, gross_charges, net_revenue, direct_cost, indirect_cost) VALUES (?,?,?,?,?,?,?)");
    var ekey = 0, eid = 5000000, startMs = Date.parse(COMPANY.start + "T00:00:00Z"), endMs = Date.parse(COMPANY.end + "T00:00:00Z");
    var esiW = [[1, 0.01], [2, 0.12], [3, 0.45], [4, 0.32], [5, 0.10]], esiF = { 1: 3.2, 2: 1.8, 3: 1.1, 4: 0.7, 5: 0.5 };
    var hourW = [1, 1, 1, 1, 1, 1, 2, 3, 4, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 5, 5, 4, 3, 2];
    var hourSum = hourW.reduce(function (a, b) { return a + b; }, 0);

    for (var d = startMs; d < endMs; d += 1440 * MIN) {
      FACILITIES.forEach(function (f) {
        var n = f.perDay + Math.floor((r() - 0.5) * 12);
        for (var k = 0; k < n; k++) {
          var x = r() * hourSum, h = 0; while (x > hourW[h]) { x -= hourW[h]; h++; }
          var arr = d + h * 60 * MIN + Math.floor(r() * 60) * MIN;
          var y = r(), esi = 3; for (var q = 0, c = 0; q < esiW.length; q++) { c += esiW[q][1]; if (y < c) { esi = esiW[q][0]; break; } }
          var u = r(), std;
          if (u < f.lwbs) std = "LWBS";
          else if (u < f.lwbs + f.admit) std = "ADMITTED";
          else if (u < f.lwbs + f.admit + 0.02) std = "TRANSFERRED";
          else if (u < f.lwbs + f.admit + 0.035) std = "LEFT_AFTER_SEEN";
          else if (u < f.lwbs + f.admit + 0.037) std = "EXPIRED";
          else std = "DISCHARGED";
          var bh = (std === "DISCHARGED" || std === "ADMITTED") && r() < 0.06 ? 1 : 0;
          var seen = null, decide = null, dep;
          var d2p = Math.max(2, Math.round(logn(r, f.d2p, 0.6)));
          if (std === "LWBS") { dep = arr + Math.max(20, Math.round(logn(r, 95, 0.5))) * MIN; }
          else {
            seen = arr + d2p * MIN;
            if (std === "ADMITTED" || std === "TRANSFERRED") {
              decide = seen + Math.round(logn(r, 170, 0.4)) * MIN;
              dep = decide + Math.round(logn(r, std === "ADMITTED" ? f.board : 120, 0.6)) * MIN;
            } else if (std === "LEFT_AFTER_SEEN") dep = seen + Math.round(logn(r, 70, 0.6)) * MIN;
            else dep = arr + Math.max(d2p + 15, Math.round(logn(r, f.los * (bh ? 1.9 : 1), 0.45))) * MIN;
          }
          var isTest = r() < COMPANY.testShare;
          var patient = isTest ? pick(r, tests[f.id]) : pick(r, pools[f.id]);
          var isVoid = r() < COMPANY.voidShare;
          var status = isVoid ? (r() < 0.6 ? "VOID" : "Void") : (r() < 0.85 ? "FINAL" : "Final");
          var depTs = (std === "DISCHARGED" && r() < COMPANY.missingDepart) ? null : ts(dep);
          var dept = r() < 0.04 ? f.cardDept : f.edDept;
          eid += 1 + Math.floor(r() * 3); ekey++;
          var pkey = std === "LWBS" ? null : providerFor(f.id, dept, day(arr));
          encIns.run([ekey, "ENC" + eid, patient, dept, pkey, dispKey[f.id][std], dkey(ts(arr)), ts(arr), seen ? ts(seen) : null, decide ? ts(decide) : null, depTs, esi, bh, status]);

          if (std !== "LWBS" && (!isVoid || r() < 0.4)) {
            var mult = std === "ADMITTED" ? 1.6 : std === "TRANSFERRED" ? 1.2 : std === "LEFT_AFTER_SEEN" ? 0.5 : std === "EXPIRED" ? 2.5 : 1;
            var net = f.netDc * esiF[esi] * mult * logn(r, 1, 0.25);
            var direct = net * f.costRatio * logn(r, 1, 0.12);
            var gross = net * (2.8 + r() * 0.8);
            var post = dep + (3 + Math.floor(r() * 18)) * 1440 * MIN;
            finIns.run([ekey, 1, dkey(day(post)), round2(gross), round2(net), round2(direct), round2(direct * 0.35)]);
            // charge lines that add up exactly to gross charges
            var lines = [[CPT[esi][0], CPT[esi][1], 1, 1.6]], nAnc = Math.floor(r2() * 4);
            for (var a = 0; a < nAnc; a++) { var an = ANC[Math.floor(r2() * ANC.length)]; lines.push([an[0], an[1], 1 + (r2() < 0.15 ? 1 : 0), 0.4 + r2()]); }
            var wsum = lines.reduce(function (s0, l) { return s0 + l[3]; }, 0), G = round2(gross), acc = 0;
            lines.forEach(function (l, li) {
              var amt = li === lines.length - 1 ? round2(G - acc) : round2(G * l[3] / wsum); acc = round2(acc + amt);
              lineIns.run([lk++, ekey, l[0], l[1], l[2], amt]);
            });
            if (r() < 0.22) {
              var net2 = net * (0.8 + r() * 0.35);
              finIns.run([ekey, 2, dkey(day(post + (20 + Math.floor(r() * 40)) * 1440 * MIN)), round2(gross), round2(net2), round2(direct), round2(direct * 0.35)]);
              if (r() < 0.25) finIns.run([ekey, 3, dkey(day(post + (70 + Math.floor(r() * 40)) * 1440 * MIN)), round2(gross), round2(net2 * (0.9 + r() * 0.15)), round2(direct), round2(direct * 0.35)]);
            }
          }
        }
      });
    }
    encIns.free(); finIns.free(); lineIns.free();
    db.run("COMMIT");
    return db;
  }
  function round2(x) { return Math.round(x * 100) / 100; }

  /* ---------- the week's questions ---------- */
  var BASE = [
    "WITH ed_visits AS (",
    "  SELECT",
    "    enc.encounter_key,",
    "    fac.facility_code,",
    "    enc.arrival_ts,",
    "    enc.depart_ts,",
    "    enc.bh_flag,",
    "    disp.disposition_std",
    "  FROM fact_encounter AS enc",
    "  JOIN dim_department AS dept ON dept.department_key = enc.department_key",
    "  JOIN dim_facility AS fac ON fac.facility_key = dept.facility_key",
    "  JOIN dim_patient AS pt ON pt.patient_key = enc.patient_key",
    "  JOIN dim_disposition AS disp ON disp.disposition_key = enc.disposition_key",
    "  JOIN dim_date AS cal ON cal.date_key = enc.arrival_date_key",
    "  WHERE dept.service_line = 'EMERGENCY'",
    "    AND UPPER(enc.record_status) <> 'VOID'",
    "    AND pt.is_test = 0",
    "    AND cal.year = 2026",
    "    AND cal.quarter = 3",
    ")"
  ].join("\n");

  var LATEST = [
    "latest_fin AS (",
    "  SELECT",
    "    encounter_key,",
    "    net_revenue,",
    "    direct_cost,",
    "    ROW_NUMBER() OVER (PARTITION BY encounter_key ORDER BY version DESC) AS version_rank",
    "  FROM fact_encounter_financials",
    "  WHERE posted_date_key <= 20261031",
    ")"
  ].join("\n");

  var QUESTIONS = [
    { id: "mon", day: "Mon", title: "Volume check",
      from: "Dana Whitfield", role: "VP, Emergency Services",
      ask: "Welcome aboard! Before my ops review, can you pull Q3 ED visit volume for each of our three hospitals? The numbers I got from the old dashboard look a little high.",
      spec: ["Q3 2026 means calendar Q3: arrivals from July 1 through September 30, 2026.", "Count real ED visits only.", "Columns: facility_code, ed_visits."],
      hints: ["Not every encounter is in the ED. dim_department.service_line says which ones are, and department names aren't consistent.",
              "Some encounters were voided after the fact. Look at record_status, and watch the casing.",
              "The EHR team leaves test patients in production. Check dim_patient.",
              "dim_date has calendar and fiscal quarters. The fiscal year starts July 1, so fiscal_quarter = 3 is January to March."],
      ref: BASE + "\nSELECT\n  facility_code,\n  COUNT(*) AS ed_visits\nFROM ed_visits\nGROUP BY facility_code;",
      read: function (rows) {
        var t = rows.reduce(function (a, x) { return a + x[1]; }, 0);
        return "Harbor Ridge saw " + t.toLocaleString() + " real ED visits in Q3. " + rows.map(function (x) { return x[0] + " " + x[1].toLocaleString(); }).join(", ") + ". The old dashboard counted voids, test patients and cardiology direct admits.";
      } },
    { id: "tue", day: "Tue", title: "Time in the ED",
      from: "Dana Whitfield", role: "VP, Emergency Services",
      ask: "CMS publishes how long patients who get sent home spend in the ED (OP-18b). Can you calculate ours by hospital for Q3, the way CMS does? I want to know where we stand against the national number.",
      spec: ["Same Q3 visits as Monday.", "Use Quality's definition from metric_catalog (ed_los_op18b), not Operations' (ed_los_ops).", "Minutes from arrival_ts to depart_ts; skip visits with no departure time.", "Median per facility, rounded to 1 decimal.", "Columns: facility_code, median_minutes."],
      bench: { label: "National OP-18b median", value: "162 min", src: "CMS, 12 months ending Sept 2025 (Axios, Aug 2026)" },
      hints: ["Read both ED length-of-stay rows in metric_catalog. Operations counts every visit; Quality counts discharged patients only, without behavioral health (bh_flag = 1) or transfers.",
              "Each hospital's EHR codes dispositions differently. dim_disposition.disposition_std is the conformed value.",
              "SQLite has no MEDIAN(). Number the rows with ROW_NUMBER() and COUNT(*) OVER, then average the middle one or two.",
              "(strftime('%s', depart_ts) - strftime('%s', arrival_ts)) / 60.0 gives exact minutes."],
      ref: BASE + ",\ndischarged AS (\n  SELECT\n    facility_code,\n    (strftime('%s', depart_ts) - strftime('%s', arrival_ts)) / 60.0 AS minutes\n  FROM ed_visits\n  WHERE disposition_std = 'DISCHARGED'\n    AND bh_flag = 0\n    AND depart_ts IS NOT NULL\n),\nranked AS (\n  SELECT\n    facility_code,\n    minutes,\n    ROW_NUMBER() OVER (PARTITION BY facility_code ORDER BY minutes) AS row_num,\n    COUNT(*) OVER (PARTITION BY facility_code) AS visit_count\n  FROM discharged\n)\nSELECT\n  facility_code,\n  ROUND(AVG(minutes), 1) AS median_minutes\nFROM ranked\nWHERE row_num IN ((visit_count + 1) / 2, (visit_count + 2) / 2)\nGROUP BY facility_code;",
      read: function (rows) {
        return rows.map(function (x) { return x[0] + " " + x[1] + " min (" + (x[1] >= 162 ? "+" : "") + Math.round(x[1] - 162) + " vs national)"; }).join(", ") + ". HRMC is where the time goes.";
      } },
    { id: "wed", day: "Wed", title: "Walkouts",
      from: "Dr. Priya Raman", role: "ED Medical Director, HRMC",
      ask: "Dana showed me your numbers. My nurses say people are leaving the waiting room before a provider sees them. What's our left-without-being-seen rate at each site in Q3?",
      spec: ["Same Q3 visits as Monday.", "LWBS = disposition_std 'LWBS' (left before a provider saw them). Left after being seen (AMA, eloped) doesn't count.", "Rate = LWBS visits / all ED visits × 100, rounded to 1 decimal.", "Columns: facility_code, lwbs_visits, total_visits, lwbs_pct."],
      bench: { label: "National LWBS rate", value: "2%", src: "CMS OP-22, 2024 data (Becker's)" },
      hints: ["Filtering source_code = 'LWBS' only catches one hospital's code.",
              "SUM(condition) counts the rows where a condition is true in SQLite. Multiply by 100.0, not 100, to avoid integer division."],
      ref: BASE + "\nSELECT\n  facility_code,\n  SUM(disposition_std = 'LWBS') AS lwbs_visits,\n  COUNT(*) AS total_visits,\n  ROUND(100.0 * SUM(disposition_std = 'LWBS') / COUNT(*), 1) AS lwbs_pct\nFROM ed_visits\nGROUP BY facility_code;",
      read: function (rows) {
        return rows.map(function (x) { return x[0] + " " + x[3] + "%"; }).join(", ") + " against a 2% national rate. " + rows.filter(function (x) { return x[3] > 3; }).map(function (x) { return x[0]; }).join(", ") + " is more than double the national rate.";
      } },
    { id: "thu", day: "Thu", title: "ED margin",
      from: "Marcus Ellery", role: "Director, Finance & Decision Support",
      ask: "Finance is building the Q3 deck for the CFO. I need ED net revenue, direct cost and contribution margin by hospital. Use the latest posted numbers, because billing adjusts encounters after the first post.",
      spec: ["Same Q3 visits as Monday.", "fact_encounter_financials keeps every billing version; use only each encounter's highest version.", "contribution_margin = net_revenue − direct_cost. Round all three to whole dollars.", "Columns: facility_code, net_revenue, direct_cost, contribution_margin."],
      bench: { label: "U.S. hospital operating margin", value: "~1–4%", src: "Kaufman Hall National Hospital Flash Report, 2026 medians" },
      hints: ["Check the grain: fact_encounter_financials has one row per encounter per version. Summing it all double counts revenue and cost.",
              "Filter to posted_date_key <= 20261031 before ranking versions, then ROW_NUMBER() OVER (PARTITION BY encounter_key ORDER BY version DESC) = 1.",
              "fact_charge_line is finer still: several lines per encounter. Sum charges per encounter in their own CTE before joining, or every financial row repeats once per line.",
              "Voided encounters sometimes still have financial rows. Start from Monday's visit list, not from the financial fact."],
      ref: BASE + ",\n" + LATEST + ",\ncharges AS (\n  SELECT\n    encounter_key,\n    SUM(charge_amount) AS gross_charges\n  FROM fact_charge_line\n  GROUP BY encounter_key\n)\nSELECT\n  visit.facility_code,\n  ROUND(SUM(ch.gross_charges)) AS gross_charges,\n  ROUND(SUM(lf.net_revenue)) AS net_revenue,\n  ROUND(SUM(lf.direct_cost)) AS direct_cost,\n  ROUND(SUM(lf.net_revenue - lf.direct_cost)) AS contribution_margin\nFROM ed_visits AS visit\nJOIN latest_fin AS lf ON lf.encounter_key = visit.encounter_key\nJOIN charges AS ch ON ch.encounter_key = visit.encounter_key\nWHERE lf.version_rank = 1\nGROUP BY visit.facility_code;",
      read: function (rows) {
        return rows.map(function (x) { return x[0] + " " + money(x[4]) + " (" + (100 * x[4] / x[2]).toFixed(1) + "% of net revenue; collected " + Math.round(100 * x[2] / x[1]) + "\u00a2 per charged dollar)"; }).join(", ") + ". HRMC's ED barely covers its direct costs.";
      } },
    { id: "fri", day: "Fri", title: "The CFO ask",
      from: "Elaine Cho", role: "Chief Financial Officer",
      ask: "I've read Dana's, Priya's and Marcus's notes. Put a dollar figure on the walkouts: what did LWBS cost each hospital in Q3, in revenue we would have collected had those patients stayed and been treated and released?",
      spec: ["Same Q3 visits as Monday; LWBS defined as on Wednesday.", "Average net revenue per DISCHARGED ED visit at that facility (all discharged visits, bh_flag included), using Thursday's as-of-close versions.", "revenue_at_risk = lwbs_visits × that average (use the unrounded average).", "Round avg_net_revenue to 2 decimals and revenue_at_risk to whole dollars.", "Columns: facility_code, lwbs_visits, avg_net_revenue, revenue_at_risk."],
      bench: { label: "National LWBS rate", value: "2%", src: "CMS OP-22, 2024 data (Becker's)" },
      hints: ["This is Wednesday's LWBS count joined to Thursday's latest-version revenue. The Reuse buttons above the editor paste your earlier queries as CTEs.",
              "Compute the two pieces per facility in separate CTEs, then join them on facility_code."],
      ref: BASE + ",\n" + LATEST + ",\nwalkouts AS (\n  SELECT\n    facility_code,\n    SUM(disposition_std = 'LWBS') AS lwbs_visits\n  FROM ed_visits\n  GROUP BY facility_code\n),\ndischarge_revenue AS (\n  SELECT\n    visit.facility_code,\n    AVG(lf.net_revenue) AS avg_net_revenue\n  FROM ed_visits AS visit\n  JOIN latest_fin AS lf ON lf.encounter_key = visit.encounter_key\n  WHERE lf.version_rank = 1\n    AND visit.disposition_std = 'DISCHARGED'\n  GROUP BY visit.facility_code\n)\nSELECT\n  walk.facility_code,\n  walk.lwbs_visits,\n  ROUND(dr.avg_net_revenue, 2) AS avg_net_revenue,\n  ROUND(walk.lwbs_visits * dr.avg_net_revenue) AS revenue_at_risk\nFROM walkouts AS walk\nJOIN discharge_revenue AS dr ON dr.facility_code = walk.facility_code;",
      read: function (rows) {
        var t = rows.reduce(function (a, x) { return a + x[3]; }, 0);
        return "Walkouts cost about " + money(t) + " in Q3 net revenue. " + rows.map(function (x) { return x[0] + " " + money(x[3]); }).join(", ") + ". Bringing HRMC down to the 2% national rate is worth roughly " + money(hrmcFix(rows)) + " a quarter.";
      } }
  ];
  var lastWed = null;
  function hrmcFix(rows) {
    var h = rows.filter(function (x) { return x[0] === "HRMC"; })[0];
    if (!h || !lastWed) return 0;
    var w = lastWed.filter(function (x) { return x[0] === "HRMC"; })[0];
    if (!w) return 0;
    var excess = h[1] - 0.02 * w[2];
    return Math.max(0, excess * h[2]);
  }
  function money(x) { return (x < 0 ? "-$" : "$") + Math.round(Math.abs(x)).toLocaleString(); }

  /* ---------- grading ---------- */
  function run(db, sql) {
    var res = db.exec(sql);
    if (!res.length) return { columns: [], values: [] };
    return res[res.length - 1];
  }
  function norm(v) { return typeof v === "string" ? v.trim().toUpperCase() : v; }
  function same(a, b) {
    if (typeof b === "number") {
      if (typeof a !== "number") { a = Number(a); if (isNaN(a)) return false; }
      return Math.abs(a - b) <= Math.max(0.051, Math.abs(b) * 0.0005);
    }
    return norm(a) === norm(b);
  }
  function rowKey(row) { return String(norm(row[0])); }
  function checkCorrect(got, exp) {
    if (!got.values.length)
      return { ok: false, why: "Your query returned no rows. Check your date and quarter filters." };
    if (got.columns.length !== exp.columns.length)
      return { ok: false, why: "Expected " + exp.columns.length + " columns (" + exp.columns.join(", ") + "), got " + got.columns.length + "." };
    if (got.values.length !== exp.values.length)
      return { ok: false, why: "Expected " + exp.values.length + " rows, got " + got.values.length + "." };
    var byKey = {};
    exp.values.forEach(function (r) { byKey[rowKey(r)] = r; });
    for (var i = 0; i < got.values.length; i++) {
      var g = got.values[i], e = byKey[rowKey(g)];
      if (!e) return { ok: false, why: "Unexpected row starting with “" + g[0] + "”." };
      for (var j = 1; j < g.length; j++)
        if (!same(g[j], e[j])) return { ok: false, why: "Row " + g[0] + ": " + exp.columns[j] + " doesn't match. Check your filters." };
    }
    return { ok: true };
  }

  /* ---------- readability: deterministic rules, no AI ---------- */
  var KW = ["select", "from", "where", "join", "left", "inner", "group", "order", "by", "on", "as", "and", "or", "with", "case", "when", "then", "else", "end", "having", "limit", "distinct", "not", "in", "is", "null", "over", "partition", "union", "all"];
  function strip(sql) {
    return sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/'(?:[^']|'')*'/g, "'s'");
  }
  function tokens(sql) { return strip(sql).match(/[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|'s'|<>|<=|>=|!=|\|\||[^\s]/g) || []; }

  function readability(sql, columns, refSql) {
    var s = strip(sql), toks = tokens(sql), items = [];
    function ded(rule, pts, note) { if (pts > 0) items.push({ rule: rule, pts: -pts, note: note }); }

    if (/\bselect\s+(?:distinct\s+)?\*/i.test(s)) ded("SELECT *", 10, "Name the columns you return.");

    var implicit = /\bfrom\s+[a-z_][\w.]*(?:\s+(?:as\s+)?(?!where\b|join\b|left\b|inner\b|group\b|order\b|on\b)[a-z_]\w*)?\s*,/i.test(s);
    if (implicit) ded("Implicit join", 10, "Use JOIN … ON instead of commas in FROM.");

    // subqueries: "(SELECT" not directly preceded by AS (a CTE body)
    var depth = 0, stack = [], maxNest = 0, inline = 0, nest = 0;
    for (var i = 0; i < toks.length; i++) {
      var t = toks[i];
      if (t === "(") {
        var isSub = toks[i + 1] && /^select$/i.test(toks[i + 1]);
        var isCte = isSub && toks[i - 1] && /^as$/i.test(toks[i - 1]);
        var counted = isSub && !isCte;
        if (counted) { inline++; nest++; maxNest = Math.max(maxNest, nest); }
        stack.push(counted);
      } else if (t === ")") { if (stack.pop()) nest--; }
    }
    if (inline) ded("Inline subqueries", Math.min(12, inline * 4 + Math.max(0, maxNest - 1) * 6), inline + " inline subquer" + (inline > 1 ? "ies" : "y") + (maxNest > 1 ? ", nested " + maxNest + " deep" : "") + ". A named CTE reads top to bottom.");

    var aliases = {}, m, re = /\b(?:from|join)\s+[a-z_][\w.]*\s+(?:as\s+)?([a-z_]\w*)/gi;
    while ((m = re.exec(s))) if (m[1].length === 1) aliases[m[1].toLowerCase()] = 1;
    var re3 = /,\s*(?:fact_encounter|fact_encounter_financials|dim_patient|dim_department|dim_facility|dim_disposition|dim_date)\s+(?:as\s+)?([a-z_]\w*)/gi;
    while ((m = re3.exec(s))) if (m[1].length === 1) aliases[m[1].toLowerCase()] = 1;
    var re2 = /\bas\s+([a-z_]\w*)/gi;
    while ((m = re2.exec(s))) if (m[1].length === 1) aliases[m[1].toLowerCase()] = 1;
    var nA = Object.keys(aliases).length;
    if (nA) ded("One-letter aliases", Math.min(12, nA * 3), Object.keys(aliases).join(", ") + ". Short words like enc, fin and dept read better.");

    var up = 0, low = 0;
    toks.forEach(function (t) { if (KW.indexOf(t.toLowerCase()) >= 0) { if (t === t.toUpperCase()) up++; else if (t === t.toLowerCase()) low++; else { up++; low++; } } });
    if (up && low) ded("Mixed keyword case", 5, "Pick UPPER or lower keywords and stick to it.");

    if (s.replace(/\s+/g, " ").length > 100) {
      var miss = 0, cre = /\b(from|where|group\s+by|order\s+by|having|(?:left\s+|inner\s+)?join)\b/gi;
      while ((m = cre.exec(s))) {
        var before = s.slice(0, m.index), line = before.slice(before.lastIndexOf("\n") + 1);
        var open = (line.match(/\(/g) || []).length - (line.match(/\)/g) || []).length;
        if (line.trim() !== "" && !/\($/.test(line.trim()) && open <= 0) miss++;
      }
      if (miss) ded("Clauses not on their own line", Math.min(10, miss * 2), miss + " clause" + (miss > 1 ? "s" : "") + " buried mid-line. Start FROM, JOIN, WHERE and GROUP BY on new lines.");
    }

    var longL = sql.split("\n").filter(function (l) { return l.length > 100; }).length;
    if (longL) ded("Long lines", Math.min(6, longL * 2), longL + " line" + (longL > 1 ? "s" : "") + " over 100 characters.");

    if (/\b(?:group|order)\s+by\s+\d/i.test(s)) ded("Positional GROUP/ORDER BY", 4, "GROUP BY 1 breaks when someone reorders the SELECT.");

    var unnamed = (columns || []).filter(function (c) { return /[()+\-*\/ ]/.test(c); });
    if (unnamed.length) ded("Unnamed columns", Math.min(9, unnamed.length * 3), "Give computed columns an AS name.");

    if (refSql) {
      var ratio = toks.length / tokens(refSql).length;
      if (ratio > 2) ded("Bloat", 10, "About " + ratio.toFixed(1) + "× the tokens of a clean solution.");
      else if (ratio > 1.5) ded("Bloat", 5, "About " + ratio.toFixed(1) + "× the tokens of a clean solution.");
    }

    var score = Math.max(0, 100 + items.reduce(function (a, x) { return a + x.pts; }, 0));
    return { score: score, items: items, rank: score >= 95 ? "Staff-level" : score >= 85 ? "Senior" : score >= 70 ? "Solid" : "Needs a review" };
  }

  function expected(db, q) {
    var e = run(db, q.ref);
    if (q.id === "wed") lastWed = e.values;
    return e;
  }

  return { CLOSE_DATE_KEY: CLOSE_DATE_KEY, MODEL: MODEL, COMPANY: COMPANY, FACILITIES: FACILITIES, QUESTIONS: QUESTIONS, buildDb: buildDb, run: run, expected: expected,
           checkCorrect: checkCorrect, readability: readability, tokens: tokens, money: money };
})();
if (typeof module !== "undefined") module.exports = SIM;
