import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, STATE_DIR } from './config.mjs';

const LEDGER_FILE = path.join(STATE_DIR, 'budget-ledger.json');

function currentMonthKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function loadLedger() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  if (fs.existsSync(LEDGER_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    } catch {
      // Fall through to clean state
    }
  }
  return { months: {} };
}

function saveLedger(data) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(data, null, 2));
}

export function recordSpend({ kind, krw = 0, usd = 0, audioSeconds = 0, model = '' }) {
  const ledger = loadLedger();
  const key = currentMonthKey();
  if (!ledger.months[key]) {
    ledger.months[key] = {
      sttKrw: 0,
      llmKrw: 0,
      totalKrw: 0,
      totalUsd: 0,
      audioSeconds: 0,
      sttCalls: 0,
      llmCalls: 0,
      updatedAt: null,
    };
  }
  const bucket = ledger.months[key];
  const safeKrw = Number(krw) || 0;
  const safeUsd = Number(usd) || 0;

  if (kind === 'stt') {
    bucket.sttKrw = Number((bucket.sttKrw + safeKrw).toFixed(2));
    bucket.sttCalls += 1;
    bucket.audioSeconds = Number((bucket.audioSeconds + (Number(audioSeconds) || 0)).toFixed(1));
  } else {
    bucket.llmKrw = Number((bucket.llmKrw + safeKrw).toFixed(2));
    bucket.llmCalls += 1;
  }
  bucket.totalKrw = Number((bucket.sttKrw + bucket.llmKrw).toFixed(2));
  bucket.totalUsd = Number((bucket.totalUsd + safeUsd).toFixed(6));
  bucket.updatedAt = new Date().toISOString();
  saveLedger(ledger);
  return getMonthlyBudgetStatus();
}

export function getMonthlyBudgetStatus() {
  const ledger = loadLedger();
  const key = currentMonthKey();
  const bucket = ledger.months[key] || {
    sttKrw: 0,
    llmKrw: 0,
    totalKrw: 0,
    totalUsd: 0,
    audioSeconds: 0,
    sttCalls: 0,
    llmCalls: 0,
    updatedAt: null,
  };
  const limitKrw = CONFIG.monthlyBudgetKrw;
  const percent = limitKrw > 0 ? Math.min(100, Number(((bucket.totalKrw / limitKrw) * 100).toFixed(2))) : 0;
  return {
    month: key,
    limitKrw,
    remainingKrw: Math.max(0, Number((limitKrw - bucket.totalKrw).toFixed(1))),
    percent,
    agyExecutionCostKrw: 0, // Covered by existing Antigravity subscription!
    ...bucket,
  };
}
