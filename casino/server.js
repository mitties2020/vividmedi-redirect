"use strict";
/* CareQuay Casino — server. No framework; Node 20+. */
const http = require("http");
const fs = require("fs");
const path = require("path");
const createStore = require("./server/db");
const S = require("./server/support");
const G = require("./server/games");
const T = require("./public/js/shared/tables.js");
const createSports = require("./server/sports");
const createSite = require("./server/site");
const createTelegram = require("./server/telegram");
const createChain = require("./server/chain");
const GEO = require("./server/geoblock");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(__dirname, "public");
const MICRO = 1e6;
const SIGNUP_BONUS = { amount: 0, wager: 20 };
const FUN_START = 1000 * MICRO;
const CASHBACK_RATE = 0.2;
const MIN_WITHDRAW = Number(process.env.MIN_WITHDRAW_USD || 20);
const DAILY_WITHDRAW = Number(process.env.WITHDRAW_DAILY_MAX_USD || 10000); // per rolling 24 hours
async function withdrawnLast24h(userId) {
  const since = Date.now() - 86400e3;
  return (await store.withdrawals(userId)).filter((w) => w.status !== "rejected" && new Date(w.created_at).getTime() > since).reduce((s, w) => s + Number(w.usd), 0);
}
const SESSION_DAYS = 30;
const PROD = process.env.NODE_ENV === "production";
const REQUIRE_CONFIRM = process.env.REQUIRE_EMAIL_CONFIRM === "1"; // off: accounts work straight after sign-up
const store = createStore();
const SP = createSports(store);
let SITE = null; // created once currentUser is defined
const TG = createTelegram({ store, SP });

const usd = (micro) => Math.floor(micro / 10000) / 100; // micro → dollars (cents precision, floored)
const usdx = (micro) => micro / MICRO;                    // exact

