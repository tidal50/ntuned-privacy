// Counts visits, waitlist signups and App Store taps per link as daily totals: no IP address, no cookie.
// The waitlist keeps the email, the link it came from and the date.
const KEY_HASH = "53b284a87fd3390108b9df60ef69295fe0f934b8842ee659746ac5f3dc82c3bd";
const LIST_HASH = "95c1897b27a01ebb4384bcd1140a4e23aa64fb15a037d8c5033a01c3b98641a6";
const LIVE_FROM = 2; // the page turns into the download page once the App Store shows this version or newer
const LOOKUP = "https://itunes.apple.com/lookup?id=6767306327&country=us";
const STORE = "https://apps.apple.com/us/app/id6767306327";
const SRC = /^(?:(?:yt|tt|ig|fb)[2-9]?|other)$/;
const NAMES = { yt: "YouTube", tt: "TikTok", ig: "Instagram", fb: "Facebook", other: "Other or direct" };
const TABLE = "CREATE TABLE IF NOT EXISTS clicks (day TEXT NOT NULL, src TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, src, kind))";
const LIST = "CREATE TABLE IF NOT EXISTS waitlist (email TEXT PRIMARY KEY, src TEXT NOT NULL, day TEXT NOT NULL)";
const CODES = "CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, email TEXT UNIQUE)";
const FLAGS = "CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, value TEXT NOT NULL)";
const day = (back = 0) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(Date.now() - back * 864e5));
const label = (s) => s === "other" ? NAMES.other : NAMES[s.slice(0, 2)] + (s[2] ? " " + s[2] : "");

async function count(env, src, kind) {
  const add = () => env.DB.prepare("INSERT INTO clicks (day, src, kind, n) VALUES (?1, ?2, ?3, 1) ON CONFLICT (day, src, kind) DO UPDATE SET n = n + 1").bind(day(), src, kind).run();
  try { await add(); } catch (e) { await env.DB.prepare(TABLE).run(); await add(); }
}

