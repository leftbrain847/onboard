/* Answer-key inputs for the Microsoft track (wrong / weak / mid / perfect). Grades are computed at build time. */
const MS = require("./ms.js");
const alias = s => s.replace(/\benc\b/g, "e").replace(/\bdept\b/g, "d").replace(/\bfac\b/g, "f").replace(/\bpt\b/g, "p").replace(/\bdisp\b/g, "s")
  .replace(/\bvisit\b/g, "v").replace(/\bac\b/g, "a").replace(/\bch\b/g, "c");
const oneLine = s => s.replace(/\s+/g, " ").replace(/^CREATE VIEW/, "create view").replace(/ FROM /, " from ");
const q = id => MS.QUESTIONS.find(x => x.id === id);
const thuMid = MS.REF_MEASURES.replace("Margin % = DIVIDE([Contribution Margin], [Net Revenue])", "Margin % = [Contribution Margin] / [Net Revenue]");
const thuWeak = [
  "ED Visits = COUNTROWS(vw_ed_visit)",
  "LWBS Rate = CALCULATE(COUNTROWS(vw_ed_visit), vw_ed_visit[disposition_std] = \"LWBS\") / COUNTROWS(vw_ed_visit)",
  "Net Revenue = SUM(vw_ed_financials_at_close[net_revenue])",
  "Contribution Margin = SUMX(vw_ed_financials_at_close, vw_ed_financials_at_close[net_revenue] - vw_ed_financials_at_close[direct_cost])",
  "Margin % = SUMX(vw_ed_financials_at_close, vw_ed_financials_at_close[net_revenue] - vw_ed_financials_at_close[direct_cost]) / SUM(vw_ed_financials_at_close[net_revenue])"].join("\n");
const busy = { filter: "q3_2026", tiles: MS.PERFECT_REPORT.tiles.concat([{ visual: "card", measures: ["ED Visits"], group: "none" }, { visual: "bar", measures: ["Net Revenue"], group: "facility_code" }]) };
const KEY = {
  ms_mon: { wrong: q("ms_mon").wrong, perfect: q("ms_mon").perfect },
  ms_tue: { wrong: MS.REF.vw_ed_visit.replace("\n  AND pt.is_test = 0", ""), weak: oneLine(alias(MS.REF.vw_ed_visit)), mid: alias(MS.REF.vw_ed_visit), perfect: MS.REF.vw_ed_visit },
  ms_wed: { wrong: MS.REF.vw_ed_financials_at_close.replace("\nWHERE ac.version_rank = 1", ""), weak: oneLine(alias(MS.REF.vw_ed_financials_at_close)), mid: alias(MS.REF.vw_ed_financials_at_close), perfect: MS.REF.vw_ed_financials_at_close },
  ms_thu: { wrong: q("ms_thu").wrong, weak: thuWeak, mid: thuMid, perfect: MS.REF_MEASURES },
  ms_fri: { wrong: JSON.stringify(MS.WRONG_REPORT), mid: JSON.stringify(busy), perfect: JSON.stringify(MS.PERFECT_REPORT), alert: MS.ALERT_PERFECT }
};
module.exports = KEY;