/* ---------- HTTP helpers ---------- */
class HttpError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra; } }
function send(res, status, body, headers = {}) {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": typeof body === "object" && !Buffer.isBuffer(body) ? "application/json; charset=utf-8" : "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(data);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > 64 * 1024) { reject(new HttpError(413, "Request too large.")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { if (!chunks.length) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new HttpError(400, "Invalid JSON.")); } });
    req.on("error", reject);
  });
}
const cookies = (req) => Object.fromEntries((req.headers.cookie || "").split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf("="); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; }));
const ipOf = (req) => (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "?";
const baseUrl = (req) => process.env.APP_URL || `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`;
function sessionCookie(token, maxAge) {
  return `cq_sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${PROD ? "; Secure" : ""}`;
}

/* ---------- Account helpers (inside a locked transaction) ---------- */
const balField = (mode) => (mode === "real" ? "real_balance" : "fun_balance");
function debitAcct(acct, mode, micro) {
  const f = balField(mode);
  if (acct[f] < micro) throw new HttpError(402, mode === "real" ? "Not enough real balance. Deposit in the Wallet to keep playing." : "Not enough fun balance. Choose Play for fun again to reload $1,000.");
  acct[f] -= micro;
  if (mode === "real") {
    acct.wager_remaining = Math.max(0, acct.wager_remaining - micro);
    acct.bonus_wager_remaining = Math.max(0, acct.bonus_wager_remaining - micro);
  }
}
function creditAcct(acct, mode, micro) { acct[balField(mode)] += micro; }

async function settleCashback(acct, ops) {
  const now = new Date();
  if (!acct.cashback_until) { acct.cashback_until = S.lastBoundary(acct.created_at); }
  let guard = 0;
  while (acct.cashback_until.getTime() + S.WEEK <= now.getTime() && guard++ < 60) {
    const from = acct.cashback_until, to = new Date(from.getTime() + S.WEEK);
    const { bets, wins } = await ops.sumWindow("real", from, to);
    const net = bets - wins;
    if (net > 0) {
      const cb = Math.floor(net * CASHBACK_RATE / 10000) * 10000; // whole cents
      if (cb > 0) { acct.real_balance += cb; await ops.ledger({ mode: "real", type: "cashback", amount: cb, meta: { from: from.toISOString(), to: to.toISOString(), net } }); }
    }
    acct.cashback_until = to;
  }
}
const balances = (acct) => ({ fun: usdx(acct.fun_balance), real: usdx(acct.real_balance), wagerRemaining: usd(acct.wager_remaining), bonusWagerRemaining: usd(acct.bonus_wager_remaining || 0), signupBonusCoin: acct.signup_bonus_coin || null, signupBonusClaimed: !!acct.signup_bonus_claimed });

/* ---------- Auth ---------- */
async function currentUser(req) {
  const tok = cookies(req).cq_sid;
  if (!tok) return null;
  const uid = await store.sessions.get(S.sha(tok));
  return uid ? store.users.byId(uid) : null;
}
SITE = createSite({ store, SP, currentUser: (req) => currentUser(req) });
async function requireUser(req) {
  const u = await currentUser(req);
  if (!u) throw new HttpError(401, "Please log in.");
  return u;
}
function requireAdmin(req) {
  const t = process.env.ADMIN_TOKEN;
  if (!t || t.length < 16 || req.headers["x-admin-token"] !== t) throw new HttpError(403, "Forbidden.");
}
async function issueToken(user, type, hours) {
  const tok = S.newToken();
  await store.tokens.create(S.sha(tok), user.id, type, new Date(Date.now() + hours * 3600e3));
  return tok;
}
async function sendConfirm(req, user) {
  const tok = await issueToken(user, "confirm", 48);
  const link = `${baseUrl(req)}/api/auth/confirm?token=${tok}`;
  return S.sendMail({ to: user.email, subject: "Confirm your CareQuay Casino account", text: `Confirm your account: ${link}`, html: S.emailLayout("Confirm your email", "Thanks for signing up to CareQuay Casino. Confirm your email address to activate your account.", "Confirm my account", link) });
}

/* ---------- Routes ---------- */
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`), handler });

async function startSession(res, userId) {
  const tok = S.newToken();
  await store.sessions.create(S.sha(tok), userId, new Date(Date.now() + SESSION_DAYS * 86400e3));
  res.setHeader("Set-Cookie", sessionCookie(tok, SESSION_DAYS * 86400));
}

route("POST", "/api/auth/register", async ({ req, res, body }) => {
  if (S.limited(`reg:${ipOf(req)}`, 10, 3600e3)) throw new HttpError(429, "Too many sign-ups from this connection. Try again later.");
  const email = String(body.email || "").trim().toLowerCase();
  if (!S.EMAIL_RE.test(email)) throw new HttpError(400, "Enter a valid email address.");
  const pp = S.passwordProblem(body.password); if (pp) throw new HttpError(400, pp);
  if (body.password !== body.password2) throw new HttpError(400, "Passwords don't match.");
  if (!body.terms) throw new HttpError(400, "Please confirm you're 18 or over and accept the Terms & Conditions.");
  const bonusCoin = String(body.bonusCoin || "BTC").toUpperCase();
  if (SIGNUP_BONUS.amount > 0 && !S.COINS.some((c) => c.sym === bonusCoin)) throw new HttpError(400, "Choose a supported crypto for your signup bonus.");
  let referredBy = null;
  const refCode = cookies(req).cq_ref;
  if (refCode && /^[a-z0-9]{4,16}$/i.test(refCode)) { const ref = await store.users.byRefCode(refCode); if (ref && ref.email !== email) referredBy = ref.id; }
  const user = await store.users.create({ email, passHash: await S.hashPassword(body.password), referredBy, signupBonusCoin: SIGNUP_BONUS.amount > 0 ? bonusCoin : null });
  if (user && SIGNUP_BONUS.amount > 0) await store.tx(user.id, async (acct, ops) => {
    if (acct.signup_bonus_claimed) return;
    const bonus = SIGNUP_BONUS.amount * MICRO;
    acct.real_balance += bonus;
    acct.bonus_wager_remaining += bonus * SIGNUP_BONUS.wager;
    acct.signup_bonus_claimed = true;
    acct.signup_bonus_coin = bonusCoin;
    await ops.ledger({ mode: "real", type: "signup_bonus", amount: bonus, meta: { coin: bonusCoin, wager: SIGNUP_BONUS.wager } });
  });
  if (user && referredBy) res.setHeader("Set-Cookie", `cq_ref=; Path=/; Max-Age=0; SameSite=Lax${PROD ? "; Secure" : ""}`);
  if (user) setImmediate(() => TG.alertAdmin("signups", `🆕 <b>New sign-up</b>\n${TG.esc(email)}${referredBy ? "\n<i>Invited by a referral link</i>" : ""}`).catch(() => {}));
  if (!REQUIRE_CONFIRM) {
    if (!user) throw new HttpError(409, "An account with that email already exists. Log in instead.");
    await store.users.setConfirmed(user.id);
    await startSession(res, user.id);
    return { ok: true, loggedIn: true, signupBonus: user ? SIGNUP_BONUS.amount : 0 };
  }
  let target = user;
  if (!target) {
    const existing = await store.users.byEmail(email);
    if (existing && !existing.confirmed) { await store.users.setPasswordUnconfirmed(existing.id, await S.hashPassword(body.password)); target = existing; }
    else return { ok: true, emailSent: S.emailConfigured() };
  }
  const r = await sendConfirm(req, target).catch((e) => { console.error(e); return { sent: false }; });
  return { ok: true, emailSent: r.sent, signupBonus: user ? SIGNUP_BONUS.amount : 0 };
});

route("GET", "/api/auth/confirm", async ({ url }) => {
  const uid = await store.tokens.take(S.sha(url.searchParams.get("token") || ""), "confirm");
  if (uid) await store.users.setConfirmed(uid);
  return { redirect: `/?confirmed=${uid ? 1 : 0}` };
});

route("POST", "/api/auth/resend", async ({ req, body }) => {
  const email = String(body.email || "").trim().toLowerCase();
  if (S.limited(`resend:${ipOf(req)}`, 5, 3600e3)) throw new HttpError(429, "Too many requests. Try again later.");
  const u = await store.users.byEmail(email);
  if (u && !u.confirmed) await sendConfirm(req, u).catch((e) => console.error(e));
  return { ok: true, emailSent: S.emailConfigured() };
});

route("POST", "/api/auth/login", async ({ req, body, res }) => {
  const email = String(body.email || "").trim().toLowerCase();
  if (S.limited(`login:${ipOf(req)}`, 30, 600e3) || S.limited(`login:${email}`, 10, 600e3)) throw new HttpError(429, "Too many attempts. Wait a few minutes and try again.");
  const u = await store.users.byEmail(email);
  if (!u || !(await S.verifyPassword(String(body.password || ""), u.pass_hash))) throw new HttpError(401, "Email or password is incorrect.");
  if (REQUIRE_CONFIRM && !u.confirmed) throw new HttpError(403, "Please confirm your email first. Check your inbox for the confirmation link.", { unconfirmed: true });
  await startSession(res, u.id);
  return { ok: true };
});

route("POST", "/api/auth/logout", async ({ req, res }) => {
  const tok = cookies(req).cq_sid;
  if (tok) await store.sessions.del(S.sha(tok));
  res.setHeader("Set-Cookie", sessionCookie("", 0));
  return { ok: true };
});

route("POST", "/api/auth/forgot", async ({ req, body }) => {
  const email = String(body.email || "").trim().toLowerCase();
  if (S.limited(`forgot:${ipOf(req)}`, 5, 3600e3)) throw new HttpError(429, "Too many requests. Try again later.");
  const u = await store.users.byEmail(email);
  if (u) {
    const tok = await issueToken(u, "reset", 1);
    const link = `${baseUrl(req)}/?reset=${tok}`;
    await S.sendMail({ to: u.email, subject: "Reset your CareQuay Casino password", text: `Reset your password (link valid for 1 hour): ${link}`, html: S.emailLayout("Reset your password", "We received a request to reset your password. This link is valid for 1 hour.", "Choose a new password", link) }).catch((e) => console.error(e));
  }
  return { ok: true, emailSent: S.emailConfigured() };
});

route("POST", "/api/auth/reset", async ({ body }) => {
  const pp = S.passwordProblem(body.password); if (pp) throw new HttpError(400, pp);
  if (body.password !== body.password2) throw new HttpError(400, "Passwords don't match.");
  const uid = await store.tokens.take(S.sha(body.token || ""), "reset");
  if (!uid) throw new HttpError(400, "This reset link is invalid or has expired. Request a new one.");
  await store.users.setPassword(uid, await S.hashPassword(body.password));
  await store.users.setConfirmed(uid);
  await store.sessions.delForUser(uid);
  return { ok: true };
});

route("GET", "/api/me", async ({ req }) => {
  const u = await requireUser(req);
  return store.tx(u.id, async (acct, ops) => {
    await settleCashback(acct, ops);
    return { email: u.email, ...balances(acct), signupBonusDepositRequired: acct.signup_bonus_claimed && !(await ops.hasCreditedDeposit()), emailConfigured: S.emailConfigured() };
  });
});

/* ---------- Live support chat (site widget <-> owner's Telegram) ---------- */
const SUP_CONV = /^g:[A-Za-z0-9_-]{20,48}$/;
async function supportConv(req, body) {
  const u = await currentUser(req);
  if (u) return { conv: `u:${u.id}`, user: u };
  const c = String((body && body.conv) || "");
  return { conv: SUP_CONV.test(c) ? c : null, user: null };
}
const supOut = (rows) => rows.map((m) => ({ id: m.id, from: m.sender, text: m.body, at: m.at }));
route("POST", "/api/support/send", async ({ req, body }) => {
  const text = String(body.text || "").replace(/\s+$/g, "").trim().slice(0, 1000);
  if (!text) throw new HttpError(400, "Type a message first.");
  let { conv, user } = await supportConv(req, body);
  if (!conv) conv = "g:" + S.newToken().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  if (S.limited(`sup:${conv}`, 15, 600e3) || S.limited(`supip:${ipOf(req)}`, 40, 600e3)) throw new HttpError(429, "You're sending messages too quickly — please wait a minute.");
  const first = !(await store.support.list(conv, 0)).length;
  await store.support.add(conv, user && user.id, "user", text);
  const page = String(body.page || "").slice(0, 80).replace(/[^\w\/#?=&.-]/g, "");
  let header;
  if (user) {
    const deps = (await store.deposits(user.id)).filter((d) => d.status === "credited" || d.status === "unconfirmed");
    header = `${TG.esc(user.email)}\n💰 Real ${TG.money(usdx(user.real_balance))} · wager left ${TG.money(usd(user.wager_remaining))} · ${deps.length} deposit${deps.length === 1 ? "" : "s"}`;
  } else {
    const email = String(body.email || "").trim().slice(0, 120);
    header = `Guest${email ? ` · ${TG.esc(email)}` : " (not logged in)"}`;
  }
  if (page) header += `\n📄 ${TG.esc(page)}`;
  const delivered = await TG.supportForward(conv, header, text).catch(() => false);
  if (first) await store.support.add(conv, null, "bot", delivered
    ? "Thanks — your message is with our team. We usually reply within a few minutes. Keep this window open, or come back later: your conversation will be here."
    : "Thanks — we've got your message and will reply here as soon as we can. You can also email support@carequay.com.");
  return { ok: true, conv, messages: supOut(await store.support.list(conv, Number(body.after) || 0)) };
});
route("POST", "/api/support/poll", async ({ req, body }) => {
  const { conv } = await supportConv(req, body);
  if (!conv) return { conv: null, messages: [] };
  return { conv, messages: supOut(await store.support.list(conv, Number(body.after) || 0)) };
});
TG.setSupportHandler(async (conv, text) => {
  const uid = conv.startsWith("u:") ? Number(conv.slice(2)) : null;
  await store.support.add(conv, null, "agent", text);
  if (uid) TG.notify(uid, `💬 <b>CareQuay Support</b>\n\n${TG.esc(text)}\n\n<i>Reply in the chat on the site.</i>`).catch(() => {});
  return true;
});

route("POST", "/api/fun", async ({ req }) => {
  const u = await requireUser(req);
  return store.tx(u.id, async (acct, ops) => {
    if (acct.fun_balance < FUN_START) { await ops.ledger({ mode: "fun", type: "fun_topup", amount: FUN_START - acct.fun_balance }); acct.fun_balance = FUN_START; }
    return balances(acct);
  });
});

route("GET", "/api/prices", async () => ({ coins: await S.prices(), at: new Date().toISOString() }));

route("GET", "/api/wallet", async ({ req }) => {
  const u = await requireUser(req);
  const out = await store.tx(u.id, async (acct, ops) => {
    await settleCashback(acct, ops);
    return { ...balances(acct), signupBonusDepositRequired: acct.signup_bonus_claimed && !(await ops.hasCreditedDeposit()) };
  });
  const [deps, wds] = await Promise.all([store.deposits(u.id), store.withdrawals(u.id)]);
  const used = await withdrawnLast24h(u.id);
  return { ...out, bonusOffer: { ...BONUS, eligible: !deps.some((d) => d.status === "credited" || d.status === "unconfirmed") }, minWithdraw: MIN_WITHDRAW, dailyMax: DAILY_WITHDRAW, dailyLeft: Math.max(0, usd(DAILY_WITHDRAW * MICRO - used)), deposits: deps.map((d) => ({ ...d, usd: usd(d.usd), bonus_usd: usd(d.bonus_usd || 0) })), withdrawals: wds.map((w) => ({ ...w, usd: usd(w.usd) })) };
});

route("POST", "/api/withdraw", async ({ req, body }) => {
  const u = await requireUser(req);
  const coin = S.COINS.find((c) => c.sym === body.coin);
  if (!coin) throw new HttpError(400, "Choose a coin.");
  const network = coin.nets.includes(body.network) ? body.network : coin.nets[0];
  const address = String(body.address || "").trim();
  const ap = S.addressProblem(coin.sym, address); if (ap) throw new HttpError(400, ap);
  const amt = Math.round(Number(body.usd) * 100) * 10000;
  if (!(amt >= MIN_WITHDRAW * MICRO)) throw new HttpError(400, `Minimum withdrawal is $${MIN_WITHDRAW}.`);
  const price = (await S.prices()).find((p) => p.sym === coin.sym).usd;
  return store.tx(u.id, async (acct, ops) => {
    await settleCashback(acct, ops);
    if (await store.depositRequests.hasUnconfirmed(u.id)) throw new HttpError(400, "One of your deposits is still waiting for its first blockchain confirmation. You can withdraw once it confirms — usually within a few minutes.");
    if (acct.wager_remaining > 0) throw new HttpError(400, `Your deposits must be wagered 1× before withdrawing. $${usd(acct.wager_remaining).toFixed(2)} left to wager.`);
    if (acct.bonus_wager_remaining > 0) throw new HttpError(400, `Your signup bonus must be wagered 20× before withdrawing. $${usd(acct.bonus_wager_remaining).toFixed(2)} left to wager.`);
    if (acct.signup_bonus_claimed && !(await ops.hasCreditedDeposit())) throw new HttpError(400, "Make at least one deposit and wait for its blockchain confirmation before withdrawing winnings associated with your signup bonus.");
    if (acct.real_balance < amt) throw new HttpError(400, "That's more than your real balance.");
    const left = DAILY_WITHDRAW * MICRO - (await withdrawnLast24h(u.id));
    if (amt > left) throw new HttpError(400, left >= MIN_WITHDRAW * MICRO ? `You can withdraw up to $${DAILY_WITHDRAW.toLocaleString("en-US")} in any 24 hours. You have $${usd(left).toLocaleString("en-US", { minimumFractionDigits: 2 })} left right now.` : `You've reached the $${DAILY_WITHDRAW.toLocaleString("en-US")} withdrawal limit for the last 24 hours. You can withdraw more once earlier requests are over 24 hours old.`);
    acct.real_balance -= amt;
    const crypto_amount = +(usdx(amt) / price).toPrecision(10);
    const id = await ops.withdrawal({ coin: coin.sym, network, address, usd: amt, crypto_amount, price });
    await ops.ledger({ mode: "real", type: "withdraw", amount: amt, meta: { id, coin: coin.sym } });
    setImmediate(() => TG.alertAdmin("withdrawals", `💸 <b>Withdrawal request #${id}</b>\n${TG.money(usdx(amt))} → ${crypto_amount} ${coin.sym} (${TG.esc(network)})\n<code>${TG.esc(address)}</code>\nFrom ${TG.esc(u.email)}\n\nPay it, then mark it paid in the admin page.`).catch(() => {}));
    return { ok: true, id, crypto_amount, price, ...balances(acct) };
  });
});

