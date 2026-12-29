// Counts visits, waitlist signups and App Store taps per link as daily totals: no IP address, no cookie.
// The waitlist keeps the email, the link it came from and the date.
const KEY_HASH = "53b284a87fd3390108b9df60ef69295fe0f934b8842ee659746ac5f3dc82c3bd";
const REVIEW_HASH = "9942ee75848e791ae7cb75a84853f13592db77b1cd8ac5537dd15f79b71449bc";
const LIST_HASH = "95c1897b27a01ebb4384bcd1140a4e23aa64fb15a037d8c5033a01c3b98641a6";
const LIVE_FROM = 2; // the page turns into the download page once the App Store shows this version or newer
const LOOKUP = "https://itunes.apple.com/lookup?id=6767306327&country=us";
const STORE = "https://apps.apple.com/us/app/id6767306327";
const SRC = /^(?:(?:yt|tt|ig|fb)[2-9]?|other)$/;
const NAMES = { yt: "YouTube", tt: "TikTok", ig: "Instagram", fb: "Facebook", other: "Other or direct" };
const TABLE = "CREATE TABLE IF NOT EXISTS clicks (day TEXT NOT NULL, src TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, src, kind))";
const LIST = "CREATE TABLE IF NOT EXISTS waitlist (email TEXT PRIMARY KEY, src TEXT NOT NULL, day TEXT NOT NULL)";
const CLAIMS = "CREATE TABLE IF NOT EXISTS claims (email TEXT NOT NULL, device TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (email, device))";
const TRIES = "CREATE TABLE IF NOT EXISTS tries (k TEXT PRIMARY KEY, day TEXT NOT NULL, n INTEGER NOT NULL)";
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

// The thank-you email goes out through a small script in the nTuned Gmail (its address is flags "mailer"; nothing is sent
// without it). No password: the script asks /api/thank-ok first, which says yes once, and only for an address we just queued.
const THANKS = "CREATE TABLE IF NOT EXISTS thanks (email TEXT PRIMARY KEY, sent INTEGER NOT NULL DEFAULT 0)";
async function thank(env) {
  await env.DB.prepare(FLAGS).run(); await env.DB.prepare(THANKS).run();
  const url = (await env.DB.prepare("SELECT value FROM flags WHERE name='mailer'").all()).results[0]?.value;
  if (!url) return;
  const todo = (await env.DB.prepare("SELECT email FROM waitlist WHERE email NOT IN (SELECT email FROM thanks) ORDER BY rowid LIMIT 5").all()).results;
  for (const { email } of todo) {
    // queued first, so two signups at once can't send it twice
    if (!(await env.DB.prepare("INSERT INTO thanks (email) VALUES (?1) ON CONFLICT (email) DO NOTHING RETURNING email").bind(email).all()).results.length) continue;
    let ok = false;
    try { ok = (await (await fetch(url, { method: "POST", body: JSON.stringify({ to: email }) })).text()) === "ok"; } catch (e) {}
    if (!ok) { await env.DB.prepare("DELETE FROM thanks WHERE email=?1").bind(email).run(); return; } // tried again next signup
  }
}
async function thankOk(request, env) {
  let email = ""; try { email = String(JSON.parse((await request.text()).slice(0, 500)).email || ""); } catch (e) {}
  await env.DB.prepare(THANKS).run();
  const { results } = await env.DB.prepare("UPDATE thanks SET sent=1 WHERE email=?1 AND sent=0 RETURNING email").bind(email).all();
  return new Response(results.length ? "yes" : "no", { headers: { "cache-control": "no-store" } });
}

async function join(request, env, ctx, url) {
  const b = await form(request, url);
  if (typeof b === "number") return no(b);
  if (b.website) return no(204); // hidden field, only bots fill it in
  if (await isLive(env, ctx)) return no(410); // the waitlist closes once the app is out
  const src = SRC.test(b.src) ? b.src : "other";
  await env.DB.prepare(LIST).run();
  // at most 10 signups an hour from one network, so the form can't be used to mail strangers
  await env.DB.prepare(TRIES).run();
  const k = "join " + await sha(day() + new Date().toISOString().slice(11, 13) + request.headers.get("cf-connecting-ip"));
  const { results: n } = await env.DB.prepare("INSERT INTO tries (k, day, n) VALUES (?1, ?2, 1) ON CONFLICT (k) DO UPDATE SET n = n + 1 RETURNING n").bind(k, day()).all();
  await env.DB.prepare("DELETE FROM tries WHERE day<?1").bind(day()).run();
  if (n[0].n > 10) return no(429);
  const { results } = await env.DB.prepare("INSERT INTO waitlist (email, src, day) VALUES (?1, ?2, ?3) ON CONFLICT (email) DO NOTHING RETURNING src").bind(b.email, src, day()).all();
  if (results.length) { await count(env, src, "join"); ctx.waitUntil(thank(env).catch(() => {})); }
  return no(204); // same answer for a repeat
}

