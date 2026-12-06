import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..', '..');

// Load .env if present (Node 22 native)
const envPath = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envPath);
  } catch {
    // Ignore malformed optional .env
  }
}

export const CONFIG = {
  port: Number(process.env.PORT || 3400),
  accessToken: (process.env.CBV_ACCESS_TOKEN || '').trim(),

  pleumBaseUrl: (process.env.PLEUM_BASE_URL || 'https://apirouter.pleum.ai/v1').replace(/\/+$/, ''),
  pleumApiKey: (process.env.PLEUM_API_KEY || process.env.BV_LLM_FALLBACK_API_KEY || '').trim(),

  groqBaseUrl: (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/+$/, ''),
  groqApiKey: (process.env.GROQ_API_KEY || '').trim(),

  sttModel: (process.env.STT_MODEL || 'whisper-large-v3-turbo').trim(),
  classifierModel: (process.env.CLASSIFIER_MODEL || 'gemini-3.5-flash-lite').trim(),
  monthlyBudgetKrw: Number(process.env.MONTHLY_BUDGET_KRW || 20000),

  googleDriveFolderId: (process.env.GOOGLE_DRIVE_FOLDER_ID || '1P1uSV3WUrcmGRAlKBQV0x1rRw35h4eDW').trim(),
  googleClientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
  googleClientSecret: (process.env.GOOGLE_CLIENT_SECRET || '').trim(),
  googleRefreshToken: (process.env.GOOGLE_REFRESH_TOKEN || '').trim(),
  googleServiceAccountJson: (process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim(),

  defaultGithubRepo: (process.env.DEFAULT_GITHUB_REPO || 'the41220-tech/controlbyvoice').trim(),

  dataDir: path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, 'data')),
  seedDir: path.join(ROOT_DIR, 'wiki-seed'),
  publicDir: path.join(ROOT_DIR, 'public'),
};

export const WIKI_MIRROR_DIR = path.join(CONFIG.dataDir, 'wiki');
export const AUDIO_CACHE_DIR = path.join(CONFIG.dataDir, 'audio');
export const STATE_DIR = path.join(CONFIG.dataDir, 'state');