route("GET", "/api/bonus", async ({ req }) => {
  const u = await requireUser(req);
  const now = new Date();
  const from = S.lastBoundary(now), to = S.nextBoundary(now);
  const bal = await store.tx(u.id, async (acct, ops) => { await settleCashback(acct, ops); return balances(acct); });
  const w = await store.sumWindow(u.id, "real", from, to);
  const net = Math.max(0, w.bets - w.wins);
  const hist = await store.cashbacks(u.id);
  return { rate: CASHBACK_RATE, weekStart: from.toISOString(), nextPayout: to.toISOString(), wagered: usd(w.bets), won: usd(w.wins), netLoss: usd(net), projected: usd(Math.floor(net * CASHBACK_RATE)), history: hist.map((h) => ({ amount: usd(h.amount), at: h.created_at, meta: h.meta })), ...bal };
});

route("GET", "/api/history", async ({ req, url }) => {
  const u = await requireUser(req);
  const rows = await store.history(u.id, 40);
  const mode = url.searchParams.get("mode");
  return { rows: rows.filter((r) => !mode || r.mode === mode).map((r) => ({ mode: r.mode, type: r.type, amount: usdx(r.amount), game: r.game, at: r.created_at })) };
});

/* ----- Games ----- */
const GAME_NAMES = { dice: "Dice", limbo: "Limbo", plinko: "Plinko", keno: "Keno", roulette: "Roulette", baccarat: "Baccarat", crash: "Crash", mines: "Mines", blackjack: "Blackjack", videopoker: "Video Poker", threecard: "Three Card Poker" };
const modeOf = (b) => { if (b.mode !== "fun" && b.mode !== "real") throw new HttpError(400, "Choose Play for fun or Play for real."); return b.mode; };