// Each person's private download link is /w/<pass>. The pass is made from their email and a secret kept in the database.
async function secret(env) {
  await env.DB.prepare(FLAGS).run();
  await env.DB.prepare("INSERT INTO flags (name, value) VALUES ('pass secret', ?1) ON CONFLICT (name) DO NOTHING").bind(crypto.randomUUID() + crypto.randomUUID()).run();
  return (await env.DB.prepare("SELECT value FROM flags WHERE name='pass secret'").all()).results[0].value;
}
const passFor = async (s, email) => (await sha(s + email)).slice(0, 24);
async function emailFor(env, pass) {
  const s = await secret(env);
  for (const r of (await env.DB.prepare("SELECT email FROM waitlist").all()).results) if (await passFor(s, r.email) === pass) return r.email;
  return "";
}

// The app asks: is this email on the waitlist? Each email works on one phone only, so it can't be shared.
// Wrong guesses are limited, so nobody can fish for who is on the list.
const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
async function check(request, env) {
  const json = (o, status = 200) => Response.json(o, { status, headers: { "cache-control": "no-store" } });
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  const text = await request.text();
  let b; try { b = JSON.parse(text.slice(0, 1000)); } catch (e) { return json({ error: "bad request" }, 400); }
  let email = String(b?.email || "").trim().toLowerCase(); const code = String(b?.code || ""), device = String(b?.device || "");
  if ((!email && !/^[A-Za-z0-9_-]{8,128}$/.test(code)) || email.length > 254 || !/^[A-Za-z0-9-]{8,64}$/.test(device)) return json({ error: "bad request" }, 400);
  if (email && await sha(email) === REVIEW_HASH) return json({ on: true }); // Apple's reviewer and our own tests
  for (const t of [LIST, FLAGS, CLAIMS, TRIES]) await env.DB.prepare(t).run();
  // Tries are counted under a scrambled address whose key changes every day. Yesterday's are deleted.
  const today = day(), hour = new Date().toISOString().slice(11, 13);
  await env.DB.prepare("INSERT INTO flags (name, value) VALUES (?1, ?2) ON CONFLICT (name) DO NOTHING").bind("salt " + today, crypto.randomUUID()).run();
  const salt = (await env.DB.prepare("SELECT value FROM flags WHERE name=?1").bind("salt " + today).all()).results[0].value;
  const keys = [[await sha(salt + "ip" + request.headers.get("cf-connecting-ip")) + hour, 30], [await sha(salt + "device" + device), 10]];
  for (const [k, max] of keys)
    if (((await env.DB.prepare("SELECT n FROM tries WHERE k=?1").bind(k).all()).results[0]?.n || 0) >= max) return json({ error: "too many tries" }, 429);
  const miss = async (o) => {
    for (const [k] of keys) await env.DB.prepare("INSERT INTO tries (k, day, n) VALUES (?1, ?2, 1) ON CONFLICT (k) DO UPDATE SET n = n + 1").bind(k, today).run();
    await env.DB.prepare("DELETE FROM tries WHERE day<?1").bind(today).run();
    await env.DB.prepare("DELETE FROM flags WHERE name LIKE 'salt %' AND name<?1").bind("salt " + today).run();
    return json(o);
  };
  if (!email) email = await emailFor(env, code); // came from their own link in the launch email
  if (!email || !(await env.DB.prepare("SELECT 1 FROM waitlist WHERE email=?1").bind(email).all()).results.length) return miss({ on: false });
  await env.DB.prepare("INSERT INTO claims (email, device, day) SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM claims WHERE email=?1) ON CONFLICT (email, device) DO NOTHING").bind(email, device, today).run();
  const mine = (await env.DB.prepare("SELECT 1 FROM claims WHERE email=?1 AND device=?2").bind(email, device).all()).results.length;
  return mine ? json({ on: true }) : miss({ on: false, used: true });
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
  const s = url.searchParams.has("csv") ? await secret(env) : "";
  if (s) return new Response("email,from,date,link\n" + (await Promise.all(results.map(async (r) => `${r.email},${label(r.src)},${r.day},${url.origin}/w/${await passFor(s, r.email)}`))).join("\n") + "\n",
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
    if (url.pathname === "/api/thank-ok" && request.method === "POST") return thankOk(request, env);
    if (url.pathname === "/api/waitlist-check") return check(request, env);
    if (url.pathname.startsWith("/numbers/")) return numbers(env, url);
    if (url.pathname.startsWith("/w/")) {
      const r = await env.ASSETS.fetch(new Request(new URL("/get", url), { headers: request.headers }));
      return new Response(r.body, { status: r.status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex" } });
    }
    if (url.pathname.startsWith("/waitlist/")) return waitlist(env, url);
    if (url.pathname === "/" || /^\/(?:yt|tt|ig|fb)[2-9]?\/?$/i.test(url.pathname)) return home(request, env, ctx, url);
    return env.ASSETS.fetch(request);
  }
};
