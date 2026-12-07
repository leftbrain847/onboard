/* OnBoard DAX: a subset of DAX compiled to SQLite over a semantic model.
   Supported: SUM AVERAGE MIN MAX COUNT COUNTROWS DISTINCTCOUNT SUMX AVERAGEX MINX MAXX
   DIVIDE CALCULATE ALL REMOVEFILTERS FILTER IF BLANK COALESCE, time intelligence
   (TOTALYTD, DATESYTD, SAMEPERIODLASTYEAR; fiscal year end 6/30), measure references, arithmetic,
   comparisons, && || NOT, IN { }. Filter arguments must reference a single column, as in DAX.
   Text comparisons are case-insensitive, as in DAX. */
var DAX = (function () {
  "use strict";

  /* ---------- tokenizer ---------- */
  function lex(src) {
    var out = [], i = 0, m;
    var re = /\s+|\/\/[^\n]*|--[^\n]*|'((?:[^']|'')*)'(?=\s*\[)|([A-Za-z_][\w.]*)(?=\s*\[)|\[([^\]]+)\]|"((?:[^"]|"")*)"|(\d+(?:\.\d+)?)|(&&|\|\||<>|<=|>=|[-+*\/=<>(),{}&!])|([A-Za-z_][\w.]*)/y;
    while (i < src.length) {
      re.lastIndex = i;
      m = re.exec(src);
      if (!m) throw new Error("Unexpected character “" + src[i] + "” at position " + i + ".");
      i = re.lastIndex;
      if (m[1] !== undefined) out.push({ t: "table", v: m[1].replace(/''/g, "'") });
      else if (m[2] !== undefined) out.push({ t: "table", v: m[2] });
      else if (m[3] !== undefined) out.push({ t: "bracket", v: m[3].trim() });
      else if (m[4] !== undefined) out.push({ t: "str", v: m[4].replace(/""/g, '"') });
      else if (m[5] !== undefined) out.push({ t: "num", v: +m[5] });
      else if (m[6] !== undefined) out.push({ t: "op", v: m[6] });
      else if (m[7] !== undefined) out.push({ t: "name", v: m[7] });
    }
    return out;
  }

  /* ---------- parser (precedence climbing) ---------- */
  var PREC = { "||": 1, "&&": 2, "=": 3, "<>": 3, "<": 3, ">": 3, "<=": 3, ">=": 3, "IN": 3, "&": 4, "+": 5, "-": 5, "*": 6, "/": 6 };
  function parse(src) {
    var toks = lex(src), p = 0;
    function peek() { return toks[p]; }
    function next() { return toks[p++]; }
    function expect(v) { var t = next(); if (!t || t.v !== v) throw new Error("Expected “" + v + "”" + (t ? " but found “" + t.v + "”" : " at the end") + "."); }
    function opOf(t) { if (!t) return null; if (t.t === "op" && PREC[t.v]) return t.v; if (t.t === "name" && t.v.toUpperCase() === "IN") return "IN"; return null; }
    function expr(min) {
      var left = unary();
      for (;;) {
        var op = opOf(peek());
        if (!op || PREC[op] < min) return left;
        next();
        if (op === "IN") {
          expect("{"); var items = [];
          if (peek() && peek().v !== "}") { do { items.push(expr(1)); } while (peek() && peek().v === "," && next()); }
          expect("}");
          left = { k: "in", a: left, items: items };
        } else left = { k: "bin", op: op, a: left, b: expr(PREC[op] + 1) };
      }
    }
    function unary() {
      var t = peek();
      if (t && t.t === "op" && t.v === "-") { next(); return { k: "neg", a: unary() }; }
      if (t && t.t === "op" && t.v === "!") { next(); return { k: "not", a: unary() }; }
      return primary();
    }
    function primary() {
      var t = next();
      if (!t) throw new Error("The expression ends too early.");
      if (t.t === "num") return { k: "num", v: t.v };
      if (t.t === "str") return { k: "str", v: t.v };
      if (t.t === "table") { var c = next(); if (!c || c.t !== "bracket") throw new Error("Expected [column] after " + t.v + "."); return { k: "col", table: t.v, col: c.v }; }
      if (t.t === "bracket") return { k: "mref", name: t.v };
      if (t.t === "op" && t.v === "(") { var e = expr(1); expect(")"); return e; }
      if (t.t === "name") {
        var up = t.v.toUpperCase();
        if (up === "TRUE" || up === "FALSE") { if (peek() && peek().v === "(") { next(); expect(")"); } return { k: "num", v: up === "TRUE" ? 1 : 0 }; }
        if (up === "NOT" && !(peek() && peek().v === "(")) return { k: "not", a: unary() };
        if (peek() && peek().v === "(") {
          next(); var args = [];
          if (peek() && peek().v !== ")") { do { args.push(expr(1)); } while (peek() && peek().v === "," && next()); }
          expect(")");
          return { k: "call", fn: up, args: args };
        }
        return { k: "tbl", table: t.v };
      }
      throw new Error("Unexpected “" + t.v + "”.");
    }
    var ast = expr(1);
    if (p < toks.length) throw new Error("Unexpected “" + toks[p].v + "” after the end of the expression.");
    return ast;
  }

  /* measure definitions: "Name = expression", one or more lines each */
  function parseMeasures(text) {
    var defs = [], cur = null;
    text.split("\n").forEach(function (line) {
      if (/^\s*(\/\/|--)/.test(line)) return;          // comment lines belong to no measure
      var m = line.match(/^\s*([A-Za-z][\w %\-]*?)\s*:?=(?!=)\s*(.*)$/);
      if (m && !/^\s/.test(line.replace(/^\s*$/, "x"))) { cur = { name: m[1].trim(), src: m[2] }; defs.push(cur); }
      else if (cur) cur.src += "\n" + line;
      else if (line.trim() && !/^\s*(\/\/|--)/.test(line)) throw new Error("Each measure starts on a new line as: Measure Name = expression");
    });
    return defs.map(function (d) { var src = d.src.trim(); return { name: d.name, src: src, ast: parse(src) }; });
  }

  /* ---------- compiler ---------- */
  var AGG = { SUM: "SUM", AVERAGE: "AVG", MIN: "MIN", MAX: "MAX", COUNT: "COUNT", DISTINCTCOUNT: "COUNT(DISTINCT" };
  var ITER = { SUMX: "SUM", AVERAGEX: "AVG", MINX: "MIN", MAXX: "MAX" };
  function q(name) { return '"' + name.replace(/"/g, '""') + '"'; }
  function lit(v) { return typeof v === "number" ? String(v) : "'" + String(v).replace(/'/g, "''") + "'"; }
  function key(t, c) { return (t + "|" + c).toLowerCase(); }
  var filterSeq = 0;
  function colFilter(table, col, op, value) {
    return { key: key(table, col), table: table, col: col, op: op, value: value, sql: q(table) + "." + q(col) + " " + op + " " + lit(value) + (typeof value === "string" ? " COLLATE NOCASE" : "") };
  }
  function isDateTable(f, dateTable) { return f.table.toLowerCase() === dateTable.toLowerCase() && f.col; }
  // time intelligence rewrites the date filters already in context
  function shiftTime(filters, kind, dateTable, yearEnd) {
    var by = {}; filters.forEach(function (f) { if (isDateTable(f, dateTable)) by[f.col.toLowerCase()] = f; });
    var rest = filters.filter(function (f) { return !isDateTable(f, dateTable); }), out = [];
    if (kind === "SAMEPERIODLASTYEAR") {
      Object.keys(by).forEach(function (c) { var f = by[c]; out.push(/year$/.test(c) && f.op === "=" ? colFilter(f.table, f.col, "=", f.value - 1) : f); });
      return rest.concat(out);
    }
    var fiscal = !!yearEnd;
    if (fiscal && !/^0?6[\/-]30$/.test(String(yearEnd).trim())) throw new Error("OnBoard's dim_date has a fiscal year ending 6/30, so use \"6/30\" as the year end.");
    if (fiscal) {
      var fy = by.fiscal_year, fq = by.fiscal_quarter;
      if (!fy && by.year && by.year.op === "=") {
        var cq = by.quarter && by.quarter.op === "=" ? by.quarter.value : 4;
        fy = colFilter(dateTable, "fiscal_year", "=", by.year.value + (cq >= 3 ? 1 : 0));
        fq = colFilter(dateTable, "fiscal_quarter", "=", (cq + 1) % 4 + 1);
      }
      if (!fy) throw new Error("Year-to-date needs a year in the filter context, such as a page filter on dim_date[year].");
      return rest.concat([fy].concat(fq ? [colFilter(dateTable, "fiscal_quarter", "<=", fq.value)] : []));
    }
    if (!by.year) throw new Error("Year-to-date needs a year in the filter context, such as a page filter on dim_date[year].");
    out.push(by.year);
    if (by.quarter) out.push(colFilter(dateTable, "quarter", "<=", by.quarter.value));
    if (by.month) out.push(colFilter(dateTable, "month", "<=", by.month.value));
    return rest.concat(out);
  }

  function Compiler(model, measures) {
    this.model = model;
    this.measures = {};
    var self = this;
    (measures || []).forEach(function (m) { self.measures[m.name.toLowerCase()] = m; });
    this.tables = {};
    model.tables.forEach(function (t) { self.tables[t.name.toLowerCase()] = t; });
  }

  Compiler.prototype.table = function (name) {
    var t = this.tables[String(name).toLowerCase()];
    if (!t) throw new Error("Table “" + name + "” isn't in the semantic model.");
    return t;
  };
  Compiler.prototype.column = function (ref) {
    var t = this.table(ref.table), c = t.columns.filter(function (x) { return x.toLowerCase() === ref.col.toLowerCase(); })[0];
    if (!c) throw new Error("Column " + ref.table + "[" + ref.col + "] isn't in the model.");
    return { table: t.name, col: c };
  };
  // many-to-one path from a fact to a target table, following relationships
  Compiler.prototype.path = function (from, to) {
    if (from.toLowerCase() === to.toLowerCase()) return [];
    var rels = this.model.rels, seen = {}, queue = [[from, []]];
    seen[from.toLowerCase()] = 1;
    while (queue.length) {
      var cur = queue.shift();
      for (var i = 0; i < rels.length; i++) {
        var r = rels[i];
        if (r.from.toLowerCase() !== cur[0].toLowerCase() || seen[r.to.toLowerCase()]) continue;
        var route = cur[1].concat([r]);
        if (r.to.toLowerCase() === to.toLowerCase()) return route;
        seen[r.to.toLowerCase()] = 1; queue.push([r.to, route]);
      }
    }
    return null;
  };

  // row-level expression over a fact (used inside aggregates and iterators)
  Compiler.prototype.rowExpr = function (n, need) {
    var self = this;
    switch (n.k) {
      case "num": case "str": return lit(n.v);
      case "col": var c = this.column(n); need[c.table.toLowerCase()] = c.table; return q(c.table) + "." + q(c.col);
      case "neg": return "(-" + this.rowExpr(n.a, need) + ")";
      case "not": return "(NOT " + this.rowExpr(n.a, need) + ")";
      case "bin": return this.binSql(n.op, this.rowExpr(n.a, need), this.rowExpr(n.b, need));
      case "in": return "(" + this.rowExpr(n.a, need) + " COLLATE NOCASE IN (" + n.items.map(function (x) { return self.rowExpr(x, need); }).join(", ") + "))";
      case "call":
        if (n.fn === "IF") return "(CASE WHEN " + this.rowExpr(n.args[0], need) + " THEN " + this.rowExpr(n.args[1], need) + " ELSE " + (n.args[2] ? this.rowExpr(n.args[2], need) : "NULL") + " END)";
        if (n.fn === "DIVIDE") return this.divideSql(this.rowExpr(n.args[0], need), this.rowExpr(n.args[1], need), n.args[2] ? this.rowExpr(n.args[2], need) : "NULL");
        if (n.fn === "BLANK") return "NULL";
        if (n.fn === "COALESCE") return "COALESCE(" + n.args.map(function (a) { return self.rowExpr(a, need); }).join(", ") + ")";
        if (n.fn === "ABS" || n.fn === "ROUND") return n.fn + "(" + n.args.map(function (a) { return self.rowExpr(a, need); }).join(", ") + ")";
        throw new Error(n.fn + " can't be used row by row here.");
      default: throw new Error("A measure can't be used inside a row-level expression.");
    }
  };
  Compiler.prototype.binSql = function (op, a, b) {
    if (op === "&&") return "(" + a + " AND " + b + ")";
    if (op === "||") return "(" + a + " OR " + b + ")";
    if (op === "&") return "(COALESCE(" + a + ",'') || COALESCE(" + b + ",''))";
    if (op === "=" || op === "<>") return "(" + a + " " + op + " " + b + " COLLATE NOCASE)";
    if (op === "/") return "(" + a + " * 1.0 / NULLIF(" + b + ", 0))";
    return "(" + a + " " + op + " " + b + ")";
  };
  Compiler.prototype.divideSql = function (a, b, alt) {
    return "(CASE WHEN " + b + " IS NULL OR " + b + " = 0 THEN " + alt + " ELSE " + a + " * 1.0 / " + b + " END)";
  };

  // a CALCULATE filter argument -> {cols:[keys], sql, need} or {remove:[keys]} / {removeTable}
  Compiler.prototype.filterArg = function (n) {
    if (n.k === "call" && n.fn === "FILTER") {
      var ft = this.filterTable(n);
      return { key: "filter|" + (filterSeq++), table: ft.table, sql: ft.sql };
    }
    if (n.k === "call" && (n.fn === "SAMEPERIODLASTYEAR" || n.fn === "DATESYTD")) {
      if (!n.args[0] || n.args[0].k !== "col") throw new Error(n.fn + " takes a date column, such as " + n.fn + "(dim_date[full_date]).");
      var dc = this.column(n.args[0]);
      return { time: n.fn, dateTable: dc.table, yearEnd: n.args[1] && n.args[1].k === "str" ? n.args[1].v : null };
    }
    if (n.k === "call" && (n.fn === "ALL" || n.fn === "REMOVEFILTERS")) {
      if (!n.args.length) return { removeAll: true };
      var self = this, keys = [], tables = [];
      n.args.forEach(function (a) {
        if (a.k === "col") { var c = self.column(a); keys.push(key(c.table, c.col)); }
        else if (a.k === "tbl") tables.push(self.table(a.table).name.toLowerCase());
        else throw new Error(n.fn + " takes a table or column.");
      });
      return { remove: keys, removeTables: tables };
    }
    var need = {}, cols = {};
    (function walk(x) { if (!x || typeof x !== "object") return; if (x.k === "col") cols[key(x.table, x.col)] = 1; Object.keys(x).forEach(function (k) { var v = x[k]; if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") walk(v); }); })(n);
    var ks = Object.keys(cols);
    if (ks.length !== 1) throw new Error("A CALCULATE filter must use exactly one column (found " + ks.length + "). Combine conditions on different columns as separate filter arguments.");
    var sql = this.rowExpr(n, need), c = ks[0].split("|");
    var col = this.column({ table: c[0], col: c[1] });
    return { key: key(col.table, col.col), table: col.table, sql: sql };
  };

  // FILTER(table, condition): a row condition over one table's own columns
  Compiler.prototype.filterTable = function (n) {
    if (!n.args[0] || n.args[0].k !== "tbl" || !n.args[1]) throw new Error("FILTER takes a table and a condition, such as FILTER(vw_ed_visit, vw_ed_visit[minutes] > 240).");
    var t = this.table(n.args[0].table).name, need = {}, sql = this.rowExpr(n.args[1], need);
    Object.keys(need).forEach(function (k) { if (k !== t.toLowerCase()) throw new Error("FILTER over " + t + " can only use " + t + "'s own columns here."); });
    return { table: t, sql: sql };
  };
  // a table argument: a plain table, or FILTER(table, condition)
  Compiler.prototype.tableArg = function (n, fn) {
    if (n && n.k === "tbl") return { table: this.table(n.table).name, where: [] };
    if (n && n.k === "call" && n.fn === "FILTER") { var ft = this.filterTable(n); return { table: ft.table, where: [ft.sql] }; }
    throw new Error(fn + " needs a table here, such as " + fn + "(vw_ed_visit) or " + fn + "(FILTER(vw_ed_visit, \u2026)).");
  };
  // measure-level expression: returns SQL over leaf aliases; registers leaves
  Compiler.prototype.measureExpr = function (n, ctx, leaves, depth) {
    var self = this;
    if (depth > 20) throw new Error("Measures reference each other in a loop.");
    switch (n.k) {
      case "num": case "str": return lit(n.v);
      case "neg": return "(-" + this.measureExpr(n.a, ctx, leaves, depth) + ")";
      case "not": return "(NOT " + this.measureExpr(n.a, ctx, leaves, depth) + ")";
      case "bin": return this.binSql(n.op, this.measureExpr(n.a, ctx, leaves, depth), this.measureExpr(n.b, ctx, leaves, depth));
      case "mref":
        var m = this.measures[n.name.toLowerCase()];
        if (!m) throw new Error("Measure [" + n.name + "] isn't defined.");
        return this.measureExpr(m.ast, ctx, leaves, depth + 1);
      case "col": throw new Error("A bare column " + n.table + "[" + n.col + "] needs an aggregation, such as SUM(" + n.table + "[" + n.col + "]).");
      case "tbl": throw new Error("A bare table " + n.table + " needs a function such as COUNTROWS(" + n.table + ").");
      case "call":
        var fn = n.fn, a = n.args;
        if (fn === "CALCULATE") {
          if (!a.length) throw new Error("CALCULATE needs an expression.");
          var c2 = { filters: ctx.filters.slice(), group: ctx.group };
          a.slice(1).forEach(function (f) {
            var fa = self.filterArg(f);
            if (fa.removeAll) { c2.filters = []; c2.group = null; return; }
            if (fa.time) {
              c2.filters = shiftTime(c2.filters, fa.time, fa.dateTable, fa.yearEnd);
              if (c2.group && c2.group.table.toLowerCase() === fa.dateTable.toLowerCase()) throw new Error("Time intelligence grouped by a date column isn't supported yet; group by facility or use a card.");
              return;
            }
            if (fa.remove) {
              c2.filters = c2.filters.filter(function (x) { return fa.remove.indexOf(x.key) < 0 && fa.removeTables.indexOf(x.table.toLowerCase()) < 0; });
              if (c2.group && (fa.remove.indexOf(key(c2.group.table, c2.group.col)) >= 0 || fa.removeTables.indexOf(c2.group.table.toLowerCase()) >= 0)) c2.group = null;
              return;
            }
            c2.filters = c2.filters.filter(function (x) { return x.key !== fa.key; }).concat([fa]);
            if (c2.group && key(c2.group.table, c2.group.col) === fa.key) c2.group = null;
          });
          return this.measureExpr(a[0], c2, leaves, depth);
        }
        if (fn === "DIVIDE") return this.divideSql(this.measureExpr(a[0], ctx, leaves, depth), this.measureExpr(a[1], ctx, leaves, depth), a[2] ? this.measureExpr(a[2], ctx, leaves, depth) : "NULL");
        if (fn === "IF") return "(CASE WHEN " + this.measureExpr(a[0], ctx, leaves, depth) + " THEN " + this.measureExpr(a[1], ctx, leaves, depth) + " ELSE " + (a[2] ? this.measureExpr(a[2], ctx, leaves, depth) : "NULL") + " END)";
        if (fn === "BLANK") return "NULL";
        if (fn === "COALESCE") return "COALESCE(" + a.map(function (x) { return self.measureExpr(x, ctx, leaves, depth); }).join(", ") + ")";
        if (fn === "TOTALYTD") {
          if (a.length < 2) throw new Error("TOTALYTD takes an expression and a date column, such as TOTALYTD([ED Visits], dim_date[full_date]).");
          return this.measureExpr({ k: "call", fn: "CALCULATE", args: [a[0], { k: "call", fn: "DATESYTD", args: a.slice(1) }] }, ctx, leaves, depth);
        }
        if (fn === "COUNTROWS") {
          var ta = this.tableArg(a[0], "COUNTROWS");
          return this.leaf(ta.table, "COUNT(*)", {}, ctx, leaves, ta.where);
        }
        if (AGG[fn]) {
          if (!a[0] || a[0].k !== "col") throw new Error(fn + " takes one column, such as " + fn + "(table[column]). Use " + fn + "X for expressions.");
          var need = {}, col = this.column(a[0]), e = this.rowExpr(a[0], need);
          return this.leaf(col.table, fn === "DISTINCTCOUNT" ? "COUNT(DISTINCT " + e + ")" : AGG[fn] + "(" + e + ")", need, ctx, leaves);
        }
        if (ITER[fn]) {
          if (!a[1]) throw new Error(fn + " takes a table and an expression, such as " + fn + "(table, table[a] - table[b]).");
          var tb = this.tableArg(a[0], fn), need2 = {}, e2;
          try { e2 = this.rowExpr(a[1], need2); }
          catch (err) { if (/measure/.test(err.message)) throw new Error("A measure inside " + fn + " needs context transition, which is next on OnBoard's DAX roadmap. Iterate columns for now."); throw err; }
          return this.leaf(tb.table, ITER[fn] + "(" + e2 + ")", need2, ctx, leaves, tb.where);
        }
        throw new Error(fn + " isn't supported in OnBoard's DAX yet.");
    }
    throw new Error("Unsupported expression.");
  };

  // one aggregate under one filter context = one grouped subquery
  Compiler.prototype.leaf = function (fact, aggSql, need, ctx, leaves, extraWhere) {
    var self = this, joins = {}, where = (extraWhere || []).slice();
    function reach(table) {
      var route = self.path(fact, table);
      if (!route) return false;
      route.forEach(function (r) { joins[r.to.toLowerCase()] = joins[r.to.toLowerCase()] || r; });
      return true;
    }
    Object.keys(need).forEach(function (k) { if (!reach(need[k])) throw new Error("No relationship connects " + fact + " to " + need[k] + "."); });
    ctx.filters.forEach(function (f) { if (reach(f.table)) where.push(f.sql); });   // filters that can't reach this fact don't apply, as in DAX
    (this.security || []).forEach(function (f) { if (reach(f.table)) where.push(f.sql); });
    var grouped = ctx.group && reach(ctx.group.table);
    var order = [], seen = {};
    (function add(t) { Object.keys(joins).forEach(function (k) { var r = joins[k]; if (r.from.toLowerCase() === t.toLowerCase() && !seen[k]) { seen[k] = 1; order.push(r); add(r.to); } }); })(fact);
    var from = q(fact) + order.map(function (r) { return " JOIN " + q(r.to) + " ON " + q(r.to) + "." + q(r.toCol) + " = " + q(r.from) + "." + q(r.fromCol); }).join("");
    var gsel = grouped ? q(ctx.group.table) + "." + q(ctx.group.col) : null;
    var sql = "SELECT " + (gsel ? gsel + " AS k, " : "") + aggSql + " AS v FROM " + from + (where.length ? " WHERE " + where.join(" AND ") : "") + (gsel ? " GROUP BY " + gsel : "");
    var alias = "l" + leaves.length;
    leaves.push({ alias: alias, sql: sql, grouped: !!gsel });
    return alias + ".v";
  };

  /* evaluate measures for a visual: rows = group column (or one total row) */
  // roleFilters: row-level security. Applied under every leaf and never removable by ALL/REMOVEFILTERS, as in Power BI.
  function evaluate(db, model, measures, names, group, pageFilters, roleFilters) {
    var comp = new Compiler(model, measures);
    var g = group ? comp.column(group) : null;
    var filters = (pageFilters || []).map(function (f) { var c = comp.column(f); return colFilter(c.table, c.col, "=", f.value); });
    comp.security = (roleFilters || []).map(function (f) { var c = comp.column(f); return colFilter(c.table, c.col, "=", f.value); });
    var leaves = [], exprs = names.map(function (nm) {
      var m = comp.measures[nm.toLowerCase()];
      if (!m) throw new Error("Measure [" + nm + "] isn't defined.");
      return comp.measureExpr(m.ast, { filters: filters, group: g }, leaves, 0);
    });
    var sec = g ? comp.security.filter(function (f) { return f.table.toLowerCase() === g.table.toLowerCase(); }).map(function (f) { return f.sql; }) : [];
    var base = g ? "(SELECT DISTINCT " + q(g.col) + " AS k FROM " + q(g.table) + (sec.length ? " WHERE " + sec.join(" AND ") : "") + ") AS keys" : "(SELECT 1) AS keys";
    var joins = leaves.map(function (l) { return (l.grouped ? " LEFT JOIN (" + l.sql + ") AS " + l.alias + " ON " + l.alias + ".k = keys.k" : " CROSS JOIN (" + l.sql + ") AS " + l.alias); }).join("");
    var sql = "SELECT " + (g ? "keys.k AS " + q(g.col) + ", " : "") + exprs.map(function (e, i) { return e + " AS " + q(names[i]); }).join(", ") + " FROM " + base + joins + (g ? " ORDER BY keys.k" : "");
    var res = db.exec(sql);
    return { sql: sql, columns: res.length ? res[0].columns : (g ? [g.col] : []).concat(names), values: res.length ? res[0].values : [] };
  }

  return { lex: lex, parse: parse, parseMeasures: parseMeasures, evaluate: evaluate };
})();
if (typeof module !== "undefined") module.exports = DAX;