route("POST", "/api/play/:game", async ({ req, body, params }) => {
  const u = await requireUser(req);
  const fn = G.SINGLE[params.game];
  if (!fn) throw new HttpError(404, "Unknown game.");
  const mode = modeOf(body);
  return store.tx(u.id, async (acct, ops) => {
    await settleCashback(acct, ops);
    const out = fn(body);
    const name = out.game || GAME_NAMES[params.game];
    debitAcct(acct, mode, out.stake);
    await ops.ledger({ mode, type: "bet", amount: out.stake, game: name });
    if (mode === "real") noteRealPlay(u, name, out.stake);
    if (out.payout > 0) { creditAcct(acct, mode, out.payout); await ops.ledger({ mode, type: "win", amount: out.payout, game: name }); }
    if (out.payout > 0 && mode === "real") setImmediate(() => TG.bigWin({ game: name, stake: usdx(out.stake), payout: usdx(out.payout), mode }).catch(() => {}));
    return { result: out.result, stake: usdx(out.stake), payout: usdx(out.payout), mode, ...balances(acct) };
  });
});

route("POST", "/api/g/:game/:action", async ({ req, body, params }) => {
  const u = await requireUser(req);
  const game = G.STATEFUL[params.game];
  const act = game && params.action !== "view" && game[params.action];
  if (!act) throw new HttpError(404, "Unknown action.");
  const now = Date.now();
  return store.tx(u.id, async (acct, ops) => {
    await settleCashback(acct, ops);
    let saved = await ops.getState(params.game);
    const name = GAME_NAMES[params.game];
    let bets = 0, mode;
    const finish = async (res, m) => {
      if (res.state == null) {
        if (res.payout > 0) { creditAcct(acct, m, res.payout); await ops.ledger({ mode: m, type: "win", amount: res.payout, game: name }); }
        await ops.setState(params.game, null);
        if (res.keep) await ops.setState(`${params.game}:keep`, res.keep);
      } else await ops.setState(params.game, { mode: m, s: res.state });
    };
    if (params.action === "start") {
      if (saved && params.game === "crash") { await finish(G.STATEFUL.crash.poll({ state: saved.s, now }), saved.mode); saved = null; }
      if (saved) throw new HttpError(409, "Finish your current round first.", { view: game.view(saved.s, now), mode: saved.mode });
      mode = modeOf(body);
      const extra = (await ops.getState(`${params.game}:keep`)) || {};
      const debit = (m) => { debitAcct(acct, mode, m); bets += m; };
      const res = act({ body, state: null, mode, debit, now, extra });
      await ops.ledger({ mode, type: "bet", amount: bets, game: name });
      if (mode === "real") noteRealPlay(u, name, bets);
      await finish(res, mode);
      return { view: res.view, done: res.state == null, payout: usdx(res.payout || 0), mode, ...balances(acct) };
    }
    if (!saved) throw new HttpError(409, "No round in progress.");
    mode = saved.mode;
    const debit = (m) => { debitAcct(acct, mode, m); bets += m; };
    const res = act({ body, state: saved.s, mode, debit, now, extra: {} });
    if (bets) await ops.ledger({ mode, type: "bet", amount: bets, game: name });
    await finish(res, mode);
    return { view: res.view, done: res.state == null, payout: usdx(res.payout || 0), mode, ...balances(acct) };
  });
});

route("GET", "/api/g/:game/state", async ({ req, params }) => {
  const u = await requireUser(req);
  const game = G.STATEFUL[params.game];
  if (!game) throw new HttpError(404, "Unknown game.");
  return store.tx(u.id, async (acct, ops) => {
    const saved = await ops.getState(params.game);
    if (!saved) return { active: false, ...balances(acct) };
    if (params.game === "crash") {
      const res = G.STATEFUL.crash.poll({ state: saved.s, now: Date.now() });
      if (res.state == null) {
        if (res.payout > 0) { creditAcct(acct, saved.mode, res.payout); await ops.ledger({ mode: saved.mode, type: "win", amount: res.payout, game: "Crash" }); }
        await ops.setState("crash", null);
        return { active: false, ...balances(acct) };
      }
    }
    return { active: true, mode: saved.mode, view: game.view(saved.s, Date.now()), ...balances(acct) };
  });
});

