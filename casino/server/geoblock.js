"use strict";
/* Country blocking by IP address.
 *
 * Address ranges come from APNIC's daily delegation file (the registry that hands out
 * Australian IP addresses), downloaded at start-up and refreshed every 12 hours. No
 * package or API key needed.
 *
 * Every address in X-Forwarded-For is checked, plus the connecting socket. A visitor can
 * add fake addresses to that header but can't remove the real one the proxies append,
 * so checking all of them can only ever block more, never less.
 *
 * Until the list has loaded (or if it can't be fetched), the API answers 503 so nobody
 * can sign up, log in, deposit or play while the check isn't working. Pages still load.
 */
const https = require("https");

const BLOCKED = ["AU"]; // APNIC covers Asia-Pacific countries only
const SOURCE = process.env.GEO_SOURCE_URL || "https://ftp.apnic.net/stats/apnic/delegated-apnic-latest";
const REFRESH_MS = 12 * 3600e3;
const RETRY_MS = 5 * 60e3;

let v4 = null; // sorted [[start, end], ...] as numbers
let v6 = null; // sorted [[start, end], ...] as BigInt
let loadedAt = 0;

function ip4ToNum(ip) {
  const p = ip.split(".");
  if (p.length !== 4) return null;
  let n = 0;
  for (const s of p) {
    if (!/^\d{1,3}$/.test(s)) return null;
    const v = Number(s);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function ip6ToBig(ip) {
  ip = ip.split("%")[0];
  if (!ip.includes(":")) return null;
  let head = ip, tail = "";
  const dbl = ip.indexOf("::");
  if (dbl !== -1) { head = ip.slice(0, dbl); tail = ip.slice(dbl + 2); if (tail.includes("::")) return null; }
  const parts = (s) => (s ? s.split(":") : []);
  let h = parts(head), t = parts(tail);
  // Embedded IPv4 at the end, e.g. ::ffff:1.2.3.4
  const last = (t.length ? t : h);
  if (last.length && last[last.length - 1].includes(".")) {
    const n = ip4ToNum(last.pop());
    if (n === null) return null;
    last.push((Math.floor(n / 65536)).toString(16), (n % 65536).toString(16));
  }
  const fill = 8 - h.length - t.length;
  if (dbl === -1 ? fill !== 0 : fill < 1) return null;
  const groups = [...h, ...Array(dbl === -1 ? 0 : fill).fill("0"), ...t];
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    n = (n << 16n) + BigInt(parseInt(g, 16));
  }
  return n;
}

/* Parse the delegation file into merged, sorted ranges for the blocked countries. */
function parse(text) {
  const a4 = [], a6 = [];
  for (const line of text.split("\n")) {
    const f = line.split("|");
    if (f.length < 7 || !BLOCKED.includes(f[1]) || (f[6] !== "allocated" && f[6] !== "assigned")) continue;
    if (f[2] === "ipv4") {
      const s = ip4ToNum(f[3]), c = Number(f[4]);
      if (s !== null && c > 0) a4.push([s, s + c - 1]);
    } else if (f[2] === "ipv6") {
      const s = ip6ToBig(f[3]), len = Number(f[4]);
      if (s !== null && len >= 0 && len <= 128) a6.push([s, s + (1n << BigInt(128 - len)) - 1n]);
    }
  }
  const merge = (arr) => {
    arr.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
    const out = [];
    for (const r of arr) {
      const prev = out[out.length - 1];
      if (prev && r[0] <= prev[1] + (typeof r[0] === "bigint" ? 1n : 1)) { if (r[1] > prev[1]) prev[1] = r[1]; }
      else out.push([r[0], r[1]]);
    }
    return out;
  };
  return { v4: merge(a4), v6: merge(a6) };
}

function inRanges(arr, n) {
  let lo = 0, hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (n < arr[mid][0]) hi = mid - 1;
    else if (n > arr[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

function isBlockedIp(ip) {
  if (!ip || !v4) return false;
  ip = ip.trim().replace(/^\[|\]$/g, "");
  const m = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (m) ip = m[1];
  if (ip.includes(":")) { const n = ip6ToBig(ip); return n !== null && inRanges(v6, n); }
  const n = ip4ToNum(ip);
  return n !== null && inRanges(v4, n);
}

/* All addresses a request could have come from. */
function ipsOf(req) {
  const list = (req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const h of ["true-client-ip", "x-real-ip"]) if (req.headers[h]) list.push(String(req.headers[h]).trim());
  if (req.socket && req.socket.remoteAddress) list.push(req.socket.remoteAddress);
  return list;
}

/* "blocked", "allowed" or "unknown" (list not loaded yet). */
function check(req) {
  const cf = String(req.headers["cf-ipcountry"] || "").toUpperCase();
  if (BLOCKED.includes(cf)) return "blocked"; // a header can only add a block, never lift one
  if (!v4) return "unknown";
  return ipsOf(req).some(isBlockedIp) ? "blocked" : "allowed";
}

function download(url, redirects = 3) {
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 60e3 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(download(new URL(res.headers.location, url).toString(), redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      res.on("error", reject);
    }).on("timeout", function () { this.destroy(new Error("timeout")); }).on("error", reject);
  });
}

async function refresh() {
  try {
    const r = parse(await download(SOURCE));
    if (r.v4.length < 100) throw new Error(`only ${r.v4.length} IPv4 ranges found`);
    v4 = r.v4; v6 = r.v6; loadedAt = Date.now();
    console.log(`Geo-block: loaded ${v4.length} IPv4 and ${v6.length} IPv6 ranges for ${BLOCKED.join(", ")}`);
    setTimeout(refresh, REFRESH_MS).unref();
  } catch (e) {
    console.error(`Geo-block: couldn't load ranges (${e.message}); ${v4 ? "keeping the previous list" : "API stays closed"}, retrying in 5 minutes`);
    setTimeout(refresh, RETRY_MS).unref();
  }
}

const BLOCK_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Not available in your region</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1117;color:#e6edf3;font:16px/1.5 system-ui,sans-serif;padding:24px;text-align:center}main{max-width:440px}h1{font-size:22px;margin:0 0 12px}p{color:#9da7b3;margin:0}</style></head>
<body><main><h1>CareQuay isn't available in your region</h1><p>Online casino games can't be offered to people in Australia, so this site is blocked there.</p></main></body></html>`;

module.exports = { refresh, check, BLOCK_PAGE, _test: { parse, ip4ToNum, ip6ToBig, set: (r) => { v4 = r.v4; v6 = r.v6; }, isBlockedIp, ipsOf } };
