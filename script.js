/* ============================================================
   ASSO — Ruang.Trading Dashboard
   "Precision is the only way."
   ------------------------------------------------------------
   Pure Vanilla JS · No frameworks · No build step
   ============================================================ */

/* -----------------------------------------------------------
   01 · CONFIG
   -----------------------------------------------------------
   API Keys: This dashboard uses ONLY free public endpoints
   that do NOT require a key. If you later swap in a provider
   that needs a key (e.g. Twelve Data, Finnhub), paste it here:
   ----------------------------------------------------------- */
const CONFIG = {
  // Optional — leave empty to skip. Get free key from:
  //   https://twelvedata.com/    (800 req/day free)
  //   https://finnhub.io/        (60 req/min free)
  TWELVE_DATA_API_KEY: "",
  REFRESH_MS: 15_000, // 15s polling
};

/* -----------------------------------------------------------
   02 · STATE
   ----------------------------------------------------------- */
const state = {
  prices: { XAUUSD: null, NDX: null, BTCUSDT: null },
  prev: { XAUUSD: null, NDX: null, BTCUSDT: null },
};

/* -----------------------------------------------------------
   03 · UTILS
   ----------------------------------------------------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const fmt = (n, decimals = 2) =>
  n == null || isNaN(n)
    ? "—"
    : Number(n).toLocaleString("en-US", {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      });

function setNet(status, ok = true) {
  const dot = $("#net-dot");
  const label = $("#net-status");
  dot.classList.remove("live", "err");
  dot.classList.add(ok ? "live" : "err");
  label.textContent = status;
}

function tickClock() {
  const now = new Date();
  $("#clock").textContent = now.toLocaleTimeString("en-GB", { hour12: false });
}
setInterval(tickClock, 1000);
tickClock();

/* -----------------------------------------------------------
   04 · MARKET DATA
   -----------------------------------------------------------
   Sources (all free, no key):
     · BTC      — Binance public API
     · XAU/USD  — gold-api.com  (free, no key)
     · NDX      — Stooq CSV     (free, no key, 15-min delayed)
   ----------------------------------------------------------- */

async function fetchBTC() {
  const r = await fetch("https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT");
  if (!r.ok) throw new Error("Binance " + r.status);
  const d = await r.json();
  return { price: parseFloat(d.lastPrice), changePct: parseFloat(d.priceChangePercent) };
}

async function fetchGold() {
  // gold-api.com — free, returns spot XAU/USD
  const r = await fetch("https://api.gold-api.com/price/XAU");
  if (!r.ok) throw new Error("Gold " + r.status);
  const d = await r.json();
  return { price: parseFloat(d.price), changePct: null };
}

async function fetchNasdaq() {
  // Stooq CSV — free, 15min delayed. ^ndx = Nasdaq 100
  const r = await fetch("https://stooq.com/q/l/?s=^ndx&f=sd2t2ohlcv&h&e=csv");
  if (!r.ok) throw new Error("Stooq " + r.status);
  const text = await r.text();
  const rows = text.trim().split("\n");
  if (rows.length < 2) throw new Error("Stooq empty");
  const cols = rows[1].split(",");
  // Symbol,Date,Time,Open,High,Low,Close,Volume
  const open = parseFloat(cols[3]);
  const close = parseFloat(cols[6]);
  const changePct = open ? ((close - open) / open) * 100 : null;
  return { price: close, changePct };
}

function renderTicker(symbol, data, decimals) {
  const card = document.querySelector(`.ticker[data-symbol="${symbol}"]`);
  if (!card || !data || isNaN(data.price)) return;

  const priceEl = card.querySelector('[data-field="price"]');
  const changeEl = card.querySelector('[data-field="change"]');

  const prev = state.prev[symbol];
  state.prev[symbol] = state.prices[symbol];
  state.prices[symbol] = data.price;

  priceEl.textContent = "$" + fmt(data.price, decimals);

  // Flash on change
  if (prev != null && prev !== data.price) {
    priceEl.classList.remove("flash-up", "flash-down");
    void priceEl.offsetWidth; // restart animation
    priceEl.classList.add(data.price > prev ? "flash-up" : "flash-down");
  }

  if (data.changePct != null && !isNaN(data.changePct)) {
    const arrow = data.changePct >= 0 ? "▲" : "▼";
    changeEl.textContent = `${arrow} ${fmt(Math.abs(data.changePct), 2)}%`;
    changeEl.classList.remove("up", "down");
    changeEl.classList.add(data.changePct >= 0 ? "up" : "down");
  } else {
    changeEl.textContent = "— spot —";
    changeEl.classList.remove("up", "down");
  }
}