/* ----- Admin (header x-admin-token) ----- */
route("POST", "/api/admin/deposit", async ({ req, body }) => {
  requireAdmin(req);
  const u = await store.users.byEmail(String(body.email || "").trim().toLowerCase());
  if (!u) throw new HttpError(404, "No such user.");
  const coin = S.COINS.find((c) => c.sym === body.coin);
  if (!coin) throw new HttpError(400, "Unknown coin.");
  const amount = Number(body.amount);
  if (!(amount > 0)) throw new HttpError(400, "Amount must be positive.");
  const price = Number(body.price) > 0 ? Number(body.price) : (await S.prices()).find((p) => p.sym === coin.sym).usd;
  const micro = Math.floor(amount * price * 100) * 10000;
  return store.tx(u.id, async (acct, ops) => {
    acct.real_balance += micro; acct.wager_remaining += micro;
    const id = await ops.deposit({ coin: coin.sym, amount, usd: micro, price, txid: body.txid || null });
    await ops.ledger({ mode: "real", type: "deposit", amount: micro, meta: { id, coin: coin.sym, amount } });
    setImmediate(() => TG.notify(u.id, `💰 <b>Deposit credited</b>\n${amount} ${coin.sym} → ${TG.money(usd(micro))} added to your real balance.`).catch(() => {}));
    return { ok: true, id, credited: usd(micro), ...balances(acct) };
  });
});
route("GET", "/api/admin/deposits", async ({ req, url }) => {
  requireAdmin(req);
  return { deposits: (await store.allDeposits(url.searchParams.get("status"))).map((d) => ({ ...d, usd: usd(d.usd) })), addresses: S.DEPOSIT_ADDRESSES };
});
route("POST", "/api/admin/deposits/:id", async ({ req, body, params }) => {
  requireAdmin(req);
  const d = await store.lockDeposit(Number(params.id));
  if (!d) throw new HttpError(409, "That deposit isn't pending.");
  try {
    if (body.status === "rejected") { await store.setDeposit(d.id, { status: "rejected" }); return { ok: true }; }
    if (body.status !== "credited") throw new HttpError(400, "Status must be credited or rejected.");
    const amount = Number(body.amount) > 0 ? Number(body.amount) : d.amount;
    const price = Number(body.price) > 0 ? Number(body.price) : (await S.prices()).find((p) => p.sym === d.coin).usd;
    const micro = Math.floor(amount * price * 100) * 10000;
    await store.tx(d.user_id, async (acct, ops) => {
      acct.real_balance += micro; acct.wager_remaining += micro;
      await ops.ledger({ mode: "real", type: "deposit", amount: micro, meta: { id: d.id, coin: d.coin, amount } });
    });
    await store.setDeposit(d.id, { status: "credited", usd: micro, price, amount });
    return { ok: true, credited: usd(micro) };
  } catch (e) { if (body.status === "credited") await store.setDeposit(d.id, { status: "pending" }).catch(() => {}); throw e; }
});
route("POST", "/api/admin/confirm", async ({ req, body }) => {
  requireAdmin(req);
  const u = await store.users.byEmail(String(body.email || "").trim().toLowerCase());
  if (!u) throw new HttpError(404, "No such user.");
  await store.users.setConfirmed(u.id);
  return { ok: true };
});
route("GET", "/api/admin/withdrawals", async ({ req, url }) => {
  requireAdmin(req);
  return { withdrawals: (await store.allWithdrawals(url.searchParams.get("status"))).map((w) => ({ ...w, usd: usd(w.usd) })) };
});
route("POST", "/api/admin/withdrawals/:id", async ({ req, body, params }) => {
  requireAdmin(req);
  const w = await store.withdrawalById(Number(params.id));
  if (!w) throw new HttpError(404, "No such withdrawal.");
  if (w.status !== "pending") throw new HttpError(409, `Withdrawal is already ${w.status}.`);
  if (body.status === "paid") { await store.setWithdrawal(w.id, "paid", body.txid); TG.notify(w.user_id, `💸 <b>Withdrawal sent</b>\n${Number(w.crypto_amount)} ${w.coin} (${TG.money(usd(w.usd))}) is on its way to your wallet.`).catch(() => {}); return { ok: true }; }
  if (body.status === "rejected") {
    await store.tx(w.user_id, async (acct, ops) => { acct.real_balance += Number(w.usd); await ops.ledger({ mode: "real", type: "withdraw_refund", amount: Number(w.usd), meta: { id: w.id } }); });
    await store.setWithdrawal(w.id, "rejected", null);
    return { ok: true };
  }
  throw new HttpError(400, "Status must be paid or rejected.");
});

/* ---------- Sportsbook (pre-match only) ---------- */
const sportsName = (b) => `${b.home} v ${b.away}`;
const sportsHelpers = {
  creditAcct, gameName: sportsName,
  onSettled(b, status, payout, r) {
    const sel = b.market === "spreads" ? `${b.selection} ${b.point > 0 ? "+" : ""}${b.point}` : b.selection === "Draw" ? "Draw" : `${b.selection} to win`;
    const score = r.homeScore != null ? ` (${r.homeScore}–${r.awayScore})` : "";
    const line = { won: `✅ <b>Bet won!</b> ${TG.money(usdx(payout))} paid`, lost: "❌ <b>Bet lost</b>", push: `↩️ <b>Bet refunded</b> ${TG.money(usdx(payout))}`, void: `↩️ <b>Bet void</b> — ${TG.money(usdx(payout))} refunded` }[status];
    TG.notify(b.user_id, `${line}\n${sel} @ ${Number(b.odds).toFixed(2)}\n${b.home} v ${b.away}${score}${b.mode === "fun" ? "\n<i>Fun mode</i>" : ""}`).catch(() => {});
    if (status === "won" && b.mode === "real") TG.bigWin({ game: `${b.home} v ${b.away}`, stake: usdx(b.stake), payout: usdx(payout), mode: "real" }).catch(() => {});
  },
};
const betView = (b) => ({ id: b.id, mode: b.mode, sport: b.sport_key, league: b.sport_title, home: b.home, away: b.away, commence: b.commence_time, market: b.market, selection: b.selection, point: b.point, odds: b.odds, stake: usdx(b.stake), status: b.status, payout: usdx(b.payout), potential: usdx(Math.floor(b.stake * b.odds)), result: b.result && { homeScore: b.result.homeScore, awayScore: b.result.awayScore, winner: b.result.winner }, placed: b.created_at, settled: b.settled_at });
let lastAuto = 0;
const maybeAutoSettle = () => { if (Date.now() - lastAuto < 5 * 60e3) return; lastAuto = Date.now(); SP.autoSettle(sportsHelpers).catch((e) => console.error("auto-settle:", e.message)); };
const wrapSports = async (fn) => { try { return await fn(); } catch (e) { if (e instanceof SP.SportsError) throw new HttpError(e.status, e.message, e.extra); throw e; } };

