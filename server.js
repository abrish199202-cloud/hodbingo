const express = require("express");
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const app = express();
app.use(express.static(__dirname));
app.use(express.json());
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Settings you can change in Render (Environment), not in this code
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const BOT_USERNAME = process.env.BOT_USERNAME || "HodBingoGame_bot";
const idList = (v) =>
  (v || "").split(",").map((s) => s.trim()).filter(Boolean);
const BLOCKED = new Set(idList(process.env.BLOCKED_IDS));
const ALLOWED = new Set(idList(process.env.ALLOWED_IDS));
const ADMINS = new Set(idList(process.env.ADMIN_IDS));
const INVITE_ONLY = process.env.ACCESS_MODE === "invite";
const WELCOME_BIRR = 10; // bonus for each new player who registers
const REF_EVERY = 5; // this many friends who register...
const REF_REWARD = 10; // ...give the referrer this many demo Birr
const HOST_USERNAME = /^[A-Za-z0-9_]{4,32}$/.test(process.env.HOST_USERNAME || "")
  ? process.env.HOST_USERNAME
  : "";
// Bank details shown to players on deposit
const HOST_NAME = "Abrham";
const CBE_ACCOUNT = "1000304541378";
const TELE_ACCOUNT = "0962458881";
const PUBLIC_URL = (
  process.env.PUBLIC_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  "https://hodbingo.onrender.com"
).replace(/\/$/, "");

// Channel that players must join before they register
const CHANNEL = "@hodbingo";
const joinMarkup = {
  inline_keyboard: [
    [{ text: "📢 Join Channel", url: "https://t.me/hodbingo" }],
    [{ text: "✅ I Joined", callback_data: "check_join" }],
  ],
};

async function isMember(userId) {
  const r = await tg("getChatMember", {
    chat_id: CHANNEL,
    user_id: userId,
  });
  const status = r && r.result && r.result.status;
  return status === "member" || status === "administrator" || status === "creator";
}

const HOOK_SECRET = BOT_TOKEN
  ? crypto.createHash("sha256").update(BOT_TOKEN).digest("hex").slice(0, 40)
  : "";

// Database (Upstash Redis). Both settings come from Render (Environment).
const DB_URL = (process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const DB_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const DB_ON = !!(DB_URL && DB_TOKEN);
let dbOk = false;

const LOBBY_SECONDS = 30;
const CALL_SECONDS = 4;
const RESULT_SECONDS = 10;
const MIN_PLAYERS = 1; // testing now, later 2 or more
const LINES_TO_WIN = 2;
const MAX_CARDS = 200;
const MAX_CARDS_PER_PLAYER = 5;
const MIN_WITHDRAW = 300;

// DEMO BIRR ONLY: not real money
const STAKE = 10; // per card
const HOUSE_PERCENT = 20;
const START_BALANCE = 0;
const MAX_DEPOSIT = 10000;
const MAX_BALANCE = 100000;
const wallets = {};
const registered = {}; // telegram id -> true
const names = {}; // telegram id -> first name
const invites = {}; // telegram id -> number of friends who registered with their link
const refPending = {}; // new player's telegram id -> referrer's telegram id (until they register)
let houseTotal = 0;

let state = "lobby";
let countdown = LOBBY_SECONDS;
let pool = [];
let called = [];
let tick = 0;
let winner = null;
let nextId = 1;
let roundPrize = 0;
let roundHouse = 0;
let roundKeys = [];
let roundCost = {}; // wallet key -> Birr paid for this round
const owners = {}; // card number -> player connection

// ---------- Database helpers ----------
async function dbPipe(cmds) {
  if (!DB_ON || !cmds.length) return null;
  try {
    const r = await fetch(DB_URL + "/pipeline", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + DB_TOKEN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmds),
    });
    return await r.json();
  } catch (e) {
    console.log("DB FAIL", e.message);
    return null;
  }
}

function save(cmds) {
  if (dbOk && cmds.length) dbPipe(cmds);
}

async function loadDb() {
  if (!DB_ON) return;
  const res = await dbPipe([
    ["HGETALL", "wallets"],
    ["HGETALL", "registered"],
    ["HGET", "stats", "house"],
    ["HGETALL", "invites"],
  ]);
  if (!res || !Array.isArray(res) || !res[0] || res[0].error) {
    console.log("DB load failed");
    return;
  }
  const toObj = (arr) => {
    const o = {};
    for (let i = 0; i + 1 < arr.length; i += 2) o[arr[i]] = arr[i + 1];
    return o;
  };
  const w = toObj(res[0].result || []);
  const r = toObj((res[1] && res[1].result) || []);
  Object.keys(wallets).forEach((k) => delete wallets[k]);
  Object.keys(registered).forEach((k) => delete registered[k]);
  Object.keys(w).forEach((k) => {
    wallets[k] = Number(w[k]) || 0;
  });
  Object.keys(r).forEach((k) => {
    registered[k] = true;
    try {
      const rec = JSON.parse(r[k]);
      if (rec && rec.n) names[k] = rec.n;
    } catch (e) {}
  });
  const inv = toObj((res[3] && res[3].result) || []);
  Object.keys(inv).forEach((k) => {
    invites[k] = Number(inv[k]) || 0;
  });
  houseTotal = Number(res[2] && res[2].result) || 0;
  dbOk = true;
  console.log(
    "DB loaded:",
    Object.keys(wallets).length,
    "wallets,",
    Object.keys(registered).length,
    "registered"
  );
}

// Writes one history line for a player
function histCmd(key, d, b, w) {
  const entry = JSON.stringify({ t: Date.now(), d: d, b: b, w: w });
  return ["LPUSH", "hist:" + key, entry];
}

// Changes a balance, saves it and writes a history line
function addBalance(key, delta, why, batch) {
  const cur = wallets[key] === undefined ? START_BALANCE : wallets[key];
  const next = Math.max(0, Math.min(MAX_BALANCE, cur + delta));
  wallets[key] = next;
  if (String(key).startsWith("anon")) return next;
  const cmds = [
    ["HSET", "wallets", String(key), String(next)],
    histCmd(key, next - cur, next, why),
  ];
  if (batch) cmds.forEach((c) => batch.push(c));
  else save(cmds);
  return next;
}

