'use strict';
/**
 * Fork (lucasbay): Gemini spend meter + daily cap.
 *
 * Every Gemini response carries usageMetadata (prompt, output and thinking tokens).
 * We add them up per day and model in data/fork-usage.json with an estimated cost,
 * and refuse to start new translations once the day's estimate passes the cap.
 * Prices are estimates (USD per 1M tokens); override with FORK_PRICE_<FAMILY>_IN/OUT.
 */
const fs = require('fs');
const path = require('path');
const log = require('../utils/logger');

const STORE_PATH = process.env.FORK_USAGE_STORE || path.join(__dirname, '..', '..', 'data', 'fork-usage.json');
const KEEP_DAYS = 60;

const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);
const DAILY_USD_CAP = num(process.env.FORK_DAILY_USD_CAP, 0.4); // US$/day; 0 = no cap
const PRICES = {
  lite: { in: num(process.env.FORK_PRICE_LITE_IN, 0.25), out: num(process.env.FORK_PRICE_LITE_OUT, 1.5) },
  flash: { in: num(process.env.FORK_PRICE_FLASH_IN, 0.5), out: num(process.env.FORK_PRICE_FLASH_OUT, 3.0) },
  pro: { in: num(process.env.FORK_PRICE_PRO_IN, 2.0), out: num(process.env.FORK_PRICE_PRO_OUT, 12.0) }
};
const familyOf = (model) => {
  const m = String(model || '').toLowerCase();
  if (m.includes('lite')) return 'lite';
  if (m.includes('pro')) return 'pro';
  return 'flash';
};

let state = { days: {} };
try { state = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')); } catch (_) { /* first run */ }
let saveTimer = null;
function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const days = Object.keys(state.days).sort();
    for (const d of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) delete state.days[d];
    fs.promises.writeFile(STORE_PATH, JSON.stringify(state, null, 1)).catch(e => log.warn(() => `[ForkUsage] save failed: ${e.message}`));
  }, 3000);
}

// Day in Brazil time, so the cap resets at local midnight.
const today = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);

/** Adds one Gemini response's usage. Never throws. */
function record(model, usage, purpose = 'translation') {
  try {
    if (!usage) return;
    const input = Number(usage.promptTokenCount) || 0;
    const output = (Number(usage.candidatesTokenCount) || 0) + (Number(usage.thoughtsTokenCount) || 0);
    const thoughts = Number(usage.thoughtsTokenCount) || 0;
    if (!input && !output) return;
    const price = PRICES[familyOf(model)];
    const usd = (input * price.in + output * price.out) / 1e6;
    const day = (state.days[today()] ||= { usd: 0, requests: 0, models: {} });
    const m = (day.models[`${model}|${purpose}`] ||= { input: 0, output: 0, thoughts: 0, requests: 0, usd: 0 });
    m.input += input; m.output += output; m.thoughts += thoughts; m.requests += 1; m.usd += usd;
    day.usd += usd; day.requests += 1;
    persist();
  } catch (e) {
    log.warn(() => `[ForkUsage] record failed: ${e.message}`);
  }
}

function spentToday() {
  return state.days[today()]?.usd || 0;
}

function overDailyCap() {
  return DAILY_USD_CAP > 0 && spentToday() >= DAILY_USD_CAP;
}

function capMessage() {
  return `Limite diário de gasto com tradução atingido (~US$ ${spentToday().toFixed(2)} de US$ ${DAILY_USD_CAP.toFixed(2)}). Libera de novo à meia-noite.`;
}

module.exports = { record, spentToday, overDailyCap, capMessage, DAILY_USD_CAP, __testing: { familyOf, today } };