route("GET", "/api/sports", async ({ req }) => {
  await requireUser(req);
  maybeAutoSettle();
  const ls = await SP.leagues();
  return { enabled: SP.CFG.key !== "" || SP.CFG.mock, groups: SP.GROUPS.map((g) => ({ ...g, leagues: ls.filter((l) => l.group === g.id) })), limits: { maxStake: SP.CFG.maxStake, maxPayout: SP.CFG.maxPayout } };
});
route("GET", "/api/sports/league/:key", async ({ req, params }) => {
  await requireUser(req);
  const L = await wrapSports(() => SP.league(params.key));
  return { ...L, events: L.events.map((e) => ({ ...e, markets: Object.fromEntries(Object.entries(e.markets).map(([k, v]) => [k, v.map(({ prob, ...o }) => ({ ...o, pct: Math.round(prob * 1000) / 10 }))])) })) };
});
route("POST", "/api/sports/bet", async ({ req, body }) => {
  const u = await requireUser(req);
  const mode = modeOf(body);
  const market = String(body.market || "");
  if (!["h2h", "spreads"].includes(market)) throw new HttpError(400, "Unknown market.");
  const stakeUsd = Math.floor(Number(body.stake) * 100) / 100;
  if (!(stakeUsd >= T.MIN_BET)) throw new HttpError(400, `Minimum stake is $${T.MIN_BET.toFixed(2)}.`);
  if (stakeUsd > SP.CFG.maxStake) throw new HttpError(400, `Maximum stake is $${SP.CFG.maxStake.toLocaleString("en-US")} per bet.`);
  const { ev, o } = await wrapSports(() => SP.quote({ league: body.league, eventId: String(body.eventId || ""), market, selection: String(body.selection || ""), point: body.point }));
  if (Number(body.odds) !== o.price) throw new HttpError(409, `Odds changed to ${o.price.toFixed(2)}. Check your bet slip and place it again.`, { odds: o.price, pct: Math.round(o.prob * 1000) / 10 });
  if (stakeUsd * o.price > SP.CFG.maxPayout) throw new HttpError(400, `Maximum return is $${SP.CFG.maxPayout.toLocaleString("en-US")} per bet. Lower your stake to $${Math.floor((SP.CFG.maxPayout / o.price) * 100) / 100} or less.`);
  const stake = Math.round(stakeUsd * 100) * 10000;
  return store.tx(u.id, async (acct, ops) => {
    await settleCashback(acct, ops);
    debitAcct(acct, mode, stake);
    const row = { mode, event_id: ev.id, sport_key: ev.sport_key, sport_title: ev.sport_title, home: ev.home, away: ev.away, commence_time: ev.commence, market, selection: o.name, point: market === "spreads" ? o.point : null, odds: o.price, stake };
    const id = await ops.sportsBet(row);
    await ops.ledger({ mode, type: "bet", amount: stake, game: sportsName(row), meta: { sportsBet: id } });
    if (mode === "real") setImmediate(() => TG.alertAdmin("bets", `🎟 <b>Sports bet ${TG.money(stakeUsd)}</b>\n${TG.esc(o.name)}${market === "spreads" ? ` ${o.point > 0 ? "+" : ""}${o.point}` : ""} @ ${o.price.toFixed(2)} — ${TG.esc(ev.home)} v ${TG.esc(ev.away)}\nBy ${TG.esc(u.email)} · returns ${TG.money(Math.floor(stakeUsd * o.price * 100) / 100)}`).catch(() => {}));
    return { ok: true, id, mode, ...balances(acct) };
  });
});
route("GET", "/api/sports/bets", async ({ req }) => {
  const u = await requireUser(req);
  maybeAutoSettle();
  return { bets: (await store.sports.forUser(u.id)).map(betView) };
});
route("GET", "/api/admin/sports", async ({ req }) => {
  requireAdmin(req);
  const open = await store.sports.open();
  const events = new Map();
  for (const b of open) {
    const e = events.get(b.event_id) || { eventId: b.event_id, sport: b.sport_key, league: b.sport_title, home: b.home, away: b.away, commence: b.commence_time, draw: SP.hasDraw(b.sport_key), needsScores: false, bets: 0, staked: 0, liability: {} };
    e.bets++; e.staked += usdx(b.stake);
    if (b.market === "spreads") e.needsScores = true;
    const label = b.market === "spreads" ? `${b.selection} ${b.point > 0 ? "+" : ""}${b.point}` : b.selection;
    e.liability[label] = Math.round(((e.liability[label] || 0) + usdx(Math.floor(b.stake * b.odds))) * 100) / 100;
    events.set(b.event_id, e);
  }
  return { status: await SP.status(), events: [...events.values()], recent: (await store.sports.recent(30)).map((b) => ({ ...betView(b), email: b.email })) };
});
route("POST", "/api/admin/sports/settle", async ({ req, body }) => {
  requireAdmin(req);
  const eventId = String(body.eventId || "");
  const bets = await store.sports.openForEvent(eventId);
  if (!bets.length) throw new HttpError(404, "No open bets on that event.");
  const b0 = bets[0];
  const r = { source: "admin" };
  if (body.result === "void") r.void = true;
  else {
    const hs = body.homeScore === "" || body.homeScore == null ? null : Number(body.homeScore);
    const as = body.awayScore === "" || body.awayScore == null ? null : Number(body.awayScore);
    if ((hs == null) !== (as == null) || (hs != null && !(Number.isFinite(hs) && Number.isFinite(as) && hs >= 0 && as >= 0))) throw new HttpError(400, "Enter both scores, or leave both empty.");
    if (hs != null) { r.homeScore = hs; r.awayScore = as; }
    const win = { home: b0.home, away: b0.away, draw: "Draw" }[body.result];
    if (win) r.winner = win;
    else if (hs == null) throw new HttpError(400, "Choose the result or enter the final score.");
    if (r.winner && hs != null) { const byScore = hs > as ? b0.home : as > hs ? b0.away : "Draw"; if (byScore !== r.winner) throw new HttpError(400, "The result doesn't match the score."); }
  }
  const out = await SP.settleEvent(eventId, r, sportsHelpers);
  return { ok: true, ...out };
});
setInterval(maybeAutoSettle, 20 * 60e3).unref();

/* ---------- Referrals: 10% of referred players' weekly net real-money losses ---------- */
const REFERRAL_RATE = Number(process.env.REFERRAL_RATE || 0.1);
const REF_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
async function ensureRefCode(u) {
  if (u.ref_code) return u.ref_code;
  for (let i = 0; i < 8; i++) {
    const code = Array.from(require("crypto").randomBytes(7), (b) => REF_ALPHABET[b % REF_ALPHABET.length]).join("");
    if (await store.users.setRefCode(u.id, code)) return code;
    const fresh = await store.users.byId(u.id); if (fresh.ref_code) return fresh.ref_code;
  }
  throw new HttpError(500, "Couldn't create an invite code.");
}
async function settleReferrals() {
  const last = S.lastBoundary(new Date());
  for (let w = 4; w >= 1; w--) {
    const to = new Date(last.getTime() - (w - 1) * S.WEEK), from = new Date(to.getTime() - S.WEEK);
    for (const r of await store.referrals.weekNet(from, to)) {
      const amount = Math.floor(r.net * REFERRAL_RATE / 10000) * 10000;
      if (amount <= 0) continue;
      await store.tx(r.referrer_id, async (acct, ops) => {
        if (!(await ops.referralReward({ user_id: r.user_id, week_start: from, net: r.net, amount }))) return;
        acct.real_balance += amount;
        await ops.ledger({ mode: "real", type: "referral", amount, meta: { from: from.toISOString(), to: to.toISOString() } });
        setImmediate(() => TG.notify(r.referrer_id, `🤝 <b>Referral earnings</b>\n${TG.money(usdx(amount))} added to your real balance from a friend you invited.`).catch(() => {}));
      });
    }
  }
}
let lastRef = 0;
const maybeSettleReferrals = () => { if (Date.now() - lastRef < 10 * 60e3) return; lastRef = Date.now(); settleReferrals().catch((e) => console.error("referrals:", e.message)); };
setInterval(maybeSettleReferrals, 60 * 60e3).unref();
route("GET", "/api/referral", async ({ req }) => {
  const u = await requireUser(req);
  maybeSettleReferrals();
  const code = await ensureRefCode(u);
  const st = await store.referrals.stats(u.id);
  const base = (process.env.SITE_URL || `${(req.headers["x-forwarded-proto"] || "http").split(",")[0]}://${req.headers.host}`).replace(/\/$/, "");
  return { code, link: `${base}/r/${code}`, rate: REFERRAL_RATE, invited: st.invited, earned: usdx(st.earned), weeks: st.recent.map((x) => ({ week: x.week_start, amount: usdx(x.amount), players: x.players })), nextPayout: S.nextBoundary(new Date()).toISOString() };
});

