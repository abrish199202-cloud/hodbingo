const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");

const app = express();
app.use(express.static(__dirname));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const LOBBY_SECONDS = 30; // wait time before a round
const CALL_SECONDS = 4;   // seconds between numbers
const MIN_PLAYERS = 1;    // testing now, later 2 or 20

let state = "lobby";
let countdown = LOBBY_SECONDS;
let pool = [];
let called = [];
let tick = 0;

function startRound() {
  state = "playing";
  called = [];
  tick = 0;
  pool = Array.from({ length: 75 }, (_, i) => i + 1);
}

function callNext() {
  if (pool.length === 0) return endRound();
  const i = Math.floor(Math.random() * pool.length);
  called.push(pool.splice(i, 1)[0]);
}

function endRound() {
  state = "lobby";
  countdown = LOBBY_SECONDS;
  called = [];
}

function broadcast() {
  const msg = JSON.stringify({
    type: "state",
    state,
    countdown,
    called,
    players: wss.clients.size,
  });
  wss.clients.forEach((c) => {
    if (c.readyState === 1) c.send(msg);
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
  } else {
    tick++;
    if (tick % CALL_SECONDS === 0) callNext();
  }
  broadcast();
}, 1000);

wss.on("connection", broadcast);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("HodBingo running on " + PORT));