// Host only: last hour of activity for one player
async function historyFor(id) {
  const name = names[id] || "Player";
  if (!dbOk) return { type: "history", id, name, rows: [], note: "Database not connected." };
  const res = await dbPipe([["LRANGE", "hist:" + id, "0", "199"]]);
  const cutoff = Date.now() - 60 * 60 * 1000;
  const rows = ((res && res[0] && res[0].result) || [])
    .map((s) => {
      try {
        return JSON.parse(s);
      } catch (e) {
        return null;
      }
    })
    .filter((e) => e && e.t >= cutoff);
  return { type: "history", id, name, rows };
}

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

// The 4 corner squares are all called or marked
function cornersOk(card, marked) {
  const ok = (c, r) => card[c][r] === 0 || marked.has(card[c][r]);
  return ok(0, 0) && ok(0, 4) && ok(4, 0) && ok(4, 4);
}

// A card wins with 2 lines, OR the 4 corners plus at least 1 line
function winsCard(card, marked) {
  const lines = countLines(card, marked);
  return lines >= LINES_TO_WIN || (cornersOk(card, marked) && lines >= 1);
}

function walletKey(ws) {
  return ws.tgId || "anon" + ws.wid;
}

function balanceOf(ws) {
  const k = walletKey(ws);
  if (wallets[k] === undefined) wallets[k] = START_BALANCE;
  return wallets[k];
}

// Auto marking ON: up to 5 cards. Auto marking OFF (manual): only 1 card.
function maxFor(ws) {
  return ws.manual ? 1 : MAX_CARDS_PER_PLAYER;
}

function sendTo(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

// Cards are owned per card number. A player can hold up to the limit for their mode.
function removeCard(ws, n) {
  if (owners[n] === ws) delete owners[n];
  ws.cards = (ws.cards || []).filter((x) => x !== n);
}

function release(ws) {
  (ws.cards || []).forEach((n) => {
    if (owners[n] === ws) delete owners[n];
  });
  ws.cards = [];
}

// Every connection that currently holds at least one card
function lobbyPlayers() {
  const set = new Set();
  Object.values(owners).forEach((w) => set.add(w));
  return Array.from(set);
}

function playerCount() {
  return lobbyPlayers().length;
}

// Is the host connected to the game right now?
function hostOnline() {
  let on = false;
  wss.clients.forEach((c) => {
    if (c.authed && c.tgId && ADMINS.has(c.tgId)) on = true;
  });
  return on;
}

// ---------- Telegram bot chat ----------
async function tg(method, body) {
  try {
    const r = await fetch(
      "https://api.telegram.org/bot" + BOT_TOKEN + "/" + method,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {}),
      }
    );
    const j = await r.json();
    if (!j.ok) console.log("TG ERROR", method, j.description);
    return j;
  } catch (e) {
    console.log("TG FAIL", method, e.message);
  }
}

function say(chatId, text, markup) {
  const b = { chat_id: chatId, text: text };
  if (markup) b.reply_markup = markup;
  return tg("sendMessage", b);
}

const playMarkup = () => ({
  inline_keyboard: [[{ text: "🎮 Start Game", web_app: { url: PUBLIC_URL } }]],
});

const hostLine = HOST_USERNAME ? "\n\nNeed help? Contact: @" + HOST_USERNAME : "";

const contactMarkup = {
  keyboard: [[{ text: "✅ Share Contact to Register", request_contact: true }]],
  resize_keyboard: true,
  one_time_keyboard: true,
};

// Bank choice buttons. prefix is "dep" (deposit) or "wd" (withdraw).
const bankMarkup = (prefix) => ({
  inline_keyboard: [
    [
      { text: "🏦 CBE (ሲቢኢ)", callback_data: prefix + "_cbe" },
      { text: "📞 TeleBirr (ቴሌብር)", callback_data: prefix + "_tele" },
    ],
    [{ text: "❌ መሰረዝ", callback_data: "cancel" }],
  ],
});

// Welcome shown when a new person presses /start (exact wording, with the bonus amount)
function welcomeText() {
  return (
    "🎉 እንኳን ወደ ሆድ  ቢንጎ በደህና መጡ!\n\n" +
    "ሆድ  ቢንጎ አዲሱ የቀጥታ የቢንጎ ጨዋታ ነው — እውነተኛ ሽልማት፣ ቀጥታ ዙሮች እና ደስታ! 🎮\n\n" +
    "🎁 አሁኑኑ ይመዝገቡ እና " + WELCOME_BIRR + " demo Birr የእንኳን ደህና መጡ ቦነስ ያግኙ!\n\n" +
    "ለመጀመር ከታች ባለው ቁልፍ ስልክ ቁጥርዎን ለመላክ ይንኩ"
  );
}

function askRegister(chatId, name) {
  return say(
    chatId,
    "Hello, " + name + "! 👋\nPlease share your phone number to register your account:",
    contactMarkup
  );
}

// Sends the host a short message with the player's name, ID and balance
async function notifyHost(from, kind) {
  if (!BOT_TOKEN) return;
  const who = (from.first_name || "Player") + (from.last_name ? " " + from.last_name : "");
  const uname = from.username ? " (@" + from.username + ")" : "";
  const id = String(from.id);
  const bal = wallets[id] === undefined ? START_BALANCE : wallets[id];
  const text =
    who + uname + "\n" +
    "ID: " + id + "\n" +
    "Balance: " + bal + " Birr\n" +
    "Asks to " + kind + " demo Birr.";
  for (const hid of Array.from(ADMINS)) {
    await say(hid, text);
  }
}

// Forwards a typed message or pasted SMS to the host, with the bank if the player chose one
async function forwardToHost(from, text, bank) {
  if (!BOT_TOKEN) return;
  const who = (from.first_name || "Player") + (from.last_name ? " " + from.last_name : "");
  const uname = from.username ? " (@" + from.username + ")" : "";
  const label = bank ? " [via " + bank + "]" : "";
  const msg = "✉️ Message from " + who + uname + label + "\nID: " + from.id + "\n\n" + text;
  for (const hid of Array.from(ADMINS)) {
    await say(hid, msg);
  }
}