/* ---------- Automatic deposits (watch the blockchain for each request's exact amount) ---------- */
/* First-deposit bonus: 50% match on a first deposit of $75+, capped, bonus wagered 10×. Opt-in per deposit. */
const BONUS = { min: Number(process.env.BONUS_MIN || 75), pct: Number(process.env.BONUS_PCT || 50), cap: Number(process.env.BONUS_CAP || 100), wager: Number(process.env.BONUS_WAGER || 10) };
const bonusFor = (micro) => Math.min(Math.floor(micro * BONUS.pct / 100 / 10000) * 10000, BONUS.cap * MICRO);
async function bonusEligible(userId) { return !(await store.deposits(userId)).some((d) => d.status === "credited" || d.status === "unconfirmed"); }
async function creditDeposit(claim, { txid, confirmed }) {
  let price = Number(claim.price);
  if (Date.now() - new Date(claim.created_at).getTime() > CH.RATE_LOCK) { const p = (await S.prices().catch(() => [])).find((x) => x.sym === claim.coin); if (p && p.usd) price = p.usd; }
  const micro = Math.floor(Number(claim.amount) * price * 100) * 10000;
  let done = false, email = "", bonus = 0;
  await store.tx(claim.user_id, async (acct, ops) => {
    if (!(await ops.matchDeposit(claim.id, txid, confirmed ? "credited" : "unconfirmed", micro, price))) return;
    acct.real_balance += micro; acct.wager_remaining += micro;
    await ops.ledger({ mode: "real", type: "deposit", amount: micro, meta: { id: claim.id, coin: claim.coin, amount: claim.amount, txid, auto: true } });
    if (claim.bonus && micro >= BONUS.min * MICRO && !(await ops.hasOtherDeposit(claim.id))) {
      bonus = bonusFor(micro);
      acct.real_balance += bonus; acct.wager_remaining += bonus * BONUS.wager;
      await ops.ledger({ mode: "real", type: "bonus", amount: bonus, meta: { id: claim.id, kind: "first_deposit", pct: BONUS.pct, wager: BONUS.wager } });
      await ops.setDepositBonus(claim.id, bonus);
    }
    done = true;
  });
  if (done) {
    const u = await store.users.byId(claim.user_id).catch(() => null); email = u ? u.email : `user ${claim.user_id}`;
    TG.notify(claim.user_id, `💰 <b>Deposit received</b>\n${claim.amount} ${claim.coin} → ${TG.money(usd(micro))} added to your real balance.${bonus ? `\n🎁 Plus a ${TG.money(usd(bonus))} first-deposit bonus (wager it ${BONUS.wager}× to unlock withdrawal).` : ""}${confirmed ? "" : "\n<i>Withdrawals unlock once it has 1 confirmation.</i>"}`).catch(() => {});
    TG.alertAdmin(null, `💰 <b>Deposit detected</b> — credited automatically\n${TG.esc(email)}: ${claim.amount} ${claim.coin} (${TG.money(usd(micro))})${bonus ? ` + ${TG.money(usd(bonus))} bonus` : ""}${confirmed ? "" : " · unconfirmed"}\n<code>${TG.esc(txid)}</code>`).catch(() => {});
  }
  return done;
}
const CH = createChain({
  store, onCredit: creditDeposit,
  onUnmatched: (x) => TG.alertAdmin(null, `⚠️ <b>Deposit with no matching request</b>\n${x.amount} ${x.coin} arrived${x.confirmed ? "" : " (unconfirmed)"} but didn't match any player's deposit amount.\n<code>${TG.esc(x.txid)}</code>\nIf you know who sent it, credit them in the admin page.`).catch(() => {}),
  onStale: (d, seen) => TG.alertAdmin(null, `⏳ <b>Deposit still unconfirmed after 6 hours</b>\n#${d.id}: ${d.amount} ${d.coin}${seen ? "" : " — the transaction is no longer visible, it may have been replaced or cancelled"}\n<code>${TG.esc(d.txid)}</code>\nThe player's withdrawals stay locked until it confirms.`).catch(() => {}),
});
route("POST", "/api/deposit/start", async ({ req, body }) => {
  const u = await requireUser(req);
  const amt = Math.round(Number(body.usd) * 100) / 100;
  const wantBonus = body.bonus === true && amt >= BONUS.min && (await bonusEligible(u.id));
  try { const r = await CH.start(u.id, body.coin, amt, { bonus: wantBonus }); return { ok: true, ...r, bonusUsd: wantBonus ? usd(bonusFor(Math.round(amt * MICRO))) : 0 }; }
  catch (e) { throw new HttpError(e.status || 500, e.message); }
});
route("GET", "/api/deposit/:id", async ({ req, params }) => {
  const u = await requireUser(req);
  const d = await store.depositRequests.get(u.id, Number(params.id));
  if (!d) throw new HttpError(404, "Deposit not found.");
  CH.tick(false).catch(() => {});
  return { id: d.id, coin: d.coin, amount: d.amount, status: d.status, usd: usd(d.usd), bonus: usd(d.bonus_usd || 0), txid: d.txid, created: d.created_at, ...(d.status === "credited" || d.status === "unconfirmed" ? balances(await store.users.byId(u.id)) : {}) };
});

/* ---------- Owner alerts: real play, visitors ---------- */
const realPlayToday = new Set();
function noteRealPlay(u, game, stake) {
  const k = `${u.id}:${new Date().toISOString().slice(0, 10)}`;
  if (realPlayToday.has(k)) return;
  if (realPlayToday.size > 5000) realPlayToday.clear();
  realPlayToday.add(k);
  setImmediate(() => TG.alertAdmin("bets", `🎰 <b>${TG.esc(u.email)}</b> is playing for real money\nFirst bet today: ${TG.money(usdx(stake))} on ${TG.esc(game)}`).catch(() => {}));
}
const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|curl|wget|python|headless|monitor|uptime|lighthouse|render/i;
const VISIT_SALT = require("crypto").randomBytes(16).toString("hex");
let lastVisitorAlert = 0;
async function trackVisit(req, path) {
  const ua = String(req.headers["user-agent"] || "");
  if (!ua || BOT_UA.test(ua)) return;
  const day = new Date().toISOString().slice(0, 10);
  const salt = process.env.ADMIN_TOKEN || VISIT_SALT;
  const visitor = require("crypto").createHash("sha256").update(`${ipOf(req)}|${ua}|${day}|${salt}`).digest("hex").slice(0, 16);
  let ref = null;
  try { const r = req.headers.referer ? new URL(req.headers.referer) : null; if (r && !r.host.endsWith("carequay.com") && !r.host.endsWith("onrender.com")) ref = r.host.replace(/^www\./, ""); } catch { /* bad referer */ }
  if (!ref && cookies(req).cq_ref) ref = "invite link";
  const since = new Date(`${day}T00:00:00Z`);
  const seen = await store.visits.seen(visitor, since);
  await store.visits.add({ visitor, path, ref });
  if (seen || Date.now() - lastVisitorAlert < 60e3) return;
  lastVisitorAlert = Date.now();
  const device = /mobile|android|iphone/i.test(ua) ? "📱" : "💻";
  const who = await currentUser(req).catch(() => null);
  TG.alertAdmin("visitors", `👀 ${device} <b>New visitor</b> on ${TG.esc(path)}${ref ? `\nFrom ${TG.esc(ref)}` : ""}${who ? `\nLogged in as ${TG.esc(who.email)}` : ""}`).catch(() => {});
}
const track = (req, path) => { if (req.method === "GET") trackVisit(req, path).catch((e) => console.error("visit:", e.message)); };
route("GET", "/api/admin/telegram-link", async ({ req }) => {
  requireAdmin(req);
  if (!TG.enabled()) return { enabled: false };
  return { enabled: true, url: await TG.adminLink() };
});

