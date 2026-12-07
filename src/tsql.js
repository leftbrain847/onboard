/* OnBoard T-SQL -> SQLite translator. Covers the T-SQL a Fabric / SQL Server analyst commonly writes:
   CREATE OR ALTER VIEW, dbo. prefixes, TOP n, ISNULL, GETDATE/SYSDATETIME, LEN, DATEDIFF, DATEADD,
   CONVERT, CAST/TRY_CAST to SQL Server types, N'unicode' literals, COUNT_BIG, string + concatenation
   next to a literal. Token-based: string literals and comments are never rewritten. */
var TSQL = (function () {
  "use strict";
  var TOKEN = /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|N?'(?:[^']|'')*'|\[[^\]]*\]|"[^"]*"|[A-Za-z_@#][\w@#$]*|\d+(?:\.\d+)?|<>|<=|>=|!=|\|\||[^\s]/g;
  var UNITS = { second: "s", ss: "s", s: "s", minute: "mi", mi: "mi", n: "mi", hour: "hh", hh: "hh", day: "dd", dd: "dd", d: "dd", week: "wk", wk: "wk", ww: "wk", month: "mm", mm: "mm", m: "mm", quarter: "qq", qq: "qq", q: "qq", year: "yy", yy: "yy", yyyy: "yy" };
  var SECS = { s: 1, mi: 60, hh: 3600 };

  function lex(sql) { return sql.match(TOKEN) || []; }
  function isWs(t) { return /^\s|^--|^\/\*/.test(t); }
  function up(t) { return t.toUpperCase(); }

  // split the args of a call starting at tokens[open] === "(" ; returns {args:[[tokens]], end}
  function callArgs(tok, open) {
    var depth = 0, args = [[]], i;
    for (i = open; i < tok.length; i++) {
      var t = tok[i];
      if (t === "(") { if (depth++ === 0) continue; }
      else if (t === ")") { if (--depth === 0) break; }
      else if (t === "," && depth === 1) { args.push([]); continue; }
      args[args.length - 1].push(t);
    }
    return { args: args.map(function (a) { return a.join("").trim(); }), end: i };
  }
  function nextIdx(tok, i) { i++; while (i < tok.length && isWs(tok[i])) i++; return i; }
  function sqlType(ty) {
    var u = up(ty.replace(/\s+/g, "")).replace(/\(.*\)$/, "");
    if (/^(N?VARCHAR|N?CHAR|N?TEXT|SYSNAME|UNIQUEIDENTIFIER)$/.test(u)) return "TEXT";
    if (/^(INT|BIGINT|SMALLINT|TINYINT|BIT)$/.test(u)) return "INTEGER";
    if (/^(DECIMAL|NUMERIC|FLOAT|REAL|MONEY|SMALLMONEY)$/.test(u)) return "REAL";
    if (u === "DATE") return "DATE";
    if (/^(DATETIME|DATETIME2|SMALLDATETIME|DATETIMEOFFSET)$/.test(u)) return "DATETIME";
    return null;
  }
  function castTo(expr, ty) {
    var t = sqlType(ty);
    if (t === "DATE") return "date(" + expr + ")";
    if (t === "DATETIME") return "datetime(" + expr + ")";
    return "CAST(" + expr + " AS " + (t || ty) + ")";
  }
  function datediff(unit, a, b) {
    var u = UNITS[unit.toLowerCase()];
    if (!u) throw new Error("DATEDIFF unit “" + unit + "” isn't supported.");
    if (SECS[u]) return "((strftime('%s', " + b + ") - strftime('%s', " + a + ")) / " + SECS[u] + ")";
    if (u === "dd") return "CAST(julianday(date(" + b + ")) - julianday(date(" + a + ")) AS INTEGER)";
    if (u === "wk") return "(CAST(julianday(date(" + b + ")) - julianday(date(" + a + ")) AS INTEGER) / 7)";
    var months = "((CAST(strftime('%Y', " + b + ") AS INTEGER) - CAST(strftime('%Y', " + a + ") AS INTEGER)) * 12 + CAST(strftime('%m', " + b + ") AS INTEGER) - CAST(strftime('%m', " + a + ") AS INTEGER))";
    if (u === "mm") return months;
    if (u === "qq") return "((CAST(strftime('%Y', " + b + ") AS INTEGER) - CAST(strftime('%Y', " + a + ") AS INTEGER)) * 4 + (CAST(strftime('%m', " + b + ") AS INTEGER) + 2) / 3 - (CAST(strftime('%m', " + a + ") AS INTEGER) + 2) / 3)";
    return "(CAST(strftime('%Y', " + b + ") AS INTEGER) - CAST(strftime('%Y', " + a + ") AS INTEGER))";
  }
  function dateadd(unit, n, d) {
    var u = UNITS[unit.toLowerCase()], word = { s: "seconds", mi: "minutes", hh: "hours", dd: "days", mm: "months", yy: "years" }[u];
    if (u === "wk") return "datetime(" + d + ", ((" + n + ") * 7) || ' days')";
    if (u === "qq") return "datetime(" + d + ", ((" + n + ") * 3) || ' months')";
    if (!word) throw new Error("DATEADD unit “" + unit + "” isn't supported.");
    return "datetime(" + d + ", (" + n + ") || ' " + word + "')";
  }

  function translate(sql) {
    var notes = {}, note = function (n) { notes[n] = 1; };
    function pass(tok) {
      var out = [], i = 0;
      while (i < tok.length) {
        var t = tok[i], U = up(t);
        if (/^N'/.test(t)) { out.push(t.slice(1)); note("N'…' → '…'"); i++; continue; }
        if (U === "DBO" && tok[i + 1] === ".") { i += 2; note("dbo. prefix dropped"); continue; }
        if (U === "CREATE") {
          var j = nextIdx(tok, i), k = nextIdx(tok, j);
          if (up(tok[j] || "") === "OR" && up(tok[k] || "") === "ALTER") { out.push("CREATE"); i = nextIdx(tok, k); out.push(" "); note("CREATE OR ALTER → CREATE"); continue; }
        }
        var open = nextIdx(tok, i), isCall = tok[open] === "(" && /^[A-Za-z_]/.test(t);
        if (isCall && /^(ISNULL|LEN|GETDATE|SYSDATETIME|GETUTCDATE|COUNT_BIG|DATEDIFF|DATEADD|CONVERT|CAST|TRY_CAST|TRY_CONVERT)$/.test(U)) {
          var c = callArgs(tok, open), a = c.args.map(function (x) { return pass(lex(x)); });
          var rep;
          if (U === "ISNULL") { rep = "IFNULL(" + a.join(", ") + ")"; note("ISNULL → IFNULL"); }
          else if (U === "LEN") { rep = "LENGTH(RTRIM(" + a[0] + "))"; note("LEN → LENGTH"); }
          else if (U === "GETDATE" || U === "SYSDATETIME" || U === "GETUTCDATE") { rep = "datetime('now')"; note("GETDATE() → datetime('now')"); }
          else if (U === "COUNT_BIG") { rep = "COUNT(" + a.join(", ") + ")"; note("COUNT_BIG → COUNT"); }
          else if (U === "DATEDIFF") { rep = datediff(c.args[0], a[1], a[2]); note("DATEDIFF → strftime/julianday arithmetic"); }
          else if (U === "DATEADD") { rep = dateadd(c.args[0], a[1], a[2]); note("DATEADD → datetime(…, modifier)"); }
          else if (U === "CONVERT" || U === "TRY_CONVERT") { rep = castTo(a[1], c.args[0]); note("CONVERT → CAST"); }
          else {
            var m = c.args[0].match(/^([\s\S]*)\s+AS\s+([\s\S]+)$/i);
            if (!m) throw new Error("CAST needs the form CAST(expression AS type).");
            var inner = pass(lex(m[1])), ty = m[2].trim();
            rep = sqlType(ty) ? castTo(inner, ty) : "CAST(" + inner + " AS " + ty + ")";
            if (U === "TRY_CAST" || rep !== "CAST(" + inner + " AS " + ty + ")") note("CAST to SQL Server types → SQLite types");
          }
          out.push(rep); i = c.end + 1; continue;
        }
        if (t === "+") {
          var prev = out.slice().reverse().find(function (x) { return !isWs(x); }) || "", nx = tok[nextIdx(tok, i)] || "";
          if (/^N?'/.test(prev) || /^N?'/.test(nx)) { out.push("||"); note("+ string concatenation → ||"); i++; continue; }
        }
        out.push(t); i++;
      }
      return out.join("");
    }
    var body = pass(lex(sql));
    // SELECT TOP n at the start of the outermost SELECT -> LIMIT n
    var topRe = /^(\s*(?:CREATE\s+VIEW\s+[\w\[\]."]+\s+AS\s+)?(?:WITH[\s\S]*?\)\s*)?SELECT\s+(?:DISTINCT\s+)?)TOP\s*\(?\s*(\d+)\s*\)?\s+/i;
    var m2 = body.match(topRe);
    if (m2) { body = body.replace(topRe, "$1").replace(/;?\s*$/, "") + "\nLIMIT " + m2[2]; note("TOP n → LIMIT n"); }
    return { sql: body, notes: Object.keys(notes) };
  }

  return { translate: translate };
})();
if (typeof module !== "undefined") module.exports = TSQL;
