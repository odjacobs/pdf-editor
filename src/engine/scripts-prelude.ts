/// The part of Acrobat's JavaScript API that scripts find in the sandbox. This
/// is source text, run by QuickJS and never by the host. It reaches the
/// document only through `host(op, arguments)`, which takes and gives JSON
/// (see scripts-session.ts). `this` at the top level is the global object,
/// which is therefore also the Doc.
export const PRELUDE = String.raw`
(function (host) {
  "use strict";
  var G = globalThis;
  var stringify = JSON.stringify, parse = JSON.parse;
  function call(op) {
    var r = host(op, stringify(Array.prototype.slice.call(arguments, 1)));
    return r === undefined ? undefined : parse(r);
  }
  function refuse(name) {
    return function () { call("refused", name); return null; };
  }
  function define(on, name, get, set) {
    Object.defineProperty(on, name, { get: get, set: set || function () {}, enumerable: true, configurable: true });
  }

  var NUMERIC = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;
  /* A value that reads as a number is handed over as one, as Acrobat does. */
  function typed(v) {
    if (typeof v === "string") return NUMERIC.test(v) ? Number(v) : v;
    return Array.isArray(v) ? v.map(typed) : v;
  }
  /* A value as the text to keep: numbers without an exponent or the noise of binary fractions. */
  function asText(v) {
    if (typeof v === "number") {
      if (!isFinite(v)) return "";
      var n = Number(v.toPrecision(15));
      var s = String(n);
      if (s.indexOf("e") < 0) return s;
      return n.toFixed(Math.min(20, Math.max(0, -Math.floor(Math.log10(Math.abs(n))) + 14))).replace(/\.?0+$/, "");
    }
    if (v === null || v === undefined) return "";
    return String(v);
  }

  var color = {
    transparent: ["T"], black: ["G", 0], white: ["G", 1], red: ["RGB", 1, 0, 0], green: ["RGB", 0, 1, 0], blue: ["RGB", 0, 0, 1],
    cyan: ["CMYK", 1, 0, 0, 0], magenta: ["CMYK", 0, 1, 0, 0], yellow: ["CMYK", 0, 0, 1, 0], dkGray: ["G", 0.25], gray: ["G", 0.5], ltGray: ["G", 0.75],
    convert: function (c, space) {
      var rgb = toRgb(c);
      if (rgb === null || space === "T") return ["T"];
      if (space === "RGB") return ["RGB"].concat(rgb);
      if (space === "G") return ["G", 0.3 * rgb[0] + 0.59 * rgb[1] + 0.11 * rgb[2]];
      if (space === "CMYK") return ["CMYK", 1 - rgb[0], 1 - rgb[1], 1 - rgb[2], 0];
      return c;
    },
    equal: function (a, b) {
      var x = toRgb(a), y = toRgb(b);
      if (x === null || y === null) return x === y;
      return x.every(function (v, i) { return Math.abs(v - y[i]) < 0.002; });
    }
  };
  function toRgb(c) {
    if (!c || c[0] === "T") return null;
    if (c[0] === "G") return [c[1], c[1], c[1]];
    if (c[0] === "RGB") return [c[1], c[2], c[3]];
    if (c[0] === "CMYK") return [1, 2, 3].map(function (i) { return 1 - Math.min(1, c[i] + c[4]); });
    return null;
  }

  var display = { visible: 0, hidden: 1, noPrint: 2, noView: 3 };

  /* ---- Fields ---- */

  var made = Object.create(null);
  function Field(name, type) {
    Object.defineProperty(this, "name", { value: name, enumerable: true });
    Object.defineProperty(this, "type", { value: type, enumerable: true });
  }
  ["value", "valueAsString", "readonly", "required", "hidden", "display", "textColor", "fillColor", "borderColor", "strokeColor",
    "textSize", "rect", "page", "numItems", "currentValueIndices", "exportValues", "defaultValue", "multiline", "password", "charLimit"].forEach(function (prop) {
    define(Field.prototype, prop, function () {
      var v = call("get", this.name, prop);
      return prop === "value" || prop === "defaultValue" ? typed(v) : v;
    }, function (v) {
      if (prop === "value" || prop === "defaultValue") v = Array.isArray(v) ? v.map(asText) : asText(v);
      call("set", this.name, prop, v);
    });
  });
  var fields = Field.prototype;
  fields.setFocus = function () {};
  fields.setItems = function (items) { call("set", this.name, "items", items); };
  fields.getItemAt = function (i, exportValue) {
    var items = call("get", this.name, "items") || [];
    var item = items[i < 0 ? items.length - 1 : i];
    return item === undefined ? "" : item[exportValue === false ? 0 : 1];
  };
  fields.clearItems = function () { this.setItems([]); };
  fields.insertItemAt = function (label, exportValue, at) {
    var items = call("get", this.name, "items") || [];
    items.splice(at === -1 || at === undefined ? (at === -1 ? items.length : 0) : at, 0, [label, exportValue === undefined ? label : exportValue]);
    this.setItems(items);
  };
  fields.deleteItemAt = function (at) {
    var items = call("get", this.name, "items") || [];
    items.splice(at === -1 || at === undefined ? items.length - 1 : at, 1);
    this.setItems(items);
  };
  fields.checkThisBox = function (widget, on) { call("check", this.name, widget || 0, on === undefined ? true : !!on); };
  fields.isBoxChecked = function (widget) { return !!call("isChecked", this.name, widget || 0); };
  fields.buttonSetCaption = function (caption) { call("set", this.name, "caption", String(caption)); };
  fields.buttonGetCaption = function () { return call("get", this.name, "caption"); };
  fields.getArray = function () { return (call("children", this.name) || []).map(getField); };
  fields.setAction = refuse("Field.setAction");
  fields.buttonImportIcon = refuse("Field.buttonImportIcon");
  fields.signatureSign = refuse("Field.signatureSign");
  fields.browseForFileToSubmit = refuse("Field.browseForFileToSubmit");

  function getField(name) {
    var found = call("field", String(name));
    if (!found) return null;
    return made[found.name] || (made[found.name] = new Field(found.name, found.type));
  }

  /* ---- The Doc, which is the global object ---- */

  define(G, "numPages", function () { return call("numPages"); });
  define(G, "pageNum", function () { return call("pageNum"); }, function (n) { call("setPageNum", Number(n)); });
  define(G, "numFields", function () { return call("fieldNames").length; });
  define(G, "info", function () {
    var info = call("info");
    Object.keys(info).forEach(function (k) { info[k.charAt(0).toLowerCase() + k.slice(1)] = info[k]; });
    return Object.freeze(info);
  });
  ["title", "author", "subject", "keywords", "creator", "producer"].forEach(function (k) {
    define(G, k, function () { return call("info")[k.charAt(0).toUpperCase() + k.slice(1)] || ""; }, function () { call("refused", "set Doc." + k); });
  });
  define(G, "documentFileName", function () { return call("fileName"); });
  define(G, "path", function () { var n = call("fileName"); return n ? "/" + n : ""; });
  define(G, "external", function () { return false; });
  define(G, "dirty", function () { return call("dirty"); });
  define(G, "calculate", function () { return call("calculating"); }, function (v) { call("setCalculating", !!v); });
  G.getField = getField;
  G.getNthFieldName = function (n) { return call("fieldNames")[n]; };
  G.resetForm = function (names) {
    if (names && names.cName !== undefined) names = names.cName;
    if (names && names.aFields !== undefined) names = names.aFields;
    call("reset", names === undefined || names === null ? null : [].concat(names).map(String));
  };
  G.calculateNow = function () { call("calculateNow"); };
  G.getPageBox = function (box, page) {
    if (box && typeof box === "object") { page = box.nPage; box = box.cBox; }
    return call("pageBox", box || "Crop", page || 0);
  };
  G.getPageRotation = function (page) { return call("rotation", page || 0); };
  G.getPageNumWords = function (page) { return call("numWords", page || 0); };
  G.getPageNthWord = function (page, n, strip) { return call("word", page || 0, n || 0, strip === undefined ? true : !!strip); };
  ["submitForm", "mailDoc", "mailForm", "importDataObject", "exportDataObject", "createDataObject", "openDataObject", "saveAs", "exportAsFDF", "exportAsXFDF",
    "exportAsText", "exportAsFDFStr", "importAnFDF", "importAnXFDF", "importTextData", "print", "closeDoc", "addAnnot", "addField", "removeField", "addLink",
    "removeLinks", "deletePages", "insertPages", "extractPages", "replacePages", "movePage", "setPageAction", "setAction", "addScript", "flattenPages"].forEach(function (n) {
    G[n] = refuse("Doc." + n);
  });
  G.getURL = function (u) { call("url", "Doc.getURL", String(u && u.cURL !== undefined ? u.cURL : u)); };

  /* ---- app, console, global ---- */

  G.app = Object.freeze({
    alert: function (message, icon, type, title) {
      if (message && typeof message === "object" && message.cMsg !== undefined) {
        title = message.cTitle; type = message.nType; message = message.cMsg;
      }
      return call("alert", asText(message), title === undefined ? "" : String(title), Number(type) || 0);
    },
    response: function (question, title, initial) {
      if (question && typeof question === "object") { title = question.cTitle; initial = question.cDefault; question = question.cQuestion; }
      return call("response", asText(question), title === undefined ? "" : String(title), initial === undefined ? "" : String(initial));
    },
    beep: function () {},
    viewerVersion: 24,
    viewerType: "Exchange-Pro",
    viewerVariation: "Full",
    formsVersion: 24,
    platform: "WIN",
    language: "ENU",
    setTimeOut: function (code, delay) { return { timer: call("timer", String(code), Number(delay) || 0, false) }; },
    setInterval: function (code, delay) { return { timer: call("timer", String(code), Number(delay) || 0, true) }; },
    clearTimeOut: function (t) { if (t && t.timer) call("clearTimer", t.timer); },
    clearInterval: function (t) { if (t && t.timer) call("clearTimer", t.timer); },
    launchURL: function (u) { call("url", "app.launchURL", String(u && u.cURL !== undefined ? u.cURL : u)); },
    mailMsg: refuse("app.mailMsg"),
    execMenuItem: refuse("app.execMenuItem"),
    execDialog: refuse("app.execDialog"),
    openDoc: refuse("app.openDoc"),
    newDoc: refuse("app.newDoc"),
    browseForDoc: refuse("app.browseForDoc"),
    addMenuItem: refuse("app.addMenuItem"),
    addToolButton: refuse("app.addToolButton")
  });
  function show(v) {
    if (typeof v === "string") return v;
    if (typeof v === "function") return "function";
    if (v && typeof v === "object" && !(v instanceof Date) && !(v instanceof Error) && !(v instanceof Field)) {
      try { return stringify(v); } catch (e) { return String(v); }
    }
    if (v instanceof Field) return "[Field " + v.name + "]";
    return String(v);
  }
  G.console = Object.freeze({
    println: function (v) { call("console", show(v)); },
    log: function (v) { call("console", show(v)); },
    show: function () {},
    hide: function () {},
    clear: function () { call("consoleClear"); }
  });
  G["global"] = { setPersistent: function () { call("persistent"); }, subscribe: function () {} };
  /* What "global" holds is carried from one run to the next as JSON, dates marked as such. */
  function snapshot() {
    var out = {}, g = G["global"];
    Object.keys(g).forEach(function (k) { if (typeof g[k] !== "function") out[k] = g[k]; });
    return stringify(out, function (k, v) { var held = this[k]; return held instanceof Date ? { $date: held.getTime() } : v; });
  }
  function restore(json) {
    var kept = parse(json, function (k, v) { return v && typeof v === "object" && typeof v.$date === "number" ? new Date(v.$date) : v; });
    var g = G["global"];
    Object.keys(g).forEach(function (k) { if (typeof g[k] !== "function") delete g[k]; });
    Object.keys(kept).forEach(function (k) { g[k] = kept[k]; });
    return "";
  }

  /* What would reach outside: nothing is done, and it is noted. */
  G.SOAP = Object.freeze({ request: refuse("SOAP.request"), connect: refuse("SOAP.connect"), response: refuse("SOAP.response") });
  G.Net = Object.freeze({ HTTP: Object.freeze({ request: refuse("Net.HTTP.request") }), SOAP: G.SOAP });
  G.ADBC = Object.freeze({ newConnection: refuse("ADBC.newConnection"), getDataSourceList: refuse("ADBC.getDataSourceList") });
  G.ODBC = G.ADBC;

  /* ---- util ---- */

  var SEPARATORS = ["comma-dot", "plain-dot", "dot-comma", "plain-comma", "apostrophe-dot"];
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  var DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

  function fixed(x, decimals, separators) {
    var shown = call("format", { kind: "number", decimals: decimals, separators: separators, currency: "", currencyFirst: true, negative: "minus" }, asText(x));
    return shown.text;
  }
  function printf(format) {
    var args = arguments, next = 1;
    return String(format).replace(/%(?:%|(,[0-4])?([-+ 0#]*)(\d+)?(?:\.(\d+))?([dfsx]))/g, function (all, style, flags, width, precision, kind) {
      if (all === "%%") return "%";
      var value = args[next++], out;
      var separators = style ? SEPARATORS[Number(style.charAt(1))] : "plain-dot";
      if (kind === "s") out = precision === undefined ? String(value) : String(value).slice(0, Number(precision));
      else {
        var x = Number(value);
        if (!isFinite(x)) x = 0;
        if (kind === "x") out = Math.trunc(x).toString(16);
        else out = fixed(kind === "d" ? Math.trunc(x) : x, kind === "d" ? 0 : Math.min(20, precision === undefined ? 6 : Number(precision)), separators);
        if (flags.indexOf("#") >= 0 && kind === "f" && precision === "0") out += separators === "dot-comma" || separators === "plain-comma" ? "," : ".";
        if (flags.indexOf("+") >= 0 && x >= 0) out = "+" + out;
        else if (flags.indexOf(" ") >= 0 && x >= 0) out = " " + out;
      }
      var w = Math.min(1000, Number(width || 0));
      if (flags.indexOf("-") >= 0) return out.padEnd(w);
      if (flags.indexOf("0") >= 0 && kind !== "s") {
        var sign = /^[+\- ]/.test(out) ? out.charAt(0) : "";
        return sign + out.slice(sign.length).padStart(w - sign.length, "0");
      }
      return out.padStart(w);
    });
  }

  function two(n) { return (n < 10 ? "0" : "") + n; }
  function printd(format, date) {
    if (format && typeof format === "object") { date = format.oDate; format = format.cFormat; }
    if (format === 0) format = "D:yyyymmddHHMMss";
    else if (format === 1) format = "yyyy.mm.dd HH:MM:ss";
    else if (format === 2) format = "m/d/yy h:MM:ss tt";
    if (!(date instanceof Date) || isNaN(date.getTime())) throw new TypeError("A date is necessary for util.printd.");
    var d = date.getDate(), m = date.getMonth(), y = date.getFullYear(), H = date.getHours(), h = H % 12 || 12, M = date.getMinutes(), s = date.getSeconds(), wd = date.getDay();
    var table = {
      dddd: DAYS[wd], ddd: DAYS[wd].slice(0, 3), dd: two(d), d: d, mmmm: MONTHS[m], mmm: MONTHS[m].slice(0, 3), mm: two(m + 1), m: m + 1,
      yyyy: y, yy: two(y % 100), HH: two(H), H: H, hh: two(h), h: h, MM: two(M), M: M, ss: two(s), s: s, tt: H < 12 ? "am" : "pm", t: H < 12 ? "a" : "p"
    };
    return String(format).replace(/\\(.)|'([^']*)'|dddd|ddd|dd|d|mmmm|mmm|mm|m|yyyy|yy|HH|H|hh|h|MM|M|ss|s|tt|t/g, function (all, escaped, quoted) {
      if (escaped !== undefined) return escaped;
      if (quoted !== undefined) return quoted;
      return String(table[all]);
    });
  }
  function scand(format, text) {
    if (format && typeof format === "object") { text = format.cDate; format = format.cFormat; }
    if (format === 0) format = "yyyymmddHHMMss";
    else if (format === 1) format = "yyyy.mm.dd HH:MM:ss";
    else if (format === 2) format = "m/d/yy h:MM:ss tt";
    var m = call("readDate", String(format), String(text));
    if (!m) return null;
    var date = new Date(2000, 0, 1, m.hour, m.minute, m.second);
    date.setFullYear(m.year, m.month - 1, m.day);
    return date;
  }
  function printx(format, source) {
    if (format && typeof format === "object") { source = format.cSource; format = format.cFormat; }
    format = String(format);
    var text = String(source), at = 0, out = "", shift = 0;
    function add(c) { out += shift > 0 ? c.toUpperCase() : shift < 0 ? c.toLowerCase() : c; }
    function take(wanted) {
      while (at < text.length) {
        var c = text.charAt(at++);
        if (wanted.test(c)) { add(c); return; }
      }
    }
    for (var i = 0; i < format.length && out.length < 10000; i++) {
      var f = format.charAt(i);
      if (f === "\\") { if (i + 1 < format.length) out += format.charAt(++i); }
      else if (f === "?") take(/[\s\S]/);
      else if (f === "X") take(/[A-Za-z0-9]/);
      else if (f === "A") take(/[A-Za-z]/);
      else if (f === "9") take(/[0-9]/);
      else if (f === "*") { while (at < text.length) add(text.charAt(at++)); }
      else if (f === ">") shift = 1;
      else if (f === "<") shift = -1;
      else if (f === "=") shift = 0;
      else out += f;
    }
    return out;
  }
  G.util = Object.freeze({ printf: printf, printd: printd, scand: scand, printx: printx, byteToChar: function (n) { return String.fromCharCode(n); } });

  G.color = Object.freeze(color);
  G.display = Object.freeze(display);
  G.border = Object.freeze({ s: "solid", d: "dashed", b: "beveled", i: "inset", u: "underline" });

  /* ---- The event, and Acrobat's AF functions ---- */

  var current = null;
  function number(v) {
    if (typeof v === "number") return v;
    return call("makeNumber", asText(v));
  }
  function complain(message) {
    var e = G.event;
    var target = e.target && e.target.name ? " [ " + e.target.name + " ]" : "";
    G.app.alert(message + target);
    e.rc = false;
  }
  function formatEvent(format) {
    var e = G.event;
    var shown = call("format", format, asText(e.value));
    e.value = shown.text;
    if (current) current.red = !!shown.red;
  }
  function keystroke(format) {
    var e = G.event;
    if (!e.willCommit) {
      if (!call("typing", format, G.AFMergeChange(e))) e.rc = false;
      return;
    }
    var message = call("checkValue", format, { kind: "none" }, asText(e.value));
    if (message !== null) complain(message);
  }
  function numberFormat(nDec, sep, neg, curr, currency, prepend) {
    var negatives = ["minus", "red", "brackets", "red-brackets"];
    return { kind: "number", decimals: Number(nDec) || 0, separators: SEPARATORS[sep] || SEPARATORS[0], negative: negatives[neg] || "minus", currency: String(currency || ""), currencyFirst: !!prepend };
  }
  function percentFormat(nDec, sep) { return { kind: "percent", decimals: Number(nDec) || 0, separators: SEPARATORS[sep] || SEPARATORS[0] }; }
  function pattern(kind, p) { return { kind: kind, pattern: String(p) }; }
  var SPECIALS = ["zip", "zip4", "phone", "ssn"];
  var DATES = ["m/d", "m/d/yy", "mm/dd/yy", "mm/yy", "d-mmm", "d-mmm-yy", "dd-mmm-yy", "yy-mm-dd", "mmm-yy", "mmmm-yy", "mmm d, yyyy", "mmmm d, yyyy", "m/d/yy h:MM tt", "m/d/yy HH:MM"];
  var TIMES = ["HH:MM", "h:MM tt", "HH:MM:ss", "h:MM:ss tt"];

  G.AFNumber_Format = function () { formatEvent(numberFormat.apply(null, arguments)); };
  G.AFNumber_Keystroke = function () { keystroke(numberFormat.apply(null, arguments)); };
  G.AFPercent_Format = function (nDec, sep) { formatEvent(percentFormat(nDec, sep)); };
  G.AFPercent_Keystroke = function (nDec, sep) { keystroke(percentFormat(nDec, sep)); };
  G.AFDate_FormatEx = function (p) { formatEvent(pattern("date", p)); };
  G.AFDate_Format = function (n) { formatEvent(pattern("date", DATES[n] || DATES[2])); };
  G.AFDate_KeystrokeEx = function (p) { keystroke(pattern("date", p)); };
  G.AFDate_Keystroke = function (n) { keystroke(pattern("date", DATES[n] || DATES[2])); };
  G.AFTime_FormatEx = function (p) { formatEvent(pattern("time", p)); };
  G.AFTime_Format = function (n) { formatEvent(pattern("time", TIMES[n] || TIMES[0])); };
  G.AFTime_KeystrokeEx = function (p) { keystroke(pattern("time", p)); };
  G.AFTime_Keystroke = function (n) { keystroke(pattern("time", TIMES[n] || TIMES[0])); };
  G.AFSpecial_Format = function (n) { formatEvent({ kind: "special", what: SPECIALS[n] || "zip" }); };
  G.AFSpecial_Keystroke = function (n) { keystroke({ kind: "special", what: SPECIALS[n] || "zip" }); };
  G.AFRange_Validate = function (hasMin, min, hasMax, max) {
    var e = G.event;
    var message = call("checkValue", { kind: "none" }, { kind: "range", min: hasMin ? Number(min) : null, max: hasMax ? Number(max) : null }, asText(e.value));
    if (message !== null) complain(message);
  };
  G.AFSimple_Calculate = function (op, names) {
    var list = typeof names === "string" ? names.split(",").map(function (n) { return n.trim(); }) : Array.prototype.map.call(names, String);
    var result = call("simple", String(op), list.filter(Boolean));
    if (result !== null) G.event.value = result;
  };
  G.AFSimple = function (op, a, b) {
    a = number(a); b = number(b);
    return op === "SUM" ? a + b : op === "PRD" ? a * b : op === "AVG" ? (a + b) / 2 : op === "MIN" ? Math.min(a, b) : Math.max(a, b);
  };
  G.AFMakeNumber = number;
  G.AFExtractNums = function (s) { var m = String(s).match(/\d+/g); return m || null; };
  G.AFMergeChange = function (e) {
    e = e || G.event;
    var value = asText(e.value);
    if (e.willCommit) return value;
    var from = e.selStart >= 0 ? e.selStart : value.length;
    var to = e.selEnd >= 0 ? e.selEnd : value.length;
    return value.slice(0, from) + asText(e.change) + value.slice(to);
  };

  return {
    begin: function (json) {
      var d = parse(json);
      var e = {
        name: d.name, type: d.type, value: d.value, change: d.change || "", changeEx: d.change || "", rc: true, willCommit: d.willCommit,
        selStart: d.selStart === undefined ? -1 : d.selStart, selEnd: d.selEnd === undefined ? -1 : d.selEnd,
        commitKey: d.willCommit ? 2 : 0, modifier: false, shift: false, keyDown: d.willCommit === false, fieldFull: false,
        targetName: d.target || "", target: d.target ? getField(d.target) || { name: d.target } : G, source: d.source ? getField(d.source) : undefined
      };
      current = { event: e, red: false };
      G.event = e;
      return "";
    },
    end: function () {
      if (!current) return "{}";
      var e = current.event;
      return stringify({ rc: e.rc !== false, value: asText(e.value), red: current.red, change: asText(e.change), selStart: Number(e.selStart), selEnd: Number(e.selEnd) });
    },
    snapshot: snapshot,
    restore: restore,
    show: show
  };
})
`;