const no = (status) => new Response(null, { status });
// Reads the form's JSON. Returns an error status, or the body with a checked, lowercase email.
async function form(request, url) {
  if (request.method !== "POST") return 405;
  if (request.headers.get("origin") !== url.origin) return 403;
  const text = await request.text();
  if (text.length > 1000) return 400;
  let b; try { b = JSON.parse(text); } catch (e) { return 400; }
  if (!b || typeof b !== "object") return 400;
  const email = String(b.email || "").trim().toLowerCase();
  if (email.length > 254 || !/^[a-z0-9][a-z0-9._%+'-]{0,63}@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(email)) return 400;
  return { ...b, email };
}

async function join(request, env, ctx, url) {
  const b = await form(request, url);
  if (typeof b === "number") return no(b);
  if (b.website) return no(204); // hidden field, only bots fill it in
  if (await isLive(env, ctx)) return no(410); // the waitlist, and its discount, close once the app is out
  const src = SRC.test(b.src) ? b.src : "other";
  await env.DB.prepare(LIST).run();
  const { results } = await env.DB.prepare("INSERT INTO waitlist (email, src, day) VALUES (?1, ?2, ?3) ON CONFLICT (email) DO NOTHING RETURNING src").bind(b.email, src, day()).all();
  if (results.length) await count(env, src, "join");
  return no(204); // same answer for a repeat
}

// Gives each waitlist email one Apple one-time code, and the same code if they come back.
async function claim(request, env, url) {
  const b = await form(request, url);
  if (typeof b === "number") return no(b);
  await env.DB.prepare(LIST).run(); await env.DB.prepare(CODES).run();
  if (!(await env.DB.prepare("SELECT 1 FROM codes LIMIT 1").all()).results.length) return no(425); // not open yet
  if (!(await env.DB.prepare("SELECT 1 FROM waitlist WHERE email=?1").bind(b.email).all()).results.length) return no(404);
  await env.DB.prepare("UPDATE codes SET email=?1 WHERE code=(SELECT code FROM codes WHERE email IS NULL LIMIT 1) AND NOT EXISTS (SELECT 1 FROM codes WHERE email=?1)").bind(b.email).run();
  const { results } = await env.DB.prepare("SELECT code FROM codes WHERE email=?1").bind(b.email).all();
  if (!results.length) return no(503); // out of codes
  return Response.json({ url: "https://apps.apple.com/redeem?ctx=offercodes&id=6767306327&code=" + encodeURIComponent(results[0].code) }, { headers: { "cache-control": "no-store" } });
}

// Is 2.0 in the App Store? Asked at most every 10 minutes, in the background. Once yes, it's saved and stays yes.
let live = null, asked = 0, note = "not asked yet";
async function ask(env) {
  try {
    const get = (u) => fetch(u, { signal: AbortSignal.timeout(6000), headers: { "user-agent": "nTuned-link-page/1.0" }, cf: { cacheTtl: 300 } });
    const r = await get(LOOKUP);
    let v = r.ok ? (await r.json()).results?.[0]?.version : null, s = r.status;
    if (!v) { const p = await get(STORE); s += ", page " + p.status; if (p.ok) v = (await p.text()).match(/"Version (\d+(?:\.\d+)*)"/)?.[1]; }
    note = v ? "App Store shows " + v : "App Store check failed (" + s + ")";
    if (v && parseInt(v, 10) >= LIVE_FROM) {
      await env.DB.prepare("INSERT INTO flags (name, value) VALUES ('live', ?1) ON CONFLICT (name) DO NOTHING").bind(v).run();
      live = true;
    }
  } catch (e) { note = "App Store check failed"; }
}
async function isLive(env, ctx) {
  if (live === true) return true;
  if (Date.now() - asked > 6e5) {
    asked = Date.now();
    await env.DB.prepare(FLAGS).run();
    live = (await env.DB.prepare("SELECT value FROM flags WHERE name='live'").all()).results.length > 0;
    if (!live) ctx.waitUntil(ask(env));
  }
  return live === true;
}
async function home(request, env, ctx, url) {
  let on = false;
  try { on = await isLive(env, ctx); } catch (e) {}
  const r = await env.ASSETS.fetch(new Request(new URL(on ? "/download" : "/", url), { headers: request.headers }));
  const h = new Headers(r.headers); h.set("cache-control", "no-cache"); h.delete("etag");
  return new Response(r.body, { status: r.status, headers: h });
}

const PRIVATE = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex" };
const CSS = `@font-face{font-family:Hanken;src:url(/hanken-500.woff2) format("woff2");font-weight:400 500}@font-face{font-family:Hanken;src:url(/hanken-800.woff2) format("woff2");font-weight:700 800}
*{box-sizing:border-box}body{margin:0;color:#140a04;font:500 16px/1.45 Hanken,-apple-system,Arial,sans-serif}header{background:#ff7f1f;padding:28px 20px 24px}
h1{font-size:32px;line-height:1.05;letter-spacing:-.03em;margin:0}main,header>div{max-width:760px;margin:0 auto}main{padding:20px}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{padding:12px 4px;text-align:right;border-bottom:1px solid #eadfd6}
tr>:first-child{text-align:left}thead th{font-weight:500;font-size:13px;color:#6b5d52;padding:4px}small{display:block;font-weight:500;color:#6b5d52;font-size:13px}
thead tr:first-child th{text-align:center;color:#140a04}tfoot *{font-weight:800;border:0}p{color:#6b5d52;font-size:15px;margin:18px 0 0}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
async function keyOk(url, hash) {
  const sum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url.pathname.split("/")[2] || ""));
  return [...new Uint8Array(sum)].map((b) => b.toString(16).padStart(2, "0")).join("") === hash;
}

async function waitlist(env, url) {
  if (!(await keyOk(url, LIST_HASH))) return new Response("Not found", { status: 404 });
  await env.DB.prepare(LIST).run();
  const { results } = await env.DB.prepare("SELECT email, src, day FROM waitlist ORDER BY rowid DESC").all();
  if (url.searchParams.has("csv")) return new Response("email,from,date\n" + results.map((r) => `${r.email},${label(r.src)},${r.day}`).join("\n") + "\n",
    { headers: { ...PRIVATE, "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="ntuned-waitlist.csv"' } });
  const n = results.length;
  const rows = results.map((r) => `<tr><th scope="row">${esc(r.email)}<small>${label(r.src)}</small></th><td>${esc(r.day.slice(5).replace("-", "/"))}</td></tr>`).join("");
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>nTuned waitlist</title><link rel="icon" href="/icon.png"><style>${CSS}
.do{display:flex;gap:10px;margin:0 0 12px}.do>*{flex:1;font:700 16px Hanken,Arial,sans-serif;text-align:center;text-decoration:none;color:#fff;background:#140a04;border:0;border-radius:12px;padding:14px;cursor:pointer}th{overflow-wrap:anywhere}td{white-space:nowrap}</style></head>
<body><header><div><h1>${n} ${n === 1 ? "person" : "people"} on the waitlist</h1></div></header><main>
${n ? `<div class="do"><button id="c">Copy all emails</button><a href="?csv">Download list</a></div><table><tbody>${rows}</tbody></table>
<script>document.getElementById("c").onclick=function(){var b=this,t=[].map.call(document.querySelectorAll("th"),function(x){return x.firstChild.data}).join(", ");navigator.clipboard.writeText(t).then(function(){b.textContent="Copied"})}</script>` : "<p>Nobody yet. New signups show up here right away.</p>"}
<p>Keep this link private. It shows people's emails.</p></main></body></html>`, { headers: PRIVATE });
}

