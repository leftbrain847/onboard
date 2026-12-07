const SIM = require("./core.js");
const ref = Object.fromEntries(SIM.QUESTIONS.map(q => [q.id, q.ref]));
const BASE_ERR = `WITH ed_visits AS (
  SELECT
    enc.encounter_key,
    fac.facility_code,
    enc.arrival_ts,
    enc.depart_ts,
    enc.bh_flag,
    disp.disposition_std,
    disp.source_code
  FROM fact_encounter AS enc
  JOIN dim_department AS dept ON dept.department_key = enc.department_key
  JOIN dim_facility AS fac ON fac.facility_key = dept.facility_key
  JOIN dim_patient AS pt ON pt.patient_key = enc.patient_key
  JOIN dim_disposition AS disp ON disp.disposition_key = enc.disposition_key
  JOIN dim_date AS cal ON cal.date_key = enc.arrival_date_key
  WHERE dept.service_line = 'EMERGENCY'
    AND UPPER(enc.record_status) <> 'VOID'
    AND pt.is_test = 0
    AND cal.year = 2026
    AND cal.quarter = 3
)`;
const base_mid = `with v as (
  select e.encounter_key, f.facility_code, e.arrival_ts, e.depart_ts, e.bh_flag, d.disposition_std
  from fact_encounter e
  join dim_department dp on dp.department_key = e.department_key
  join dim_facility f on f.facility_key = dp.facility_key
  join dim_patient p on p.patient_key = e.patient_key
  join dim_disposition d on d.disposition_key = e.disposition_key
  where dp.service_line = 'EMERGENCY' and upper(e.record_status) <> 'VOID' and p.is_test = 0
    and e.arrival_date_key between 20260701 and 20260930
)`;
const UAT = {
 mon: {
  wrong: { why: "Uses fiscal_quarter = 3 (January to March 2027) and skips the void and test-patient filters.", sql:
`SELECT
  fac.facility_code,
  COUNT(*) AS ed_visits
FROM fact_encounter AS enc
JOIN dim_department AS dept ON dept.department_key = enc.department_key
JOIN dim_facility AS fac ON fac.facility_key = dept.facility_key
JOIN dim_date AS cal ON cal.date_key = enc.arrival_date_key
WHERE dept.service_line = 'EMERGENCY'
  AND cal.fiscal_quarter = 3
GROUP BY fac.facility_code;` },
  mid: { sql:
`select f.facility_code, count(*) AS ed_visits
from fact_encounter e, dim_department d, dim_facility f, dim_patient p
where e.department_key = d.department_key and d.facility_key = f.facility_key and p.patient_key = e.patient_key
  and d.service_line = 'EMERGENCY' and upper(e.record_status) <> 'VOID' and p.is_test = 0
  and e.arrival_date_key between 20260701 and 20260930
group by 1;` } },
 tue: {
  wrong: { why: "Uses Operations' length-of-stay definition (every visit) instead of Quality's OP-18b definition.", sql: BASE_ERR + `,
stays AS (
  SELECT
    facility_code,
    (strftime('%s', depart_ts) - strftime('%s', arrival_ts)) / 60.0 AS minutes
  FROM ed_visits
  WHERE depart_ts IS NOT NULL
),
ranked AS (
  SELECT
    facility_code,
    minutes,
    ROW_NUMBER() OVER (PARTITION BY facility_code ORDER BY minutes) AS row_num,
    COUNT(*) OVER (PARTITION BY facility_code) AS visit_count
  FROM stays
)
SELECT
  facility_code,
  ROUND(AVG(minutes), 1) AS median_minutes
FROM ranked
WHERE row_num IN ((visit_count + 1) / 2, (visit_count + 2) / 2)
GROUP BY facility_code;` },
  mid: { sql: base_mid + `
select facility_code, round(avg(m), 1) as median_minutes
from (select facility_code, m, row_number() over (partition by facility_code order by m) rn, count(*) over (partition by facility_code) n
      from (select facility_code, (julianday(depart_ts) - julianday(arrival_ts)) * 1440 m from v
            where disposition_std = 'DISCHARGED' and bh_flag = 0 and depart_ts is not null))
where rn in ((n + 1) / 2, (n + 2) / 2)
group by facility_code;` } },
 wed: {
  wrong: { why: "Filters on source_code 'LWBS', which only HRMC's EHR uses.", sql: BASE_ERR + `
SELECT
  facility_code,
  SUM(source_code = 'LWBS') AS lwbs_visits,
  COUNT(*) AS total_visits,
  ROUND(100.0 * SUM(source_code = 'LWBS') / COUNT(*), 1) AS lwbs_pct
FROM ed_visits
GROUP BY facility_code;` },
  mid: { sql: base_mid + `
select facility_code, sum(case when disposition_std = 'LWBS' then 1 else 0 end) as lwbs_visits, count(*) as total_visits, round(100.0 * sum(case when disposition_std = 'LWBS' then 1 else 0 end) / count(*), 1) as lwbs_pct
from v group by 1;` } },
 thu: {
  wrong: { why: "Grain trap: joins charge lines straight to the financial rows, so net revenue and cost repeat once per charge line.", sql: BASE_ERR + `,
latest_fin AS (
  SELECT
    encounter_key,
    net_revenue,
    direct_cost,
    ROW_NUMBER() OVER (PARTITION BY encounter_key ORDER BY version DESC) AS version_rank
  FROM fact_encounter_financials
  WHERE posted_date_key <= 20261031
)
SELECT
  visit.facility_code,
  ROUND(SUM(line.charge_amount)) AS gross_charges,
  ROUND(SUM(lf.net_revenue)) AS net_revenue,
  ROUND(SUM(lf.direct_cost)) AS direct_cost,
  ROUND(SUM(lf.net_revenue - lf.direct_cost)) AS contribution_margin
FROM ed_visits AS visit
JOIN latest_fin AS lf ON lf.encounter_key = visit.encounter_key
JOIN fact_charge_line AS line ON line.encounter_key = visit.encounter_key
WHERE lf.version_rank = 1
GROUP BY visit.facility_code;` },
  mid: { sql: base_mid + `
select v.facility_code, round(sum((select sum(c.charge_amount) from fact_charge_line c where c.encounter_key = v.encounter_key))) as gross_charges, round(sum(x.net_revenue)) as net_revenue, round(sum(x.direct_cost)) as direct_cost, round(sum(x.net_revenue - x.direct_cost)) as contribution_margin
from v join fact_encounter_financials x on x.encounter_key = v.encounter_key
where x.version = (select max(version) from fact_encounter_financials y where y.encounter_key = x.encounter_key and y.posted_date_key <= 20261031)
group by v.facility_code;` } },
 fri: {
  wrong: { why: "Averages revenue over every ED visit (admits included) instead of treat-and-release discharges.", sql:
ref.fri.replace("  WHERE lf.version_rank = 1\n    AND visit.disposition_std = 'DISCHARGED'\n", "  WHERE lf.version_rank = 1\n") },
  mid: { sql: base_mid + `,
f as (select encounter_key, net_revenue, row_number() over (partition by encounter_key order by version desc) r from fact_encounter_financials where posted_date_key <= 20261031)
select a.facility_code, a.lwbs_visits, round(b.avg_rev, 2) as avg_net_revenue, round(a.lwbs_visits * b.avg_rev) as revenue_at_risk
from (select facility_code, sum(disposition_std = 'LWBS') as lwbs_visits from v group by facility_code) a
join (select v.facility_code, avg(f.net_revenue) as avg_rev from v join f on f.encounter_key = v.encounter_key where f.r = 1 and v.disposition_std = 'DISCHARGED' group by v.facility_code) b
on a.facility_code = b.facility_code;` } }
};
for (const id in UAT) {
  UAT[id].perfect = { sql: ref[id] };
  // weak but passable: the mid query crammed onto one line, SELECT * in the base, mixed keyword case
  UAT[id].weak = { sql: UAT[id].mid.sql.replace(/\s+/g, " ").replace(/^with /, "WITH ").replace(/ from /, " FROM ").replace(/ where /, " WHERE ")
    .replace("select e.encounter_key, f.facility_code, e.arrival_ts, e.depart_ts, e.bh_flag, d.disposition_std", "select *") };
}
module.exports = UAT;
