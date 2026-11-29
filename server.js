const express = require("express");
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const app = express();
app.use(express.static(__dirname));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Settings you can change in Render (Environment), not in this code
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const idList = (v) =>
  (v || "").split(",").map((s) => s.trim()).filter(Boolean);
const BLOCKED = new Set(idList(process.env.BLOCKED_IDS));
const ALLOWED = new Set(idList(process.env.ALLOWED_IDS));
const ADMINS = new Set(idList(process.env.ADMIN_IDS));
const INVITE_ONLY = process.env.ACCESS_MODE === "invite";

const LOBBY_SECONDS = 30;
const CALL_SECONDS = 4;
const RESULT_SECONDS = 8;
const MIN_PLAYERS = 1; // testing now, later 2 or more
const LINES_TO_WIN = 2;
const MAX_CARDS = 200;

// DEMO BIRR ONLY: not real money, resets when the server restarts
const STAKE = 10;
const HOUSE_PERCENT = 20;
const START_BALANCE = 0;
const MAX_DEPOSIT = 10000;
const MAX_BALANCE = 100000;
const wallets = {};

let state = "lobby";
let countdown = LOBBY_SECONDS;
let pool = [];
let called = [];
let tick = 0;
let winner = null;
let nextId = 1;
let roundPrize = 0;
let roundKeys = [];
const owners = {}; // card number -> player