// ---------- Referral: invite friends, get a bonus every 5 registered friends ----------
// Counts one invite for the referrer and pays the bonus when a full set of friends is reached.
async function creditReferral(refBy, friendName) {
  invites[refBy] = (invites[refBy] || 0) + 1;
  const cnt = invites[refBy];
  save([["HSET", "invites", String(refBy), String(cnt)]]);
  let msg = "👥 " + friendName + " joined with your invite link.\nInvited so far: " + cnt + ".";
  if (cnt % REF_EVERY === 0) {
    addBalance(refBy, REF_REWARD, "referral");
    msg += "\n🎁 Bonus: +" + REF_REWARD + " demo Birr!";
  }
  const left = REF_EVERY - (cnt % REF_EVERY);
  msg += "\nInvites left for your next " + REF_REWARD + " Birr bonus: " + left;
  await say(refBy, msg);
}

// ---------- Deposit flow: choose bank, see account info, then send the SMS ----------
const depState = {}; // telegram id -> "CBE" or "TeleBirr"
const cbeWait = {}; // telegram id -> { ref, text } waiting for the amount the player deposited

function depositText(bank) {
  const isCbe = bank === "CBE";
  const acc = isCbe ? CBE_ACCOUNT : TELE_ACCOUNT;
  const title = isCbe ? "CBE (ሲቢኢ) አካውንት" : "TeleBirr (ቴሌብር) አካውንት";
  return (
    "🏦 የባንክ መረጃ\n\n" +
    title + "\n" +
    HOST_NAME + " - " + acc + "\n\n" +
    "መመሪያ\n" +
    "1. ከላይ ባለው አካውንት ገንዘቡን ያስገቡ።\n" +
    "2. ብሩን ስትልኩ ከባንኩ የሚደርስዎትን ሙሉ የአጭር የጽሁፍ መልእክት (SMS) ኮፒ ያድርጉ።\n" +
    "ዝቅተኛ ማስገባት የሚቻለው 50 ብር ብቻ ነው።\n\n" +
    "እባክዎን የደረሰዎትን ሙሉ SMS መልእክት ከታች ባለው መልእክት መላኪያ ላይ ፔስት አድርገው ይላኩ!\n" +
    hostLine
  );
}

function showDepositMenu(chatId) {
  return say(chatId, "እባክዎን ተመራጭ የመላኪያ መንገድ (ባንክ) ይምረጡ:", bankMarkup("dep"));
}

function showDepositInfo(chatId, id, bank) {
  depState[id] = bank;
  return say(chatId, depositText(bank));
}

// ---------- Deposits: TeleBirr is automatic when the host's SMS is stored, CBE is confirmed by the host ----------
// The host's phone stores each received TeleBirr SMS through /sms (header x-sms-secret).
const SMS_SECRET = process.env.SMS_SECRET || "";

// Reads the reference and amount from a TeleBirr SMS (English or Amharic), or a bare transaction number
function parseTele(raw) {
  const t = String(raw || "").replace(/\s+/g, " ").trim();
  if (/^[A-Z0-9]{8,14}$/i.test(t)) {
    return { ref: t.toUpperCase(), amount: null, received: false };
  }
  const ref = (
    t.match(/transaction (?:number|id)(?: is)?[:\s]*([A-Z0-9]{8,14})/i) ||
    t.match(/ቁጥርዎ\s*([A-Z0-9]{8,14})/i) ||
    []
  )[1];
  if (!ref) return null;
  const m =
    t.match(/ETB\s*([\d,]+(?:\.\d{1,2})?)/i) ||
    t.match(/([\d,]+(?:\.\d{1,2})?)\s*(?:ETB|ብር)/i) ||
    [];
  const a = parseFloat((m[1] || "").replace(/,/g, ""));
  return {
    ref: ref.toUpperCase(),
    amount: a > 0 ? a.toFixed(2) : null,
    received: /You have received/i.test(t),
  };
}

// Reference number from a CBE SMS. If none is found, a fingerprint of the text is used.
function cbeRef(t) {
  const s = String(t || "");
  const m = s.match(/(?:ref|reference|transaction|txn|ቁጥር)[^A-Za-z0-9]{0,15}([A-Za-z0-9]{6,})/i);
  if (m) return m[1].toUpperCase();
  return "CBE" + crypto.createHash("sha1").update(s).digest("hex").slice(0, 10).toUpperCase();
}

// Credits a player once for a transaction key such as "TELEBIRR:DL606IOZBG" or "CBE:..."
async function creditTele(id, key, amountStr) {
  const used = await dbPipe([["SET", "used:" + key, id, "NX"]]);
  if (!used || !used[0] || used[0].result !== "OK") return null;
  const bank = key.split(":")[0];
  const label = bank === "CBE" ? "CBE" : "TeleBirr";
  const bal = addBalance(id, Number(amountStr), "deposit " + label);
  return "✅ " + amountStr + " Birr added via " + label + ".\nBalance: " + bal + " Birr";
}

// Sends a deposit request to the host with Confirm / Reject buttons
async function submitClaim(from, bank, ref, text, amount, note) {
  const id = String(from.id);
  const key = bank + ":" + ref;
  const usedBefore = await dbPipe([["GET", "used:" + key]]);
  if (usedBefore && usedBefore[0] && usedBefore[0].result)
    return "❌ This transaction was already used.";
  const set = await dbPipe([["SET", "claim:" + key,
    JSON.stringify({ id: id, amount: amount, ref: ref, bank: bank }), "NX", "EX", "172800"]]);
  if (!set || !set[0] || set[0].result !== "OK")
    return "⏳ This transaction is already waiting for the host to confirm.";
  const who = names[id] || from.first_name || "Player";
  for (const hid of Array.from(ADMINS)) {
    await tg("sendMessage", {
      chat_id: hid,
      text: "💳 " + bank + " deposit request\n" + who + " (ID " + id + ")\n" +
        "Amount: " + amount + " Birr\nReference: " + ref + "\n" + note +
        "\n\n" + String(text || "").slice(0, 300),
      reply_markup: { inline_keyboard: [[
        { text: "✅ Confirm", callback_data: "ok:" + key },
        { text: "❌ Reject", callback_data: "no:" + key },
      ]] },
    });
  }
  return "⏳ Your request was sent to the host. Your balance will be added as soon as it is confirmed.";
}