async function refreshMarkets() {
  setNet("FETCHING", true);
  const results = await Promise.allSettled([fetchGold(), fetchNasdaq(), fetchBTC()]);

  const [gold, ndx, btc] = results;
  if (gold.status === "fulfilled") renderTicker("XAUUSD", gold.value, 2);
  if (ndx.status === "fulfilled") renderTicker("NDX", ndx.value, 2);
  if (btc.status === "fulfilled") renderTicker("BTCUSDT", btc.value, 2);

  const okCount = results.filter((r) => r.status === "fulfilled").length;
  if (okCount === 3) setNet("LIVE", true);
  else if (okCount === 0) setNet("OFFLINE", false);
  else setNet(`PARTIAL ${okCount}/3`, true);
}

/* -----------------------------------------------------------
   05 · LOT SIZE ENGINE
   -----------------------------------------------------------
   Formula:  RiskAmount = Balance × Risk%
             Lot        = RiskAmount / (StopLossPips × PipValuePerLot)

   Pip value per 1 standard lot (USD account):
     · Forex Major (USD quote, e.g. EURUSD): $10 / pip
     · XAU/USD: $10 / pip ($1 movement on 1 lot = 100 oz)
     · Indices (NDX/US30): $1 / point (rough, broker-dependent)
     · Crypto (BTCUSDT): $1 / pip ($1 move per 1 unit)
   ----------------------------------------------------------- */

const PIP_VALUE = {
  forex: 10,
  xauusd: 10,
  indices: 1,
  crypto: 1,
};

const INSTRUMENT_LABEL = {
  forex: "Forex Major",
  xauusd: "XAU/USD (Gold)",
  indices: "Indices",
  crypto: "Crypto",
};

function calculateLot({ balance, riskPct, slPips, instrument }) {
  if (!(balance > 0) || !(riskPct > 0) || !(slPips > 0)) {
    return { riskAmount: 0, lot: 0, units: 0 };
  }
  const pipValue = PIP_VALUE[instrument] ?? 10;
  const riskAmount = balance * (riskPct / 100);
  const lot = riskAmount / (slPips * pipValue);
  const units = lot * 100_000; // 1 standard lot = 100k units (forex baseline)
  return { riskAmount, lot, units };
}

function bindCalculator() {
  const form = $("#calc-form");
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const balance = parseFloat($("#balance").value);
    const riskPct = parseFloat($("#risk").value);
    const slPips = parseFloat($("#sl").value);
    const instrument = $("#instrument").value;

    const { riskAmount, lot, units } = calculateLot({ balance, riskPct, slPips, instrument });

    $("#r-risk").textContent = "$" + fmt(riskAmount, 2);
    $("#r-lot").textContent = fmt(lot, 2);
    $("#r-units").textContent = fmt(units, 0);
    $("#r-hint").textContent = `Configured for: ${INSTRUMENT_LABEL[instrument]}`;
  });
}

/* -----------------------------------------------------------
   06 · PERSISTENT SETTINGS  (localStorage)
   ----------------------------------------------------------- */
const STORAGE_KEY = "asso.ruang-trading.settings.v1";

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function saveSettings(data) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

function applySettings(s) {
  if (!s) return;
  if (s.balance != null) {
    $("#balance").value = s.balance;
    $("#default-balance").value = s.balance;
  }
  if (s.risk != null) {
    $("#risk").value = s.risk;
    $("#default-risk").value = s.risk;
  }
}

function bindSettings() {
  const form = $("#settings-form");
  const toast = $("#save-toast");

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const data = {
      balance: parseFloat($("#default-balance").value) || 0,
      risk: parseFloat($("#default-risk").value) || 1,
    };
    saveSettings(data);
    applySettings(data);
    toast.textContent = "✓ SAVED TO LOCAL DEVICE";
    toast.classList.add("show");
    setTimeout(() => toast.classList.remove("show"), 1800);
  });
}

/* -----------------------------------------------------------
   07 · BOOT
   ----------------------------------------------------------- */
function boot() {
  bindCalculator();
  bindSettings();
  applySettings(loadSettings());
  refreshMarkets();
  setInterval(refreshMarkets, CONFIG.REFRESH_MS);
}

document.addEventListener("DOMContentLoaded", boot);
