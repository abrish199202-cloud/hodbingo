const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");

const app = express();
app.use(express.static(__dirname));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const LOBBY_SECONDS = 30;
const CALL_SECONDS = 4;
const RESULT_SECONDS = 8;
const MIN_PLAYERS = 1; // testing now, later 2 or more
const LINES_TO_WIN = 2;
const MAX_CARDS = 200;

let state = "lobby";
let countdown = LOBBY_SECONDS;
let pool = [];
let called = [];
let tick = 0;
let winner = null;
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

function playerCount() {
  return Object.keys(owners).length;
}

function release(ws) {
  if (ws.cardNo && owners[ws.cardNo] === ws) delete owners[ws.cardNo];
  ws.cardNo = 0;
}

function startRound() {
  state = "playing";
  called = [];
  tick = 0;
  winner = null;
  pool = Array.from({ length: 75 }, (_, i) => i + 1);
}

function finishRound(w) {
  state = "result";
  winner = w;
  countdown = RESULT_SECONDS;
}

function backToLobby() {
  state = "lobby";
  countdown = LOBBY_SECONDS;
  called = [];
  winner = null;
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
  wss.clients.forEach((c) => {
    if (c.readyState !== 1) return;
    c.send(
      JSON.stringify({
        type: "state",
        state,
        countdown,
        called,
        players: taken.length,
        taken,
        winner,
        card: c.cardNo ? CARDS[c.cardNo - 1] : null,
        myCard: c.cardNo,
        inGame: c.cardNo > 0,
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
  ws.cardNo = 0;
  ws.on("close", () => release(ws));
  ws.on("message", (m) => {
    let d;
    try {
      d = JSON.parse(m);
    } catch (e) {
      return;
    }
    if (d.type === "pick" && state === "lobby") {
      const n = Number(d.n);
      if (!Number.isInteger(n) || n < 1 || n > MAX_CARDS) return;
      if (owners[n] && owners[n] !== ws) {
        ws.send(JSON.stringify({ type: "taken" }));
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
        finishRound("Card " + ws.cardNo);
      } else {
        ws.send(JSON.stringify({ type: "invalid" }));
      }
    }
  });
  broadcast();
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("HodBingo running on " + PORT));