function rng(seed) {
  return function () {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCard(rand) {
  const card = [];
  for (let c = 0; c < 5; c++) {
    const nums = Array.from({ length: 15 }, (_, i) => c * 15 + i + 1);
    const col = [];
    for (let r = 0; r < 5; r++) {
      col.push(nums.splice(Math.floor(rand() * nums.length), 1)[0]);
    }
    card.push(col);
  }
  card[2][2] = 0; // free center
  return card;
}

const CARDS = Array.from({ length: MAX_CARDS }, (_, i) => makeCard(rng(i + 1)));

function countLines(card, marked) {
  const ok = (c, r) => card[c][r] === 0 || marked.has(card[c][r]);
  let lines = 0;
  for (let i = 0; i < 5; i++) {
    let row = true, col = true;
    for (let j = 0; j < 5; j++) {
      if (!ok(j, i)) row = false;
      if (!ok(i, j)) col = false;
    }
    if (row) lines++;
    if (col) lines++;
  }
  let d1 = true, d2 = true;
  for (let i = 0; i < 5; i++) {
    if (!ok(i, i)) d1 = false;
    if (!ok(i, 4 - i)) d2 = false;
  }
  if (d1) lines++;
  if (d2) lines++;
  return lines;
}

function walletKey(ws) {
  return ws.tgId || "anon" + ws.wid;
}

function balanceOf(ws) {
  const k = walletKey(ws);
  if (wallets[k] === undefined) wallets[k] = START_BALANCE;
  return wallets[k];
}

function sendTo(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

// Checks that the player really comes from Telegram
function verifyInitData(initData) {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;
    params.delete("hash");
    const check = Array.from(params.entries())
      .map(([k, v]) => k + "=" + v)
      .sort()
      .join("\n");
    const secret = crypto
      .createHmac("sha256", "WebAppData")
      .update(BOT_TOKEN)
      .digest();
    const calc = crypto.createHmac("sha256", secret).update(check).digest("hex");
    if (calc !== hash) return null;
    const age = Date.now() / 1000 - Number(params.get("auth_date") || 0);
    if (age > 86400) return null;
    return JSON.parse(params.get("user") || "null");
  } catch (e) {
    return null;
  }
}

function handleAuth(ws, initData) {
  if (!BOT_TOKEN) {
    ws.authed = true; // control is off until BOT_TOKEN is set in Render
    return;
  }
  const u = verifyInitData(initData || "");
  if (!u || !u.id) {
    sendTo(ws, { type: "denied", reason: "Please open the game from Telegram." });
    ws.close();
    return;
  }
  const id = String(u.id);
  if (BLOCKED.has(id)) {
    sendTo(ws, { type: "blocked" });
    ws.close();
    return;
  }
  if (INVITE_ONLY && !ALLOWED.has(id) && !ADMINS.has(id)) {
    sendTo(ws, { type: "denied", reason: "This game is invite-only." });
    ws.close();
    return;
  }
  // one connection per person
  wss.clients.forEach((c) => {
    if (c !== ws && c.tgId === id) {
      release(c);
      c.close();
    }
  });
  ws.authed = true;
  ws.tgId = id;
  ws.tgName = u.first_name || u.username || "Player";
  console.log("JOIN", id, ws.tgName, u.username || "");
  broadcast();
}

function playerCount() {
  return Object.keys(owners).length;
}

function release(ws) {
  if (ws.cardNo && owners[ws.cardNo] === ws) delete owners[ws.cardNo];
  ws.cardNo = 0;
}

function startRound() {
  // players who cannot pay lose their card
  const payers = [];
  Object.values(owners).forEach((p) => {
    if (balanceOf(p) >= STAKE) {
      payers.push(p);
    } else {
      sendTo(p, { type: "nofunds" });
      release(p);
    }
  });
  if (payers.length < MIN_PLAYERS) {
    countdown = LOBBY_SECONDS;
    return;
  }
  roundKeys = payers.map(walletKey);
  roundKeys.forEach((k) => {
    wallets[k] -= STAKE;
  });
  const potTotal = payers.length * STAKE;
  roundPrize = potTotal - Math.floor((potTotal * HOUSE_PERCENT) / 100);
  state = "playing";
  called = [];
  tick = 0;
  winner = null;
  pool = Array.from({ length: 75 }, (_, i) => i + 1);
}

function refundRound() {
  roundKeys.forEach((k) => {
    wallets[k] = Math.min(MAX_BALANCE, (wallets[k] || 0) + STAKE);
  });
  roundKeys = [];
}

function finishRound(w) {
  state = "result";
  winner = w;
  countdown = RESULT_SECONDS;
  if (!w) refundRound();
}

function backToLobby() {
  state = "lobby";
  countdown = LOBBY_SECONDS;
  called = [];
  winner = null;
  roundPrize = 0;
  roundKeys = [];
  Object.keys(owners).forEach((k) => delete owners[k]);
  wss.clients.forEach((c) => {
    c.cardNo = 0;
  });
}

function callNext() {
  if (pool.length === 0) return finishRound(null);
  const i = Math.floor(Math.random() * pool.length);
  called.push(pool.splice(i, 1)[0]);
}

function broadcast() {
  const taken = Object.keys(owners).map(Number);
  const potNow = taken.length * STAKE;
  const prizeNow =
    state === "lobby"
      ? potNow - Math.floor((potNow * HOUSE_PERCENT) / 100)
      : roundPrize;
  const roster = [];
  wss.clients.forEach((c) => {
    if (c.authed && c.tgId) {
      roster.push({ id: c.tgId, name: c.tgName || "Player", balance: balanceOf(c) });
    }
  });
  wss.clients.forEach((c) => {
    if (c.readyState !== 1 || !c.authed) return;
    const isAdmin = !!c.tgId && ADMINS.has(c.tgId);
    c.send(
      JSON.stringify({
        type: "state",
        state,
        countdown,
        called,
        players: taken.length,
        taken,
        winner: winner ? "Card " + winner.card : null,
        winnerName: winner ? winner.name : "",
        winnerPrize: winner ? winner.prize : 0,
        card: c.cardNo ? CARDS[c.cardNo - 1] : null,
        myCard: c.cardNo,
        inGame: c.cardNo > 0,
        balance: balanceOf(c),
        stake: STAKE,
        prize: prizeNow,
        housePercent: HOUSE_PERCENT,
        isAdmin: isAdmin,
        roster: isAdmin ? roster : undefined,
      })
    );
  });
}

setInterval(() => {
  if (state === "lobby") {
    if (playerCount() >= MIN_PLAYERS) {
      countdown--;
      if (countdown <= 0) startRound();
    } else {
      countdown = LOBBY_SECONDS;
    }
  } else if (state === "playing") {
    if (playerCount() === 0) {
      refundRound();
      backToLobby();
    } else {
      tick++;
      if (tick % CALL_SECONDS === 0) callNext();
    }
  } else if (state === "result") {
    countdown--;
    if (countdown <= 0) backToLobby();
  }
  broadcast();
}, 1000);

wss.on("connection", (ws) => {
  ws.wid = nextId++;
  ws.cardNo = 0;
  ws.authed = !BOT_TOKEN;
  ws.on("close", () => release(ws));
  ws.on("message", (m) => {
    let d;
    try {
      d = JSON.parse(m);
    } catch (e) {
      return;
    }
    if (d.type === "auth") return handleAuth(ws, d.initData);
    if (!ws.authed) return;
    if (d.type === "deposit") {
      // only the host can add (or remove) demo Birr
      if (!ws.tgId || !ADMINS.has(ws.tgId)) {
        sendTo(ws, { type: "notadmin" });
        return;
      }
      const amt = Math.trunc(Number(d.amount));
      const target = String(d.target || "").trim();
      if (
        !/^\d{1,20}$/.test(target) ||
        !Number.isFinite(amt) ||
        amt === 0 ||
        Math.abs(amt) > MAX_DEPOSIT
      ) {
        sendTo(ws, { type: "badamount" });
        return;
      }
      const cur = wallets[target] === undefined ? START_BALANCE : wallets[target];
      wallets[target] = Math.max(0, Math.min(MAX_BALANCE, cur + amt));
      console.log("HOST ADD", ws.tgId, "->", target, amt);
      broadcast();
    } else if (d.type === "pick" && state === "lobby") {
      const n = Number(d.n);
      if (!Number.isInteger(n) || n < 1 || n > MAX_CARDS) return;
      if (owners[n] && owners[n] !== ws) {
        sendTo(ws, { type: "taken" });
        return;
      }
      if (balanceOf(ws) < STAKE) {
        sendTo(ws, { type: "nofunds" });
        return;
      }
      release(ws);
      owners[n] = ws;
      ws.cardNo = n;
      broadcast();
    } else if (d.type === "bingo" && state === "playing" && ws.cardNo) {
      const card = CARDS[ws.cardNo - 1];
      const mine = new Set(card.flat());
      const src = Array.isArray(d.marks) ? d.marks : called;
      const marked = new Set(
        src.filter((n) => called.includes(n) && mine.has(n))
      );
      if (countLines(card, marked) >= LINES_TO_WIN) {
        balanceOf(ws);
        wallets[walletKey(ws)] = Math.min(
          MAX_BALANCE,
          wallets[walletKey(ws)] + roundPrize
        );
        finishRound({
          card: ws.cardNo,
          name: ws.tgName || "Player",
          prize: roundPrize,
        });
      } else {
        sendTo(ws, { type: "invalid" });
      }
    }
  });
  if (ws.authed) broadcast();
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("HodBingo running on " + PORT));