async function hit(request, env, url) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const src = url.searchParams.get("s") || "", kind = url.searchParams.get("k") || "";
  const ua = request.headers.get("user-agent") || "";
  const ok = SRC.test(src) && (kind === "visit" || kind === "tap") &&
    request.headers.get("origin") === url.origin && !/bot|crawl|spider|preview|headless|lighthouse/i.test(ua);
  if (ok) await count(env, src, kind);
  return new Response(null, { status: 204 });
}

async function numbers(env, url) {
  if (!(await keyOk(url, KEY_HASH))) return new Response("Not found", { status: 404 });
  await env.DB.prepare(TABLE).run();
  if (Date.now() - asked > 6e4 && live !== true) { asked = Date.now(); await env.DB.prepare(FLAGS).run(); await ask(env); }
  const cols = [["d", "day=?1"], ["w", "day>=?2"], ["a", "1"]].flatMap(([p, when]) => ["visit", "join", "tap"].map((k) => [p + k, `SUM(CASE WHEN kind='${k}' AND ${when} THEN n ELSE 0 END) ${p}${k}`]));
  const { results } = await env.DB.prepare("SELECT src, " + cols.map((c) => c[1]).join(", ") + " FROM clicks GROUP BY src").bind(day(), day(6)).all();
  const keys = cols.map((c) => c[0]), by = Object.fromEntries(results.map((r) => [r.src, r]));
  for (const s of ["yt", "tt", "ig"]) by[s] ||= { src: s, ...Object.fromEntries(keys.map((k) => [k, 0])) };
  const rows = Object.values(by).sort((a, b) => b.avisit - a.avisit || a.src.localeCompare(b.src));
  const total = Object.fromEntries(keys.map((k) => [k, rows.reduce((n, r) => n + r[k], 0)]));
  const cells = (r) => keys.map((k) => `<td${k[0] === "w" ? ' class="w"' : ""}>${r[k]}</td>`).join("");
  const body = rows.map((r) => `<tr><th scope="row">${label(r.src)}${r.src === "other" ? "" : `<small>/${r.src}</small>`}</th>${cells(r)}</tr>`).join("");
  const sub = (c) => ["Visits", "Joins", "Taps"].map((x) => `<th${c}>${x}</th>`).join("");
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>nTuned link numbers</title><link rel="icon" href="/icon.png"><style>${CSS}
td:nth-child(3n+2),thead tr:first-child th+th{border-left:1px solid #eadfd6}@media(max-width:600px){.w{display:none}}</style></head><body><header><div><h1>Where people come from</h1></div></header><main><table>
<thead><tr><th></th><th colspan="3">Today</th><th colspan="3" class="w">7 days</th><th colspan="3">All time</th></tr>
<tr><th></th>${sub("")}${sub(' class="w"')}${sub("")}</tr></thead><tbody>${body}</tbody><tfoot><tr><th scope="row">Total</th>${cells(total)}</tr></tfoot></table>
<p>Visits are people opening the page. Joins are waitlist signups. Taps are people pressing the App Store button. Days are Central time.</p>
<p>The page shows the ${live === true ? "download button" : "waitlist, and switches to the download button when 2.0 is in the App Store"}. ${esc(live === true ? "" : note + ".")}</p>
<p>Downloads are counted by Apple: App Store Connect, nTuned, Analytics, Campaigns.</p></main></body></html>`, { headers: PRIVATE });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/hit") return hit(request, env, url);
    if (url.pathname === "/join") return join(request, env, ctx, url);
    if (url.pathname === "/claim" && request.method === "POST") return claim(request, env, url);
    if (url.pathname.startsWith("/numbers/")) return numbers(env, url);
    if (url.pathname.startsWith("/waitlist/")) return waitlist(env, url);
    if (url.pathname === "/" || /^\/(?:yt|tt|ig|fb)[2-9]?\/?$/i.test(url.pathname)) return home(request, env, ctx, url);
    return env.ASSETS.fetch(request);
  }
};
