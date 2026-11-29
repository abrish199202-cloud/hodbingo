// --- At the very top, after your requires ---
const express = require("express");
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

// --- Add these helper functions here ---

async function getTelebirrBalance() {
  const response = await fetch("https://api.telebirr.et/merchant/v1/balance", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${process.env.TELEBIRR_TOKEN}`
    },
    body: JSON.stringify({
      appId: process.env.TELEBIRR_APP_ID,
      appKey: process.env.TELEBIRR_APP_KEY
    })
  });
  const data = await response.json();
  return data.balance || 0;
}

async function getCBE_Balance() {
  // Replace with actual CBE API endpoint
  const response = await fetch("https://api.cbebirr.et/v1/balance", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${process.env.CBE_TOKEN}`
    }
  });
  const data = await response.json();
  return data.balance || 0;
}

// --- Then continue with your existing code ---
const app = express();
app.use(express.static(__dirname));
app.use(express.json());