// TeleBirr: credit now if the host's SMS is stored, otherwise send a request to the host
async function claimDeposit(from, userText) {
  if (!dbOk) return "⚠️ Deposit is temporarily unavailable.";
  const id = String(from.id);
  const p = parseTele(userText);
  if (!p || p.received)
    return "❌ I could not read this message. Please paste the SMS you received when you PAID.";
  const key = "TELEBIRR:" + p.ref;
  const g = await dbPipe([["GET", "dep:" + key]]);
  const raw = g && g[0] && g[0].result;
  if (raw) {
    const dep = JSON.parse(raw);
    if (Number(dep.amount) <= MAX_DEPOSIT) {
      const text = await creditTele(id, key, dep.amount);
      if (!text) return "❌ This transaction was already used.";
      for (const hid of Array.from(ADMINS)) {
        await say(hid, "💰 Auto deposit: " + dep.amount + " Birr to " + (names[id] || "Player") +
          " (ID " + id + ") via TeleBirr (" + p.ref + ")");
      }
      return text;
    }
  }
  if (!p.amount) return "❌ I could not find the amount. Paste the full SMS.";
  return submitClaim(from, "TELEBIRR", p.ref, userText, p.amount,
    raw ? "✔ Seen in host SMS" : "⚠ Not seen in host SMS yet");
}

// Stores a received TeleBirr SMS from the host's phone, and credits a waiting claim automatically
async function storeTeleSms(message) {
  const p = parseTele(message);
  if (!p || !p.received || !p.amount) return false;
  const key = "TELEBIRR:" + p.ref;
  await dbPipe([["SET", "dep:" + key,
    JSON.stringify({ amount: p.amount, ts: Date.now() }), "NX", "EX", "172800"]]);
  const w = await dbPipe([["GET", "claim:" + key]]);
  const raw = w && w[0] && w[0].result;
  if (raw && Number(p.amount) <= MAX_DEPOSIT) {
    const c = JSON.parse(raw);
    const text = await creditTele(c.id, key, p.amount);
    if (text) {
      await dbPipe([["DEL", "claim:" + key]]);
      await say(c.id, text, playMarkup());
      for (const hid of Array.from(ADMINS)) {
        await say(hid, "💰 Auto deposit: " + p.amount + " Birr to " +
          (names[c.id] || "Player") + " (ID " + c.id + ") via TeleBirr (" + p.ref + ")");
      }
    }
  }
  return true;
}

// The SMS route logs each request, then accepts only the correct secret header.
app.post("/sms", async (req, res) => {
  const msg = String((req.body && req.body.message) || "");
  const secretOk = !!SMS_SECRET && req.get("x-sms-secret") === SMS_SECRET;
  console.log("SMS HIT secret=" + secretOk + " length=" + msg.length + " start=" + msg.slice(0, 40));
  if (!secretOk) {
    return res.sendStatus(403);
  }
  try {
    const stored = await storeTeleSms(msg);
    console.log("SMS STORED=" + stored + " parsed=" + JSON.stringify(parseTele(msg)));
  } catch (e) {
    console.log("SMS FAIL", e.message);
  }
  res.sendStatus(200);
});

// ---------- Withdrawal flow: choose bank, account, amount, then host notification ----------
const wdState = {}; // telegram id -> { step, bank, account }

// Checks the account format for the chosen bank
function validAccount(bank, s) {
  if (bank === "CBE") return /^1000\d{9}$/.test(s);
  return /^09\d{8}$/.test(s);
}

function showWithdrawMenu(chatId, id) {
  const bal = wallets[id] === undefined ? START_BALANCE : wallets[id];
  if (bal < MIN_WITHDRAW) {
    return say(chatId, "Your balance is under " + MIN_WITHDRAW + " Birr. You can't withdraw yet.\nየአካውንትዎ ቀሪ ሒሳብ ከ" + MIN_WITHDRAW + " ብር በታች ነው።");
  }
  return say(chatId, "🏧 ገንዘብ ለማውጣት ባንክ ይምረጡ:\nSelect the bank for your withdrawal:", bankMarkup("wd"));
}

function startWithdraw(chatId, id, bank) {
  const bal = wallets[id] === undefined ? START_BALANCE : wallets[id];
  if (bal < MIN_WITHDRAW) {
    return say(chatId, "Your balance is under " + MIN_WITHDRAW + " Birr. You can't withdraw yet.\nየአካውንትዎ ቀሪ ሒሳብ ከ" + MIN_WITHDRAW + " ብር በታች ነው።");
  }
  wdState[id] = { step: "account", bank: bank };
  const label = bank === "CBE" ? "CBE" : "tele";
  return say(chatId, "🏧 " + label + " አካውንትዎን ያስገቡ:");
}

async function notifyWithdraw(from, amt, bank, account, bal) {
  const who = (from.first_name || "Player") + (from.last_name ? " " + from.last_name : "");
  const uname = from.username ? " (@" + from.username + ")" : "";
  const msg =
    "🏧 WITHDRAW REQUEST\n" +
    who + uname + "\n" +
    "ID: " + from.id + "\n" +
    "Balance: " + bal + " Birr\n" +
    "Requested: " + amt + " Birr\n" +
    "Bank: " + bank + "\n" +
    "Account: " + account;
  for (const hid of Array.from(ADMINS)) {
    await say(hid, msg);
  }
}

// After a valid account, the player can cancel or continue with the amount
const continueMarkup = () => ({
  inline_keyboard: [
    [{ text: "➡️ Continue (ቀጥል)", callback_data: "wd_continue" }],
    [{ text: "❌ Cancel (መሰረዝ)", callback_data: "cancel" }],
  ],
});

