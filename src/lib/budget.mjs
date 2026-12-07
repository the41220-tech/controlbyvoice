import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, STATE_DIR, WIKI_MIRROR_DIR } from './config.mjs';
import { driveSync } from './drive-sync.mjs';

const LEDGER_REL_PATH = '_inbox/budget-ledger.json';
const LEDGER_FILE = path.join(WIKI_MIRROR_DIR, LEDGER_REL_PATH);
const LEGACY_LEDGER_FILE = path.join(STATE_DIR, 'budget-ledger.json');

function currentMonthKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function loadLedger() {
  fs.mkdirSync(path.dirname(LEDGER_FILE), { recursive: true });
  const target = fs.existsSync(LEDGER_FILE)
    ? LEDGER_FILE
    : (fs.existsSync(LEGACY_LEDGER_FILE) ? LEGACY_LEDGER_FILE : null);
  if (target) {
    try {
      return JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch {
      // Fall through to clean state
    }
  }
  return { months: {} };
}

function finiteNonNegative(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function saveLedger(data) {
  const dir = path.dirname(LEDGER_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${LEDGER_FILE}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpFile, LEDGER_FILE);
  } finally {
    if (fs.existsSync(tmpFile)) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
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
  const safeKrw = finiteNonNegative(krw);
  const safeUsd = finiteNonNegative(usd);
  const safeAudioSec = finiteNonNegative(audioSeconds);

  if (kind === 'stt') {
    bucket.sttKrw = Number((bucket.sttKrw + safeKrw).toFixed(2));
    bucket.sttCalls += 1;
    bucket.audioSeconds = Number((bucket.audioSeconds + safeAudioSec).toFixed(1));
  } else {
    bucket.llmKrw = Number((bucket.llmKrw + safeKrw).toFixed(2));
    bucket.llmCalls += 1;
  }
  bucket.totalKrw = Number((bucket.sttKrw + bucket.llmKrw).toFixed(2));
  bucket.totalUsd = Number((bucket.totalUsd + safeUsd).toFixed(6));
  bucket.updatedAt = new Date().toISOString();
  saveLedger(ledger);
  driveSync.enqueuePush([LEDGER_REL_PATH]);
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
