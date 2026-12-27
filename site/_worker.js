// Counts visits and App Store taps per link. Saves daily totals only: no IP address, no cookie, nothing about the person.
const KEY_HASH = "53b284a87fd3390108b9df60ef69295fe0f934b8842ee659746ac5f3dc82c3bd";
const SRC = /^(?:(?:yt|tt|ig|fb)[2-9]?|other)$/;
const NAMES = { yt: "YouTube", tt: "TikTok", ig: "Instagram", fb: "Facebook", other: "Other or direct" };
const TABLE = "CREATE TABLE IF NOT EXISTS clicks (day TEXT NOT NULL, src TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, src, kind))";
const day = (back = 0) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(Date.now() - back * 864e5));
const label = (s) => s === "other" ? NAMES.other : NAMES[s.slice(0, 2)] + (s[2] ? " " + s[2] : "");

async function hit(request, env, url) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const src = url.searchParams.get("s") || "", kind = url.searchParams.get("k") || "";
  const ua = request.headers.get("user-agent") || "";
  const ok = SRC.test(src) && (kind === "visit" || kind === "tap") &&
    request.headers.get("origin") === url.origin && !/bot|crawl|spider|preview|headless|lighthouse/i.test(ua);
  if (ok) {
    const add = () => env.DB.prepare("INSERT INTO clicks (day, src, kind, n) VALUES (?1, ?2, ?3, 1) ON CONFLICT (day, src, kind) DO UPDATE SET n = n + 1").bind(day(), src, kind).run();
    try { await add(); } catch (e) { await env.DB.prepare(TABLE).run(); await add(); }
  }
  return new Response(null, { status: 204 });
}

async function numbers(env, url) {
  const key = url.pathname.split("/")[2] || "";
  const sum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  if ([...new Uint8Array(sum)].map((b) => b.toString(16).padStart(2, "0")).join("") !== KEY_HASH) return new Response("Not found", { status: 404 });
  await env.DB.prepare(TABLE).run();
  const { results } = await env.DB.prepare(
    "SELECT src, SUM(CASE WHEN kind='visit' AND day=?1 THEN n ELSE 0 END) v1, SUM(CASE WHEN kind='tap' AND day=?1 THEN n ELSE 0 END) t1," +
    " SUM(CASE WHEN kind='visit' AND day>=?2 THEN n ELSE 0 END) v7, SUM(CASE WHEN kind='tap' AND day>=?2 THEN n ELSE 0 END) t7," +
    " SUM(CASE WHEN kind='visit' THEN n ELSE 0 END) v, SUM(CASE WHEN kind='tap' THEN n ELSE 0 END) t FROM clicks GROUP BY src").bind(day(), day(6)).all();
  const by = Object.fromEntries(results.map((r) => [r.src, r]));
  for (const s of ["yt", "tt", "ig"]) by[s] ||= { src: s, v1: 0, t1: 0, v7: 0, t7: 0, v: 0, t: 0 };
  const rows = Object.values(by).sort((a, b) => b.v - a.v || a.src.localeCompare(b.src));
  const total = rows.reduce((a, r) => { for (const k of ["v1", "t1", "v7", "t7", "v", "t"]) a[k] = (a[k] || 0) + r[k]; return a; }, {});
  const cells = (r) => ["v1", "t1", "v7", "t7", "v", "t"].map((k) => `<td>${r[k]}</td>`).join("");
  const body = rows.map((r) => `<tr><th scope="row">${label(r.src)}${r.src === "other" ? "" : `<small>/${r.src}</small>`}</th>${cells(r)}</tr>`).join("");
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>nTuned link numbers</title><link rel="icon" href="/icon.png"><style>
@font-face{font-family:Hanken;src:url(/hanken-500.woff2) format("woff2");font-weight:400 500}@font-face{font-family:Hanken;src:url(/hanken-800.woff2) format("woff2");font-weight:700 800}
*{box-sizing:border-box}body{margin:0;color:#140a04;font:500 16px/1.45 Hanken,-apple-system,Arial,sans-serif}header{background:#ff7f1f;padding:28px 20px 24px}
h1{font-size:32px;line-height:1.05;letter-spacing:-.03em;margin:0}main,header>div{max-width:720px;margin:0 auto}main{padding:20px}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{padding:12px 4px;text-align:right;border-bottom:1px solid #eadfd6}
tr>:first-child{text-align:left}thead th{font-weight:500;font-size:13px;color:#6b5d52;padding:4px}small{display:block;font-weight:500;color:#6b5d52;font-size:13px}
td:nth-child(even),thead tr:first-child th+th{border-left:1px solid #eadfd6}thead tr:first-child th{text-align:center;color:#140a04}tfoot *{font-weight:800;border:0}p{color:#6b5d52;font-size:15px;margin:18px 0 0}
</style></head><body><header><div><h1>Where people come from</h1></div></header><main><table>
<thead><tr><th></th><th colspan="2">Today</th><th colspan="2">7 days</th><th colspan="2">All time</th></tr>
<tr><th></th>${"<th>Visits</th><th>Taps</th>".repeat(3)}</tr></thead><tbody>${body}</tbody><tfoot><tr><th scope="row">Total</th>${cells(total)}</tr></tfoot></table>
<p>Visits are people opening the page. Taps are people pressing the App Store button. Days are Central time.</p>
<p>Downloads are counted by Apple: App Store Connect, nTuned, Analytics, Campaigns.</p></main></body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex" } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/hit") return hit(request, env, url);
    if (url.pathname.startsWith("/numbers")) return numbers(env, url);
    return env.ASSETS.fetch(request);
  }
};