async function handleCallback(q) {
  if (!q || !q.from || !q.message) return;
  const chatId = q.message.chat.id;
  const id = String(q.from.id);
  await tg("answerCallbackQuery", { callback_query_id: q.id });
  const d = q.data || "";

  // host pressed Confirm or Reject on a deposit request
  if (d.startsWith("ok:") || d.startsWith("no:")) {
    if (!ADMINS.has(id)) return;
    const key = d.slice(3);
    const g = await dbPipe([["GET", "claim:" + key]]);
    const raw = g && g[0] && g[0].result;
    if (!raw) return say(chatId, "This request was already handled or expired.");
    const c = JSON.parse(raw);
    await dbPipe([["DEL", "claim:" + key]]);
    if (d.startsWith("no:")) {
      await say(c.id, "❌ Your deposit (" + c.ref + ") was not confirmed. Contact the host if this is wrong.");
      return say(chatId, "Rejected " + c.ref);
    }
    const text = await creditTele(c.id, key, c.amount);
    if (!text) return say(chatId, "Already credited.");
    await say(c.id, text, playMarkup());
    return say(chatId, "Confirmed " + c.ref + " for ID " + c.id + " (" + c.amount + " Birr)");
  }

  // "I Joined" button: check channel membership, then show the welcome
  if (d === "check_join") {
    if (registered[id]) return say(chatId, "You're already registered. Tap /play to start.");
    if (await isMember(id)) return say(chatId, welcomeText(), contactMarkup);
    return say(chatId, "❌ You have not joined the channel yet. Join it, then tap “I Joined” again.", joinMarkup);
  }

  if (!registered[id]) return askRegister(chatId, q.from.first_name || "Player");
  if (d === "cancel") {
    delete wdState[id];
    delete depState[id];
    delete cbeWait[id];
    return say(chatId, "❌ ተሰርዟል / Cancelled. Tap /play to start.");
  }
  if (d === "dep" || d === "dep_menu") return showDepositMenu(chatId);
  if (d === "dep_cbe") return showDepositInfo(chatId, id, "CBE");
  if (d === "dep_tele") return showDepositInfo(chatId, id, "TeleBirr");
  if (d === "wd" || d === "wd_menu") return showWithdrawMenu(chatId, id);
  if (d === "wd_cbe") return startWithdraw(chatId, id, "CBE");
  if (d === "wd_tele") return startWithdraw(chatId, id, "TeleBirr");
  if (d === "wd_continue") {
    const st = wdState[id];
    if (!st || !st.account) return say(chatId, "Please start again with /withdrawal.");
    st.step = "amount";
    const bal = wallets[id] === undefined ? START_BALANCE : wallets[id];
    return say(
      chatId,
      "How many demo Birr do you want to withdraw? (minimum " + MIN_WITHDRAW + ", your balance is " + bal + ")\nምን ያክል ብር ነው ወጭ ማረግ የፈለጉ (ዝቅተኛ ማውጣት የሚቻል " + MIN_WITHDRAW + " ብር , አሁን ያለው መጠን " + bal + " ነው)"
    );
  }
  return showDepositMenu(chatId);
}

const LABELS = {
  entry: "Game entry",
  win: "Won the round",
  lost: "Lost the round",
  refund: "Refund",
  host: "Added by host",
  bonus: "Welcome bonus",
  referral: "Referral bonus",
  "deposit TeleBirr": "Deposit (TeleBirr)",
  "deposit CBE": "Deposit (CBE)",
};