/* ---------- Telegram ---------- */
route("POST", "/api/telegram/webhook", async ({ req, body }) => {
  if (!(await TG.webhook(req, body))) throw new HttpError(404, "Not found.");
  return { ok: true };
});
route("GET", "/api/telegram/link", async ({ req }) => {
  const u = await requireUser(req);
  if (!TG.enabled()) return { enabled: false };
  await ensureRefCode(u);
  return { enabled: true, linked: !!u.telegram_chat_id, bot: TG.botName(), channel: TG.channel || null, url: await TG.linkUrl(u.id) };
});
/* Background jobs. Also reachable at /api/cron?key=CRON_KEY so an outside pinger can run them (and keep the free server awake). */
async function runJobs() {
  maybeAutoSettle(); maybeSettleReferrals();
  CH.tick(false).catch((e) => console.error("chain:", e.message));
  await TG.tick().catch((e) => console.error("telegram tick:", e.message));
}
setInterval(runJobs, 5 * 60e3).unref();
setInterval(() => CH.tick(false).catch(() => {}), 15e3).unref();
route("GET", "/api/cron", async ({ url }) => {
  const k = process.env.CRON_KEY;
  if (!k || url.searchParams.get("key") !== k) throw new HttpError(404, "Not found.");
  await runJobs();
  return { ok: true };
});

route("GET", "/api/health", async () => ({ ok: true, store: store.kind, email: S.emailConfigured() }));

/* ---------- Static files ---------- */
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json" };
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === "/" || !path.extname(rel)) rel = "/index.html";
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) return send(res, 403, "Forbidden");
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, "Not found");
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": rel === "/index.html" ? "no-cache" : "public, max-age=300" });
    res.end(data);
  });
}

const CANON = (() => { try { if (!process.env.SITE_URL || process.env.CANONICAL_REDIRECT === "0") return null; const u = new URL(process.env.SITE_URL); return { host: u.host.toLowerCase(), origin: u.origin }; } catch { return null; } })();
const SECURITY = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
  if (PROD) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  const url = new URL(req.url, "http://x");
  // One public address: send visitors on other hostnames (e.g. the onrender.com one) to SITE_URL.
  if (CANON && req.headers.host && req.headers.host.toLowerCase() !== CANON.host && (req.method === "GET" || req.method === "HEAD") && !url.pathname.startsWith("/api/") && !/^\/google[0-9a-f]+\.html$/.test(url.pathname)) {
    res.writeHead(301, { Location: CANON.origin + url.pathname + url.search, "Cache-Control": "public, max-age=3600" });
    return res.end();
  }
  // Standalone owner console: exact read-only shell/assets, never the player SPA.
  // All administrative data and actions still require the existing server-side ADMIN_TOKEN.
  if (["/owner-admin", "/owner-admin/", "/owner-admin/bootstrap.js", "/owner-admin/admin.js", "/owner-admin/style.css"].includes(url.pathname)) {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed");
    if (url.pathname === "/owner-admin" || url.pathname === "/owner-admin/") {
      return send(res, 200, '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CareQuay Owner Console</title><link rel="stylesheet" href="/owner-admin/style.css"><script defer src="/owner-admin/bootstrap.js"></script><script defer src="/owner-admin/admin.js"></script></head><body><main id="owner-view" style="max-width:1100px;margin:24px auto;padding:16px"></main></body></html>', { "Content-Type": "text/html; charset=utf-8" });
    }
    if (url.pathname === "/owner-admin/bootstrap.js") {
      const script = `"use strict";
window.CQPages = {};
window.CQ = {
  el(tag, attrs = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") n.className = v;
      else if (k === "style" && typeof v === "object") Object.assign(n.style, v);
      else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid.nodeType ? kid : document.createTextNode(kid));
    return n;
  },
  fmtUSD(v) { return Number(v || 0).toLocaleString("en-US", { style: "currency", currency: "USD" }); },
  toast(msg) { window.alert(String(msg)); }
};
document.addEventListener("DOMContentLoaded", () => CQPages.admin(document.getElementById("owner-view")));`;
      return send(res, 200, script, { "Content-Type": "text/javascript; charset=utf-8" });
    }
    const asset = url.pathname === "/owner-admin/admin.js" ? "js/admin.js" : "css/casino.css";
    try {
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, asset)), { "Content-Type": TYPES[path.extname(asset)] });
    } catch { return send(res, 404, "Not found"); }
  }
  // Country block (server/geoblock.js). Owner/infra endpoints are exempt: they need ADMIN_TOKEN or CRON_KEY.
  const geoExempt = url.pathname === "/robots.txt" || /^\/google[0-9a-f]+\.html$/.test(url.pathname) || /^\/api\/(admin\/|cron$|health$)/.test(url.pathname);
  if (!geoExempt) {
    const geo = GEO.check(req);
    if (geo === "blocked") {
      if (url.pathname.startsWith("/api/")) return send(res, 451, { error: "CareQuay isn't available in your region." });
      return send(res, 451, GEO.BLOCK_PAGE, { "Content-Type": "text/html; charset=utf-8" });
    }
    if (geo === "unknown" && url.pathname.startsWith("/api/")) return send(res, 503, { error: "Temporarily unavailable. Please try again in a few minutes." }, { "Retry-After": "300" });
  }
  if (!url.pathname.startsWith("/api/")) {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed");
    try {
      const p = url.pathname.replace(/\/+$/, "") || "/";
      const ref = p.match(/^\/r\/([a-z0-9]{4,16})$/i);
      if (ref) { res.writeHead(302, { Location: "/signup", "Set-Cookie": `cq_ref=${ref[1].toLowerCase()}; Path=/; Max-Age=${30 * 86400}; SameSite=Lax${PROD ? "; Secure" : ""}`, "Cache-Control": "no-store" }); return res.end(); }
      if (p === "/login" || p === "/signup" || p === "/app") { track(req, p); return serveStatic(req, res, "/index.html"); }
      if (p === "/") {
        const q = url.searchParams;
        if (q.has("reset") || q.has("confirmed") || (await currentUser(req).catch(() => null))) { track(req, "/ (lobby)"); return serveStatic(req, res, "/index.html"); }
      }
      if (await SITE.handle(req, res, url)) { if (res.statusCode === 200 && !/\.(xml|txt)$/.test(p)) track(req, p); return; }
    } catch (e) { console.error(e); return send(res, 500, "Something went wrong."); }
    return serveStatic(req, res, url.pathname);
  }
  try {
    const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
    if (!r) throw new HttpError(404, "Not found.");
    if (req.method === "POST" && !/application\/json/.test(req.headers["content-type"] || "")) throw new HttpError(415, "Send JSON.");
    const body = req.method === "POST" ? await readJson(req) : {};
    const out = await r.handler({ req, res, body, url, params: url.pathname.match(r.re).groups || {} });
    if (out && out.redirect) { res.writeHead(302, { Location: out.redirect }); return res.end(); }
    send(res, 200, out);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(e);
    send(res, status, { error: status >= 500 ? "Something went wrong. Please try again." : e.message, ...(e.extra || {}) });
  }
});

GEO.refresh();
store.init().then(() => server.listen(PORT, () => { TG.init().then(runJobs); console.log(`CareQuay Casino on :${PORT} (store: ${store.kind}, email: ${S.emailConfigured() ? "on" : "log only"})`); }))
  .catch((e) => { console.error("Startup failed:", e); process.exit(1); });

module.exports = { server, store, settleReferrals };
