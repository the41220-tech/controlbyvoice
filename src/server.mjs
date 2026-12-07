import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { AUDIO_CACHE_DIR, CONFIG } from './lib/config.mjs';
import { getMonthlyBudgetStatus } from './lib/budget.mjs';
import { transcribeAudioBuffer } from './lib/stt.mjs';
import { wikiStore } from './lib/wiki-store.mjs';
import { driveSync } from './lib/drive-sync.mjs';

const AUDIO_MIME_TYPES = {
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  ...AUDIO_MIME_TYPES,
};

function parseFiniteDuration(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function redactQueryForLog(urlObj) {
  if (!urlObj.search) return '';
  const cloned = new URLSearchParams(urlObj.searchParams);
  for (const key of [...cloned.keys()]) {
    if (/token|key|secret|auth/i.test(key)) {
      cloned.set(key, '[REDACTED]');
    }
  }
  const str = cloned.toString();
  return str ? `?${str}` : '';
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readRequestBuffer(req, maxBytes = 35 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('업로드 크기 제한(35MB)을 초과했습니다.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const buf = await readRequestBuffer(req, 2 * 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

async function parseMultipartRequest(req) {
  const bodyBuf = await readRequestBuffer(req);
  const webReq = new Request(`http://localhost${req.url}`, {
    method: req.method,
    headers: req.headers,
    body: bodyBuf,
  });
  return webReq.formData();
}

function isAuthRequired() {
  return Boolean(CONFIG.accessToken) || process.env.NODE_ENV === 'production';
}

function checkAuth(req, urlObj) {
  if (!CONFIG.accessToken) {
    return process.env.NODE_ENV !== 'production';
  }
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const headerToken = (req.headers['x-cbv-token'] || '').toString().trim();
  if (bearer === CONFIG.accessToken || headerToken === CONFIG.accessToken) {
    return true;
  }
  // Query-string token is allowed only for browser EventSource (/api/events)
  if (req.method === 'GET' && urlObj.pathname === '/api/events') {
    const queryToken = (urlObj.searchParams.get('token') || '').trim();
    return queryToken === CONFIG.accessToken;
  }
  return false;
}

const sseClients = new Set();
wikiStore.onEvent((evt) => {
  const msg = `data: ${JSON.stringify(evt)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(msg);
    } catch {
      sseClients.delete(client);
    }
  }
});

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;

  // Healthcheck is always public for Railway health probes
  if (req.method === 'GET' && pathname === '/api/health') {
    const drive = await driveSync.getStatus();
    return sendJson(res, 200, {
      ok: true,
      service: 'controlbyvoice',
      authRequired: isAuthRequired(),
      sttModel: CONFIG.sttModel,
      classifierModel: CONFIG.classifierModel,
      sttConfigured: Boolean(CONFIG.groqApiKey || CONFIG.pleumApiKey),
      defaultGithubRepo: CONFIG.defaultGithubRepo,
      budget: getMonthlyBudgetStatus(),
      drive,
    });
  }

  if (process.env.NODE_ENV === 'production' && !CONFIG.accessToken) {
    return sendJson(res, 503, { error: '프로덕션 환경에서는 CBV_ACCESS_TOKEN 환경변수 설정이 필수입니다.' });
  }

  if (!checkAuth(req, urlObj)) {
    return sendJson(res, 401, { error: '유효한 액세스 토큰(CBV_ACCESS_TOKEN)이 필요합니다.' });
  }

  // Real-time SSE stream
  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ type: 'connected', ts: new Date().toISOString() })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // Live rolling ~20s chunk transcription (real-time transcript preview while recording!)
  if (req.method === 'POST' && pathname === '/api/ingest/chunk') {
    const fd = await parseMultipartRequest(req);
    const file = fd.get('audio');
    if (!file || typeof file.arrayBuffer !== 'function') {
      return sendJson(res, 400, { error: 'audio 파일 필드가 필요합니다.' });
    }
    const audioBuffer = Buffer.from(await file.arrayBuffer());
    const durationSec = parseFiniteDuration(fd.get('durationSec'));
    const stt = await transcribeAudioBuffer({
      audioBuffer,
      mimeType: file.type || 'audio/wav',
      fileName: file.name || 'chunk.wav',
      durationSec,
      vocabularyHint: wikiStore.getVocabularyHint(),
    });
    return sendJson(res, 200, {
      ok: true,
      text: stt.text,
      stt,
      budget: getMonthlyBudgetStatus(),
    });
  }

  // Finalize audio recording -> STT + Context Router + Google Drive LLM Wiki + agy Command Queue
  if (req.method === 'POST' && pathname === '/api/ingest/audio') {
    const fd = await parseMultipartRequest(req);
    const file = fd.get('audio');
    const prefilled = String(fd.get('prefilledTranscript') || '').trim();
    const forceMode = String(fd.get('mode') || 'normal').trim() === 'agy' ? 'agy' : 'normal';
    const source = String(fd.get('source') || 'web-mic').trim();
    const durationSec = parseFiniteDuration(fd.get('durationSec'));
    const tailDurationSec = fd.get('tailDurationSec') !== null
      ? parseFiniteDuration(fd.get('tailDurationSec'))
      : (prefilled ? 0 : durationSec);

    let audioBuffer = null;
    let audioExt = 'wav';
    let sttResult = { text: '', costKrw: 0, model: CONFIG.sttModel };

    if (file && typeof file.arrayBuffer === 'function') {
      audioBuffer = Buffer.from(await file.arrayBuffer());
      const origName = file.name || 'recording.wav';
      const extMatch = origName.match(/\.([a-z0-9]+)$/i);
      if (extMatch) {
        const candidateExt = `.${extMatch[1].toLowerCase()}`;
        if (AUDIO_MIME_TYPES[candidateExt]) {
          audioExt = extMatch[1].toLowerCase();
        }
      }

      if (audioBuffer.length > 100) {
        sttResult = await transcribeAudioBuffer({
          audioBuffer,
          mimeType: file.type || 'audio/wav',
          fileName: origName,
          durationSec: tailDurationSec,
          vocabularyHint: wikiStore.getVocabularyHint(),
        });
      }
    }

    const fullTranscript = [prefilled, sttResult.text].filter(Boolean).join(' ').trim();
    if (!fullTranscript) {
      return sendJson(res, 422, {
        error: '음성에서 인식된 문장이 없습니다. 마이크 가까이에서 다시 녹음해 주세요.',
      });
    }

    const entry = await wikiStore.ingestTranscript({
      transcript: fullTranscript,
      forceMode,
      source,
      durationSec: durationSec || sttResult.durationSec || 0,
      audioBuffer,
      audioExt,
      sttMeta: sttResult,
    });

    return sendJson(res, 201, {
      ok: true,
      entry,
      stt: sttResult,
      budget: getMonthlyBudgetStatus(),
    });
  }

  // Direct text / voice-dictated note or agy command
  if (req.method === 'POST' && pathname === '/api/ingest/text') {
    const body = await readJsonBody(req);
    const text = String(body.text || '').trim();
    if (!text) {
      return sendJson(res, 400, { error: '내용(text)을 입력해 주세요.' });
    }
    const forceMode = body.mode === 'agy' ? 'agy' : 'normal';
    const source = String(body.source || 'quick-input');
    const entry = await wikiStore.ingestTranscript({
      transcript: text,
      forceMode,
      source,
      durationSec: 0,
      sttMeta: { model: 'direct-text', costKrw: 0 },
    });
    return sendJson(res, 201, {
      ok: true,
      entry,
      budget: getMonthlyBudgetStatus(),
    });
  }

  // Entries list & reclassification
  if (req.method === 'GET' && pathname === '/api/entries') {
    return sendJson(res, 200, {
      entries: wikiStore.listEntries(),
      budget: getMonthlyBudgetStatus(),
    });
  }

  const reclassMatch = pathname.match(/^\/api\/entries\/([^/]+)\/reclassify$/);
  if (req.method === 'POST' && reclassMatch) {
    const body = await readJsonBody(req);
    const updated = await wikiStore.reclassifyEntry(decodeURIComponent(reclassMatch[1]), body.intent);
    return sendJson(res, 200, { ok: true, entry: updated });
  }

  // Audio playback (allowlisted audio MIME types only + nosniff)
  const audioMatch = pathname.match(/^\/api\/audio\/([A-Za-z0-9._-]+)$/);
  if (req.method === 'GET' && audioMatch) {
    const filePath = path.join(AUDIO_CACHE_DIR, audioMatch[1]);
    const ext = path.extname(filePath).toLowerCase();
    if (!AUDIO_MIME_TYPES[ext] || !fs.existsSync(filePath)) {
      return sendJson(res, 404, { error: '오디오 파일이 없습니다.' });
    }
    const stat = fs.statSync(filePath);
    res.writeHead(200, {
      'Content-Type': AUDIO_MIME_TYPES[ext],
      'Content-Length': stat.size,
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  // Delegation toggle
  const delMatch = pathname.match(/^\/api\/delegations\/([^/]+)\/toggle$/);
  if (req.method === 'POST' && delMatch) {
    const body = await readJsonBody(req);
    const updated = await wikiStore.toggleDelegation(decodeURIComponent(delMatch[1]), body.done);
    return sendJson(res, 200, { ok: true, delegation: updated });
  }

  // agy Commands list
  if (req.method === 'GET' && pathname === '/api/commands') {
    return sendJson(res, 200, { commands: wikiStore.listCommands() });
  }

  // Google Drive Trio/ manual sync trigger
  if (req.method === 'POST' && pathname === '/api/drive/sync') {
    const pulled = await driveSync.pullFromDrive([
      '',
      '_inbox',
      '_inbox/commands',
      'wiki/commands',
      'wiki/projects',
      'wiki/people',
    ]);
    const status = await driveSync.getStatus();
    return sendJson(res, 200, { ok: true, pulled: pulled.pulled, drive: status });
  }

  // Wiki Tree, File Read/Write, Search, Graph
  if (req.method === 'GET' && pathname === '/api/wiki/tree') {
    return sendJson(res, 200, {
      files: wikiStore.listWikiTree(),
      driveRootUrl: `https://drive.google.com/drive/folders/${CONFIG.googleDriveFolderId}`,
    });
  }

  if (req.method === 'GET' && pathname === '/api/wiki/file') {
    const rawRelPath = urlObj.searchParams.get('path') || 'index.md';
    const cleanPath = wikiStore._sanitizeRelPath(rawRelPath);
    const content = wikiStore.readWikiFile(cleanPath);
    if (content === null) {
      return sendJson(res, 404, { error: `문서를 찾을 수 없습니다: ${cleanPath}` });
    }
    const graph = wikiStore.buildKnowledgeGraph();
    const docName = path.posix.basename(cleanPath, '.md');
    return sendJson(res, 200, {
      path: cleanPath,
      name: docName,
      content,
      driveUrl: driveSync.getDriveUrlForPath(cleanPath),
      backlinks: graph.backlinks[cleanPath] || [],
    });
  }

  if (req.method === 'PUT' && pathname === '/api/wiki/file') {
    const body = await readJsonBody(req);
    if (!body.path || typeof body.content !== 'string') {
      return sendJson(res, 400, { error: 'path와 content 필드가 필요합니다.' });
    }
    const savedPath = await wikiStore.writeWikiFile(body.path, body.content, true);
    return sendJson(res, 200, {
      ok: true,
      path: savedPath,
      driveUrl: driveSync.getDriveUrlForPath(savedPath),
    });
  }

  if (req.method === 'GET' && pathname === '/api/wiki/search') {
    const q = urlObj.searchParams.get('q') || '';
    return sendJson(res, 200, { results: wikiStore.searchWiki(q) });
  }

  if (req.method === 'GET' && pathname === '/api/wiki/graph') {
    return sendJson(res, 200, wikiStore.buildKnowledgeGraph());
  }

  return sendJson(res, 404, { error: `지원하지 않는 API 경로입니다: ${pathname}` });
}

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(CONFIG.publicDir, `.${safePath}`);
  if (!resolved.startsWith(CONFIG.publicDir)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let target = resolved;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(CONFIG.publicDir, 'index.html');
  }
  const ext = path.extname(target).toLowerCase();
  const isProd = process.env.NODE_ENV === 'production';
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': (!isProd || ext === '.html' || ext === '.js') ? 'no-cache' : 'public, max-age=300',
  });
  fs.createReadStream(target).pipe(res);
}

export async function startServer(port = CONFIG.port) {
  await wikiStore.init();

  // Periodic background pull from Google Drive Trio/ every 2 minutes so completed `agy` PR reports show up automatically!
  const pollTimer = setInterval(() => {
    driveSync
      .pullFromDrive(['_inbox/commands', 'wiki/commands', 'index.md', 'log.md'])
      .catch(() => {});
  }, 120_000);
  pollTimer.unref();

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (urlObj.pathname.startsWith('/api/')) {
        res.on('finish', () => {
          if (urlObj.pathname !== '/api/events') {
            console.log(`[API] ${req.method} ${urlObj.pathname}${redactQueryForLog(urlObj)} -> ${res.statusCode}`);
          }
        });
        await handleApi(req, res, urlObj);
      } else {
        serveStatic(req, res, urlObj.pathname);
      }
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message || '서버 내부 오류가 발생했습니다.' });
      }
    }
  });

  return new Promise((resolve) => {
    server.listen(port, '0.0.0.0', () => {
      console.log(`[ControlByVoice] Server listening on http://0.0.0.0:${port}`);
      resolve(server);
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer().catch((err) => {
    console.error('[ControlByVoice] Fatal startup error:', err);
    process.exit(1);
  });
}