async function handleUpdate(u) {
  if (u && u.callback_query) return handleCallback(u.callback_query);
  const m = u && u.message;
  if (!m || !m.from || !m.chat || m.chat.type !== "private") return;
  const id = String(m.from.id);
  const chatId = m.chat.id;
  const name = m.from.first_name || m.from.username || "Player";
  if (BLOCKED.has(id)) return;
  names[id] = name;

  // the player shared a contact
  if (m.contact) {
    if (m.contact.user_id && String(m.contact.user_id) === id) {
      const first = !registered[id];
      registered[id] = true;
      let bonus = "";
      if (first) {
        save([
          [
            "HSET",
            "registered",
            id,
            JSON.stringify({ n: name, p: m.contact.phone_number, t: Date.now() }),
          ],
        ]);
        if (WELCOME_BIRR > 0) {
          addBalance(id, WELCOME_BIRR, "bonus");
          bonus = " You've been credited with " + WELCOME_BIRR + " demo Birr.";
        }
        // this new player came from someone's invite link: count it for the referrer
        const refBy = refPending[id];
        delete refPending[id];
        if (refBy && refBy !== id && registered[refBy]) {
          await creditReferral(refBy, name);
        }
      }
      await say(
        chatId,
        "✅ Registration successful!" + bonus + "\nTap below to start playing:",
        playMarkup()
      );
    } else {
      await say(chatId, "Please share your own contact using the button below.", contactMarkup);
    }
    return;
  }

  const text = (m.text || "").trim();
  const parts = text.split(/\s+/);
  const cmd = parts[0].split("@")[0].toLowerCase();

  if (cmd === "/start") {
    // remember who invited this person (link looks like ?start=ref_123)
    const payload = parts[1] || "";
    if (payload.startsWith("ref_") && !registered[id]) {
      const rid = payload.slice(4);
      if (/^\d{1,20}$/.test(rid) && rid !== id) refPending[id] = rid;
    }
    if (!registered[id]) {
      if (await isMember(id)) return say(chatId, welcomeText(), contactMarkup);
      return say(
        chatId,
        "እባክዎን በመጀመሪያ ቻናላችን ይቀላቀሉ።\n\nከተቀላቀሉ በኋላ “I Joined” ይንኩ።",
        joinMarkup
      );
    }
    return say(chatId, "Welcome back, " + name + "! 👋\nTap below to start playing:", playMarkup());
  }
  if (!registered[id]) return askRegister(chatId, name);

  // a typed command cancels any unfinished deposit or withdrawal step
  if (text.startsWith("/")) {
    delete wdState[id];
    delete depState[id];
    delete cbeWait[id];
  }

  if (cmd === "/cancel") {
    return say(chatId, "❌ ተሰርዟል / Cancelled. Tap /play to start.");
  }
  if (cmd === "/play") {
    return say(chatId, "Tap below to play:", playMarkup());
  }
  if (cmd === "/invite" || cmd === "/link") {
    const cnt = invites[id] || 0;
    const left = REF_EVERY - (cnt % REF_EVERY);
    const link = "https://t.me/" + BOT_USERNAME + "?start=ref_" + id;
    return say(
      chatId,
      "👥 Your invite link:\n" + link +
        "\n\nይሄን ሊንክ ለጓደኛዎ በማጋራት ተጨማሪ ቦነስ ያግኙ" +
        "\n\nShare it with friends. Each friend who registers with your link counts once." +
        "\n\nInvited so far: " + cnt +
        "\nInvites left for your next " + REF_REWARD + " Birr bonus: " + left +
        "\n\nBonus: " + REF_REWARD + " demo Birr for every " + REF_EVERY + " friends who register."
    );
  }
  if (cmd === "/balance") {
    const b = wallets[id] === undefined ? START_BALANCE : wallets[id];
    let extra = "";
    if (dbOk) {
      const res = await dbPipe([["LRANGE", "hist:" + id, "0", "4"]]);
      const rows = (res && res[0] && res[0].result) || [];
      if (rows.length) {
        const lines = rows
          .map((s) => {
            try {
              const e = JSON.parse(s);
              const when = new Date(e.t + 3 * 3600 * 1000)
                .toISOString()
                .slice(5, 16)
                .replace("T", " ");
              return when + "  " + (e.d > 0 ? "+" : "") + e.d + " Birr  " + (LABELS[e.w] || e.w);
            } catch (err) {
              return "";
            }
          })
          .filter(Boolean);
        if (lines.length) extra = "\n\nLast activity (Ethiopia time):\n" + lines.join("\n");
      }
    }
    return say(chatId, "💰 Your demo balance: " + b + " Birr" + extra);
  }
  if (cmd === "/deposit") {
    return showDepositMenu(chatId);
  }
  if (cmd === "/withdrawal" || cmd === "/withdraw") {
    return showWithdrawMenu(chatId, id);
  }

  // answers to the withdrawal steps (account, then amount)
  if (wdState[id] && text && !text.startsWith("/")) {
    const st = wdState[id];
    const bal = wallets[id] === undefined ? START_BALANCE : wallets[id];
    if (st.step === "account") {
      const acc = text.replace(/\s+/g, "");
      if (!validAccount(st.bank, acc)) {
        return say(chatId, "❌ ይህ አካውንት የለም (This account doesn't exist)");
      }
      st.account = acc;
      return say(chatId, "✅ Account accepted. Choose what to do next:", continueMarkup());
    }
    const amt = Math.trunc(Number(text));
    if (!Number.isFinite(amt) || amt < MIN_WITHDRAW || amt > bal) {
      return say(chatId, "Please type a number from " + MIN_WITHDRAW + " up to your balance (" + bal + ").\nበቂ መጠን የለም");
    }
    const bank = st.bank;
    const account = st.account;
    delete wdState[id];
    await notifyWithdraw(m.from, amt, bank, account, bal);
    return say(chatId, "✅ Your withdrawal request was sent to the host.\nገንዘቡ ወጭ እየተደረገ ነው እባክዎ ትንሽ ይጠብቁ");
  }

  const bank = depState[id];

  // CBE: the player sends the SMS first, then the amount they deposited
  if (bank === "CBE" && text && !text.startsWith("/")) {
    if (cbeWait[id]) {
      const amt = Number(text.replace(/,/g, "").trim());
      if (!Number.isFinite(amt) || amt <= 0 || amt > MAX_DEPOSIT)
        return say(chatId, "Please type only the amount in Birr, for example 100.\nየብሩን መጠን ብቻ በቁጥር ይላኩ፣ ለምሳሌ 100");
      const w = cbeWait[id];
      delete cbeWait[id];
      delete depState[id];
      const reply = await submitClaim(m.from, "CBE", w.ref, w.text, amt.toFixed(2),
        "⚠ Check your CBE account before confirming");
      return say(chatId, reply);
    }
    const ref = cbeRef(text);
    cbeWait[id] = { ref: ref, text: text.slice(0, 300) };
    return say(chatId,
      "How much ETB did you deposit? Type only the amount, for example 100.\n" +
      "ምን ያክል ብር አስገቡ? የብሩን መጠን ብቻ ይላኩ፣ ለምሳሌ 100");
  }

  // TeleBirr: the player sends the SMS or transaction number and the amount is credited
  if (bank === "TeleBirr" && text && !text.startsWith("/")) {
    const reply = await claimDeposit(m.from, text);
    if (reply.startsWith("✅")) {
      delete depState[id];
      return say(chatId, reply, playMarkup());
    }
    return say(chatId, reply);
  }

  // receipt photos or documents go to the host
  if (m.photo || m.document) {
    for (const hid of Array.from(ADMINS)) {
      await tg("forwardMessage", { chat_id: hid, from_chat_id: chatId, message_id: m.message_id });
      await say(hid, "📎 Receipt from " + name + " (ID: " + id + ")" + (bank ? " [via " + bank + "]" : ""));
    }
    return say(chatId, "✅ Your receipt was sent to the host.\nደረሰኝዎ ተልኳል።");
  }

  // any other typed message goes to the host
  if (text && !text.startsWith("/")) {
    await forwardToHost(m.from, text, bank);
    return say(chatId, "✅ Your message was sent to the host.\nመልእክትዎ ለአስተዳዳሪው ተልኳል።");
  }
  return say(chatId, "Please choose a command from the Menu, or tap /play to start.");
}

if (BOT_TOKEN) {
  app.post("/tg/" + HOOK_SECRET, (req, res) => {
    if (req.get("x-telegram-bot-api-secret-token") !== HOOK_SECRET) {
      return res.sendStatus(403);
    }
    res.sendStatus(200);
    handleUpdate(req.body).catch((e) => console.log("UPDATE ERROR", e.message));
  });
}

