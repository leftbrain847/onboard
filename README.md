# OnBoard

Learn a company's warehouse the way the job teaches it. You join Harbor Ridge Health (fictional, synthetic data) and work a week of tickets against a messy star schema: a SQL analyst track, and a Microsoft stack track (Data Factory → Fabric Warehouse → Power BI semantic model → report). Correct answers are graded by result; clean ones by fixed readability rules. No AI in grading. Phone first, PC landscape supported.

## Run
```
npm install
npm run build          # writes dist/index.html, one self-contained page
open dist/index.html
```

## Test
```
npm test               # engine, traps, DAX vs SQL, T-SQL translation, full build with graded answer keys
```

## What's inside
- `src/core.js`: warehouse model (facts, dimensions, SCD2 provider, charge lines, metric catalog), seeded generator, SQL track tickets, grading and readability rules
- `src/dax.js`: a DAX subset compiled to SQLite (CALCULATE, filter override, ALL/REMOVEFILTERS, FILTER, iterators, DIVIDE, TOTALYTD/DATESYTD/SAMEPERIODLASTYEAR)
- `src/tsql.js`: T-SQL to SQLite translator (TOP, ISNULL, LEN, DATEDIFF, DATEADD, CONVERT/CAST, CREATE OR ALTER, dbo.)
- `src/ms.js`: Microsoft stack track: pipeline config, warehouse views, semantic model, report requirements
- `src/sql_key.js`, `src/ms_key.js`: answer-key tiers (wrong, weak, mid, perfect), graded at build time
- `src/template.html`: the page

## Deployed
- Day snapshot: `snapshots/2026-12-06 - OnBoard.html` (frozen; never edited)
- Living version: `live/OnBoard.html` (updated by every later change)

## Ship changes after the day
```
npm run build && node scripts/snapshot.mjs dist/index.html --live --public
```
