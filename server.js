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

let state = "lobby";
let countdown = LOBBY_SECONDS;
let pool = [];
let called = [];
let tick = 0;
let winner = null;
let nextId = 1;

function makeCard() {
  const card = [];
  for (let c = 0; c < 5; c++) {
    const nums = Array.from({ length: 15 }, (_, i) => c * 15 + i + 1);
    const col = [];
    for (let r = 0; r < 5; r++) {
      col.push(nums.splice(Math.floor(Math.random() * nums.length), 1)[0]);
    }
    card.push(col);
  }
  card[2][2] = 0; // free center
  return card;
}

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
  wss.clients.forEach((c) => {
    c.card = makeCard();
    c.inGame = true;
  });
}

function callNext() {
  if (pool.length === 0) return finishRound(null);
  const i = Math.floor(Math.random() * pool.length);
  called.push(pool.splice(i, 1)[0]);
}

function broadcast() {
  wss.clients.forEach((c) => {
    if (c.readyState !== 1) return;
    c.send(
      JSON.stringify({
        type: "state",
        state,
        countdown,
        called,
        players: wss.clients.size,
        winner,
        card: c.card,
        inGame: c.inGame,
        me: c.id,
      })
    );
  });
}

setInterval(() => {
  if (state === "lobby") {
    if (wss.clients.size >= MIN_PLAYERS) {
      countdown--;
      if (countdown <= 0) startRound();
    } else {
      countdown = LOBBY_SECONDS;
    }
  } else if (state === "playing") {
    tick++;
    if (tick % CALL_SECONDS === 0) callNext();
  } else if (state === "result") {
    countdown--;
    if (countdown <= 0) backToLobby();
  }
  broadcast();
}, 1000);

wss.on("connection", (ws) => {
  ws.id = nextId++;
  ws.inGame = state === "lobby";
  ws.card = ws.inGame ? makeCard() : null;
  ws.on("message", (m) => {
    let d;
    try {
      d = JSON.parse(m);
    } catch (e) {
      return;
    }
    if (d.type === "bingo" && state === "playing" && ws.inGame && ws.card) {
      const mine = new Set(ws.card.flat());
      const src = Array.isArray(d.marks) ? d.marks : called;
      const marked = new Set(
        src.filter((n) => called.includes(n) && mine.has(n))
      );
      if (countLines(ws.card, marked) >= LINES_TO_WIN) {
        finishRound("Player " + ws.id);
      } else {
        ws.send(JSON.stringify({ type: "invalid" }));
      }
    }
  });
  broadcast();
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("HodBingo running on " + PORT));