async function setupBot() {
  if (!BOT_TOKEN) return;
  if (typeof fetch !== "function") {
    console.log("This Node version has no fetch, bot chat features are off.");
    return;
  }
  await tg("setWebhook", {
    url: PUBLIC_URL + "/tg/" + HOOK_SECRET,
    secret_token: HOOK_SECRET,
    allowed_updates: ["message", "callback_query"],
  });
  await tg("setMyCommands", {
    commands: [
      { command: "start", description: "Start the bot" },
      { command: "play", description: "🎮 Play Game" },
      { command: "balance", description: "💰 Check Balance" },
      { command: "invite", description: "👥 My invite link" },
      { command: "deposit", description: "💵 Deposit" },
      { command: "withdrawal", description: "🏧 Withdraw" },
      { command: "cancel", description: "❌ Cancel" },
    ],
  });
  await tg("setChatMenuButton", { menu_button: { type: "commands" } });
  console.log("Bot chat is ready");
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
  // one connection per person: the old one gives up its cards
  wss.clients.forEach((c) => {
    if (c !== ws && c.tgId === id) {
      release(c);
      c.close();
    }
  });
  ws.authed = true;
  ws.tgId = id;
  ws.tgName = u.first_name || u.username || "Player";
  names[id] = ws.tgName;
  console.log("JOIN", id, ws.tgName, u.username || "");
  broadcast();
}

function startRound() {
  // the round starts only while the host is online
  if (!hostOnline()) {
    countdown = LOBBY_SECONDS;
    return;
  }
  // players who cannot pay for all their cards lose their cards
  const payers = [];
  lobbyPlayers().forEach((p) => {
    const cost = (p.cards || []).length * STAKE;
    if (cost > 0 && balanceOf(p) >= cost) {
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
  roundKeys = [];
  roundCost = {};
  let cardsSold = 0;
  const batch = [];
  payers.forEach((p) => {
    const k = walletKey(p);
    const cost = p.cards.length * STAKE;
    roundKeys.push(k);
    roundCost[k] = cost;
    cardsSold += p.cards.length;
    addBalance(k, -cost, "entry", batch);
  });
  save(batch);
  const potTotal = cardsSold * STAKE;
  roundPrize = potTotal - Math.floor((potTotal * HOUSE_PERCENT) / 100);
  roundHouse = potTotal - roundPrize;
  state = "playing";
  called = [];
  tick = 0;
  winner = null;
  pool = Array.from({ length: 75 }, (_, i) => i + 1);
}

function refundRound() {
  const batch = [];
  roundKeys.forEach((k) => addBalance(k, roundCost[k] || 0, "refund", batch));
  save(batch);
  roundKeys = [];
  roundCost = {};
}

function finishRound(w) {
  const n = roundKeys.length;
  state = "result";
  winner = w;
  countdown = RESULT_SECONDS;
  const cmds = [
    [
      "LPUSH",
      "rounds",
      JSON.stringify({
        t: Date.now(),
        n: n,
        prize: w ? w.prize : 0,
        house: w ? roundHouse : 0,
        card: w ? w.card : 0,
        who: w ? w.name : "",
        id: w ? w.id : "",
      }),
    ],
  ];
  if (w) {
    // every other player in this round gets a "Lost" line in their history
    roundKeys.forEach((k) => {
      if (k !== w.key) cmds.push(histCmd(k, 0, wallets[k] || 0, "lost"));
    });
    houseTotal += roundHouse;
    cmds.push(["HINCRBY", "stats", "house", String(roundHouse)]);
  }
  save(cmds);
  if (!w) refundRound();
}

function backToLobby() {
  state = "lobby";
  countdown = LOBBY_SECONDS;
  called = [];
  winner = null;
  roundPrize = 0;
  roundHouse = 0;
  roundKeys = [];
  roundCost = {};
  Object.keys(owners).forEach((k) => delete owners[k]);
  wss.clients.forEach((c) => {
    c.cards = [];
    c.marks = [];
    c.reachedAt = undefined;
    c.locked = false;
  });
}

function callNext() {
  if (pool.length === 0) return finishRound(null);
  const i = Math.floor(Math.random() * pool.length);
  called.push(pool.splice(i, 1)[0]);
  // a manual player who had a win and did not press BINGO before this call loses that chance
  wss.clients.forEach((c) => {
    if (c.reachedAt !== undefined && called.length > c.reachedAt) c.locked = true;
  });
}

function broadcast() {
  const taken = Object.keys(owners).map(Number);
  const potNow = taken.length * STAKE;
  const prizeNow =
    state === "lobby"
      ? potNow - Math.floor((potNow * HOUSE_PERCENT) / 100)
      : roundPrize;

  // list for the host: every player with a balance, online ones first
  let roster;
  let onlineCount = 0;
  const online = {};
  wss.clients.forEach((c) => {
    if (c.authed && c.tgId) {
      online[c.tgId] = c;
      onlineCount++;
    }
  });
  const hasAdmin = Object.keys(online).some((k) => ADMINS.has(k));
  if (hasAdmin) {
    const ids = new Set(Object.keys(wallets).filter((k) => !k.startsWith("anon")));
    Object.keys(online).forEach((k) => ids.add(k));
    roster = Array.from(ids).map((k) => ({
      id: k,
      name: names[k] || (online[k] && online[k].tgName) || "Player",
      balance: wallets[k] === undefined ? START_BALANCE : wallets[k],
      online: !!online[k],
      card: online[k] && online[k].cards ? online[k].cards.join(", ") : "",
    }));
    roster.sort((a, b) => (b.online - a.online) || (b.balance - a.balance));
    roster = roster.slice(0, 300);
  }

  const host = hostOnline();
  wss.clients.forEach((c) => {
    if (c.readyState !== 1 || !c.authed) return;
    const isAdmin = !!c.tgId && ADMINS.has(c.tgId);
    const myCards = c.cards || [];
    c.send(
      JSON.stringify({
        type: "state",
        state,
        countdown,
        called,
        players: playerCount(),
        taken,
        hostOnline: host,
        winner: winner ? "Card " + winner.card : null,
        winnerName: winner ? winner.name : "",
        winnerPrize: winner ? winner.prize : 0,
        winnerCells: winner ? CARDS[winner.card - 1] : null,
        youWon: !!winner && winner.key === walletKey(c),
        myCards: myCards,
        cards: myCards.map((n) => ({ n: n, grid: CARDS[n - 1] })),
        inGame: myCards.length > 0,
        locked: !!c.locked,
        balance: balanceOf(c),
        stake: STAKE,
        maxCards: maxFor(c),
        prize: prizeNow,
        housePercent: HOUSE_PERCENT,
        isAdmin: isAdmin,
        roster: isAdmin ? roster : undefined,
        houseTotal: isAdmin ? houseTotal : undefined,
        onlineCount: isAdmin ? onlineCount : undefined,
      })
    );
  });
}

setInterval(() => {
  if (state === "lobby") {
    if (playerCount() >= MIN_PLAYERS && hostOnline()) {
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
  ws.cards = []; // card numbers this player holds
  ws.manual = false; // true when this player marks numbers by hand
  ws.marks = [];
  ws.reachedAt = undefined; // called-count when the player first had a win (manual mode)
  ws.locked = false; // true once the chance has passed this round
  ws.authed = !BOT_TOKEN;
  ws.on("close", () => release(ws));
  ws.on("message", async (m) => {
    let d;
    try {
      d = JSON.parse(m);
    } catch (e) {
      return;
    }
    if (d.type === "auth") return handleAuth(ws, d.initData);
    if (!ws.authed) return;
    if (d.type === "history") {
      // only the host can see another player's history
      if (!ws.tgId || !ADMINS.has(ws.tgId)) {
        sendTo(ws, { type: "notadmin" });
        return;
      }
      const id = String(d.id || "").trim();
      if (!/^\d{1,20}$/.test(id)) return;
      sendTo(ws, await historyFor(id));
      return;
    }
    if (d.type === "mark") {
      // manual mode: the client tells us which numbers the player has marked
      ws.manual = !d.auto;
      // switching to manual in the lobby keeps only the first card
      if (state === "lobby" && ws.cards.length > maxFor(ws)) {
        ws.cards.slice(maxFor(ws)).forEach((n) => removeCard(ws, n));
        broadcast();
      }
      ws.marks = Array.isArray(d.marks) ? d.marks.map(Number) : [];
      if (ws.manual && state === "playing" && ws.cards.length && ws.reachedAt === undefined) {
        const set = new Set(ws.marks.filter((n) => called.includes(n)));
        const anyWin = ws.cards.some((cn) => winsCard(CARDS[cn - 1], set));
        if (anyWin) ws.reachedAt = called.length;
      }
      return;
    }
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
      const newBalance = addBalance(target, amt, "host");
      console.log("HOST ADD", ws.tgId, "->", target, amt);
      broadcast();

      if (amt >= 100) {
        await say(
          target,
          "🎉 እንኳን ደህና መጡ! ሽልማትዎ ተቀብለዋል።\n\n" +
          "💵 የተቀበሉት መጠን: " + amt + " ብር\n" +
          "💰 አሁን ያለዎት ሒሳብ: " + newBalance + " ብር\n\n" +
          "ጨዋታውን ይቀጥሉ!"
        );
      }

      if (amt <= -100) {
        await say(
          target,
          "✅ ወጪዎ ተጠናቋል።\n\n" +
          "💵 የተቀበሉት መጠን: " + Math.abs(amt) + " ብር\n" +
          "💰 አሁን ያለዎት ሒሳብ: " + newBalance + " ብር\n\n" +
          "እንኳን ደህና መጡ!"
        );
      }

    } else if (d.type === "pick" && state === "lobby") {
      const n = Number(d.n);
      if (!Number.isInteger(n) || n < 1 || n > MAX_CARDS) return;
      // tapping one of your own cards again removes it
      if (ws.cards.includes(n)) {
        removeCard(ws, n);
        broadcast();
        return;
      }
      if (owners[n] && owners[n] !== ws) {
        sendTo(ws, { type: "taken" });
        return;
      }
      if (ws.cards.length >= maxFor(ws)) {
        sendTo(ws, { type: "maxcards" });
        return;
      }
      if (balanceOf(ws) < (ws.cards.length + 1) * STAKE) {
        sendTo(ws, { type: "nofunds" });
        return;
      }
      owners[n] = ws;
      ws.cards.push(n);
      broadcast();
    } else if (d.type === "bingo" && state === "playing" && ws.cards.length) {
      if (ws.manual && ws.locked) {
        sendTo(ws, { type: "missed" });
        return;
      }
      const src = Array.isArray(d.marks) ? d.marks : called;
      const set = new Set(src.filter((n) => called.includes(n)));
      // the player can press BINGO on one card; otherwise all cards are checked
      const toCheck = Number.isInteger(d.card) && ws.cards.includes(d.card) ? [d.card] : ws.cards;
      const win = toCheck.find((cn) => winsCard(CARDS[cn - 1], set));
      if (win) {
        const key = walletKey(ws);
        addBalance(key, roundPrize, "win");
        finishRound({
          card: win,
          name: ws.tgName || "Player",
          prize: roundPrize,
          id: ws.tgId || key,
          key: key,
        });
      } else {
        sendTo(ws, { type: "invalid" });
      }
    }
  });
  if (ws.authed) broadcast();
});

const PORT = process.env.PORT || 3000;

async function start() {
  for (let i = 0; i < 5 && DB_ON && !dbOk; i++) {
    await loadDb();
    if (!dbOk) await new Promise((r) => setTimeout(r, 3000));
  }
  if (!DB_ON) console.log("No database set: data is lost when the server restarts.");
  server.listen(PORT, () => {
    console.log("HodBingo running on " + PORT);
    setupBot();
  });
  if (DB_ON && !dbOk) {
    setInterval(() => {
      if (!dbOk) loadDb();
    }, 60000);
  }
}
start();
