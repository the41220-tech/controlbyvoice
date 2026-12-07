import { M5BleClient, sliceLargeWavBlob } from './ble-client.js';
import { WebMicRecorder } from './audio-recorder.js';
import { WikiGraphRenderer } from './graph-view.js';

const state = {
  entries: [],
  wikiFiles: [],
  commands: [],
  activeTab: 'inbox',
  intentFilter: 'ALL',
  agyPriorityMode: false,
  currentWikiPath: 'index.md',
  currentWikiContent: '',
  editingWiki: false,
  rollingSession: null,
  accessToken: localStorage.getItem('cbv_token') || '',
};

let eventSource = null;
let rollingSessionSeq = 0;
const activeAudioObjectUrls = [];

// --- Toast & Formatting Helpers ---
let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('ui-toast');
  el.textContent = msg;
  el.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('visible'), 3400);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTimer(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function connectEventStream() {
  if (eventSource) {
    try {
      eventSource.close();
    } catch {
      // Ignore close error
    }
    eventSource = null;
  }
  const sseUrl = state.accessToken
    ? `/api/events?token=${encodeURIComponent(state.accessToken)}`
    : '/api/events';
  const es = new EventSource(sseUrl);
  es.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type && msg.type !== 'connected') {
        refreshAllData().catch(() => {});
      }
    } catch {
      // Ignore heartbeat
    }
  };
  eventSource = es;
}

function promptAndSaveAccessToken() {
  const entered = window.prompt('서버 액세스 토큰(CBV_ACCESS_TOKEN)을 입력해 주세요:') || '';
  if (!entered.trim()) return false;
  state.accessToken = entered.trim();
  localStorage.setItem('cbv_token', state.accessToken);
  connectEventStream();
  return true;
}

async function apiFetch(url, options = {}, _retried = false) {
  const headers = new Headers(options.headers || {});
  if (state.accessToken) {
    headers.set('x-cbv-token', state.accessToken);
  }
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && !_retried && promptAndSaveAccessToken()) {
    return apiFetch(url, options, true);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function fetchAuthenticatedAudioUrl(audioFileName, _retried = false) {
  const headers = new Headers();
  if (state.accessToken) {
    headers.set('x-cbv-token', state.accessToken);
  }
  const res = await fetch(`/api/audio/${encodeURIComponent(audioFileName)}`, { headers });
  if (res.status === 401 && !_retried && promptAndSaveAccessToken()) {
    return fetchAuthenticatedAudioUrl(audioFileName, true);
  }
  if (!res.ok) {
    throw new Error(`오디오 로드 실패 (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  activeAudioObjectUrls.push(objUrl);
  return objUrl;
}

// --- Offline IndexedDB Audio Queue (Never lose a street recording in subway tunnels!) ---
function openOfflineDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('cbv_offline_queue', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('clips', { keyPath: 'id', autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function enqueueOfflineClip(clip) {
  const db = await openOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('clips', 'readwrite');
    tx.objectStore('clips').add(clip);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function deleteOfflineClip(db, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('clips', 'readwrite');
    tx.objectStore('clips').delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function flushOfflineQueue() {
  try {
    const db = await openOfflineDb();
    const clips = await new Promise((resolve) => {
      const tx = db.transaction('clips', 'readonly');
      const req = tx.objectStore('clips').getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    let flushedCount = 0;
    for (const c of clips) {
      const ok = await uploadAudioToServer(c.blob, {
        mode: c.mode,
        source: c.source,
        durationSec: c.durationSec,
        tailDurationSec: c.tailDurationSec,
        prefilledTranscript: c.prefilledTranscript || '',
        allowOfflineFallback: false,
      });
      if (!ok) continue;
      await deleteOfflineClip(db, c.id);
      flushedCount++;
    }
    if (flushedCount > 0) {
      showToast(`오프라인 대기 녹음 ${flushedCount}건을 서버 및 위키에 반영했습니다.`);
    }
  } catch {
    // Will retry on next connectivity event
  }
}

window.addEventListener('online', () => flushOfflineQueue());

// --- Markdown + [[WikiLink]] Safe Renderer ---
function renderMarkdownWithWikilinks(mdText) {
  let body = String(mdText || '');
  let frontmatterHtml = '';

  if (body.startsWith('---\n')) {
    const endIdx = body.indexOf('\n---\n', 4);
    if (endIdx > 0) {
      const fmRaw = body.slice(4, endIdx).trim();
      body = body.slice(endIdx + 5);
      frontmatterHtml = `<pre style="font-size:0.76rem; color: var(--ink-muted); margin-bottom: 14px;">${escapeHtml(fmRaw)}</pre>`;
    }
  }

  const lines = body.split('\n');
  const htmlParts = [];
  let inCode = false;
  let codeBuf = [];
  let tableBuf = [];

  const flushTable = () => {
    if (!tableBuf.length) return;
    const rows = tableBuf
      .filter((r) => !/^\|\s*[:\-| ]+\|\s*$/.test(r.trim()))
      .map((r) =>
        r
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => formatInline(c.trim()))
      );
    if (rows.length) {
      const head = rows[0].map((c) => `<th>${c}</th>`).join('');
      const bodyRows = rows
        .slice(1)
        .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)
        .join('');
      htmlParts.push(`<table><thead><tr>${head}</tr></thead><tbody>${bodyRows}</tbody></table>`);
    }
    tableBuf = [];
  };

  function formatInline(raw) {
    let s = escapeHtml(raw);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(
      /\[\[([^\]|#]+)(?:\|([^\]]+))?\]\]/g,
      (_, target, alias) =>
        `<button type="button" class="wikilink-chip" data-wikilink="${target.trim()}">[[${alias || target.trim()}]]</button>`
    );
    s = s.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    return s;
  }

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      flushTable();
      if (!inCode) {
        inCode = true;
        codeBuf = [];
      } else {
        inCode = false;
        htmlParts.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }

    if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
      tableBuf.push(line);
      continue;
    } else {
      flushTable();
    }

    if (line.startsWith('### ')) {
      htmlParts.push(`<h3>${formatInline(line.slice(4))}</h3>`);
    } else if (line.startsWith('## ')) {
      htmlParts.push(`<h2>${formatInline(line.slice(3))}</h2>`);
    } else if (line.startsWith('# ')) {
      htmlParts.push(`<h1>${formatInline(line.slice(2))}</h1>`);
    } else if (line.startsWith('> ')) {
      htmlParts.push(`<blockquote>${formatInline(line.slice(2))}</blockquote>`);
    } else if (/^\s*-\s+\[([ xX])\]\s+/.test(line)) {
      const checked = /\[[xX]\]/.test(line);
      const rest = line.replace(/^\s*-\s+\[[ xX]\]\s+/, '');
      htmlParts.push(`<div><input type="checkbox" disabled ${checked ? 'checked' : ''}/> ${formatInline(rest)}</div>`);
    } else if (/^\s*-\s+/.test(line)) {
      htmlParts.push(`<div>• ${formatInline(line.replace(/^\s*-\s+/, ''))}</div>`);
    } else if (line.trim() === '---') {
      htmlParts.push('<hr style="border:none;border-top:1px solid var(--border-subtle);margin:16px 0;" />');
    } else if (line.trim() === '') {
      htmlParts.push('<div style="height:8px;"></div>');
    } else {
      htmlParts.push(`<p style="margin: 4px 0;">${formatInline(line)}</p>`);
    }
  }
  flushTable();

  return frontmatterHtml + htmlParts.join('\n');
}

// --- Budget & Telemetry UI ---
function updateBudgetUi(budget) {
  if (!budget) return;
  const label = document.getElementById('label-budget-krw');
  const fill = document.getElementById('bar-budget-fill');
  label.textContent = `₩${Math.round(budget.totalKrw).toLocaleString()} / ₩${budget.limitKrw.toLocaleString()}`;
  fill.style.width = `${Math.min(100, budget.percent || 0)}%`;
}

// --- Upload & Live Chunk Handlers ---
function createRollingSession() {
  return {
    id: ++rollingSessionSeq,
    nextIndex: 0,
    results: [],
    pending: [],
  };
}

function enqueueRollingChunk(wavBlob, durationSec) {
  const session = state.rollingSession;
  if (!session) return;
  const chunkIdx = session.nextIndex++;
  const task = (async () => {
    try {
      const fd = new FormData();
      fd.append('audio', wavBlob, `chunk-${chunkIdx}.wav`);
      fd.append('durationSec', String(durationSec));
      const res = await apiFetch('/api/ingest/chunk', { method: 'POST', body: fd });
      session.results[chunkIdx] = { ok: true, text: String(res.text || '').trim() };
      if (state.rollingSession?.id === session.id) {
        const orderedText = session.results
          .filter((r) => r && r.ok && r.text)
          .map((r) => r.text)
          .join(' ');
        if (orderedText) {
          document.getElementById('label-live-preview').textContent = `실시간 전사 중: ${orderedText}`;
        }
      }
      updateBudgetUi(res.budget);
    } catch {
      session.results[chunkIdx] = { ok: false, text: '' };
    }
  })();
  session.pending.push(task);
}

async function finalizeRollingSession(session, hadRollingChunks) {
  if (!hadRollingChunks || !session || session.nextIndex === 0) {
    return { complete: false, prefilled: '' };
  }
  if (session.pending.length > 0) {
    await Promise.allSettled(session.pending);
  }
  if (session.results.length !== session.nextIndex) {
    return { complete: false, prefilled: '' };
  }
  for (let i = 0; i < session.nextIndex; i++) {
    if (!session.results[i] || !session.results[i].ok) {
      return { complete: false, prefilled: '' };
    }
  }
  const prefilled = session.results
    .map((r) => r.text)
    .filter(Boolean)
    .join(' ')
    .trim();
  return { complete: Boolean(prefilled), prefilled };
}

async function uploadAudioToServer(
  wavBlob,
  {
    mode = 'normal',
    source = 'web-mic',
    durationSec = 0,
    tailDurationSec = undefined,
    prefilledTranscript = '',
    allowOfflineFallback = true,
  } = {}
) {
  document.getElementById('label-live-preview').textContent =
    '전사 및 컨텍스트 정체 판별 중... (Google Drive Trio/ 위키 편찬 중)';

  let data = null;
  try {
    // Automatically chunk oversized offline WAVs (>9.6 MB PCM ~= 5 min per slice) so long recordings never hit 25MB/35MB limits
    const slices = await sliceLargeWavBlob(wavBlob, 9_600_000);
    let combinedPrefilled = String(prefilledTranscript || '').trim();
    let finalBlob = wavBlob;
    let finalTailDurationSec = tailDurationSec;

    if (slices.length > 1) {
      const prefixTexts = combinedPrefilled ? [combinedPrefilled] : [];
      for (let i = 0; i < slices.length - 1; i++) {
        document.getElementById('label-live-preview').textContent =
          `장시간 녹음 분할 전사 중 (${i + 1}/${slices.length})...`;
        const chunkFd = new FormData();
        chunkFd.append('audio', slices[i].blob, `${source}-part-${i + 1}.wav`);
        chunkFd.append('durationSec', String(slices[i].durationSec));
        const chunkRes = await apiFetch('/api/ingest/chunk', { method: 'POST', body: chunkFd });
        if (chunkRes.text) prefixTexts.push(String(chunkRes.text).trim());
        updateBudgetUi(chunkRes.budget);
      }
      combinedPrefilled = prefixTexts.filter(Boolean).join(' ').trim();
      const lastSlice = slices[slices.length - 1];
      finalBlob = lastSlice.blob;
      finalTailDurationSec = lastSlice.durationSec;
    }

    const fd = new FormData();
    fd.append('audio', finalBlob, `${source}-${Date.now()}.wav`);
    fd.append('mode', mode);
    fd.append('source', source);
    fd.append('durationSec', String(durationSec));
    if (finalTailDurationSec !== undefined) {
      fd.append('tailDurationSec', String(finalTailDurationSec));
    }
    if (combinedPrefilled) fd.append('prefilledTranscript', combinedPrefilled);

    data = await apiFetch('/api/ingest/audio', { method: 'POST', body: fd });
  } catch (err) {
    const isNonRetryableClientError = err?.status === 400 || err?.status === 422;
    if (allowOfflineFallback && !isNonRetryableClientError) {
      try {
        await enqueueOfflineClip({
          blob: wavBlob,
          mode,
          source,
          durationSec,
          tailDurationSec,
          prefilledTranscript,
        });
        showToast('네트워크/서버 응답 지연으로 녹음을 기기에 안전하게 보관했습니다. 복구 시 자동 재전송됩니다.');
        return false;
      } catch {
        // Fall through to error toast if IndexedDB is unavailable
      }
    }
    document.getElementById('label-live-preview').textContent = `오류: ${err.message}`;
    showToast(`업로드 오류: ${err.message}`);
    return false;
  }

  updateBudgetUi(data.budget);
  document.getElementById('label-live-preview').textContent =
    `완료 [${data.entry.intentLabel}] "${data.entry.title}" — ${data.entry.intentReason}`;
  showToast(`[${data.entry.intentLabel}] 위키 적재 완료: ${data.entry.title}`);
  try {
    await refreshAllData();
  } catch {
    // Keep confirmed 201 ingestion result separate from post-upload UI refresh errors
  }
  return true;
}

// --- M5Stack BLE & Web Mic Initialization ---
const bleClient = new M5BleClient({
  onConnectionChange(connected, info) {
    const dot = document.getElementById('dot-ble');
    const lbl = document.getElementById('label-ble-status');
    const btn = document.getElementById('btn-connect-ble');
    dot.classList.toggle('online', connected);
    btn.classList.toggle('connected', connected);
    lbl.textContent = connected ? `${info?.name || 'M5'} 연결됨` : 'M5 BLE 미연결';
    btn.textContent = connected ? 'M5 BLE 연결됨' : 'M5 마이크 BLE 연결';
    if (!connected) {
      document.getElementById('btn-sync-sd').style.display = 'none';
    }
  },
  onDeviceStatus(st) {
    document.getElementById('label-ble-status').textContent =
      `${st.board || 'M5'} · 배터리 ${st.bat}% · SD ${(st.sdFreeMB / 1024).toFixed(1)}GB`;
    const sdBtn = document.getElementById('btn-sync-sd');
    const cnt = document.getElementById('count-sd-pending');
    cnt.textContent = String(st.sdPending || 0);
    sdBtn.style.display = st.sdPending > 0 ? 'inline-flex' : 'none';
  },
  onRemoteStart({ mode }) {
    state.rollingSession = createRollingSession();
    document.getElementById('dot-ble').classList.add('recording');
    document.getElementById('label-live-preview').textContent =
      mode === 'agy'
        ? 'M5 마이크 녹음 중 [agy 원격 명령 우선 모드]...'
        : 'M5 마이크 실시간 BLE 스트리밍 녹음 중...';
  },
  onAudioLevel(level, elapsedSec) {
    document.getElementById('bar-audio-level').style.width = `${Math.round(level * 100)}%`;
    document.getElementById('label-rec-timer').textContent = formatTimer(elapsedSec);
  },
  onLiveChunk(chunkWav, sec) {
    enqueueRollingChunk(chunkWav, sec);
  },
  async onRemoteStop({ wavBlob, fullWavBlob, hadRollingChunks, mode, durationSec, tailDurationSec, sdFile }) {
    document.getElementById('dot-ble').classList.remove('recording');
    document.getElementById('bar-audio-level').style.width = '0%';
    const session = state.rollingSession;
    state.rollingSession = null;

    const { complete, prefilled } = await finalizeRollingSession(session, hadRollingChunks);
    const uploadTarget = complete ? wavBlob : fullWavBlob;
    const finalMode = mode === 'agy' || state.agyPriorityMode ? 'agy' : 'normal';

    const ok = await uploadAudioToServer(uploadTarget, {
      mode: finalMode,
      source: 'm5-ble',
      durationSec,
      tailDurationSec: complete ? tailDurationSec : durationSec,
      prefilledTranscript: complete ? prefilled : '',
      allowOfflineFallback: !sdFile,
    });
    if (ok && sdFile) {
      await bleClient.acknowledgeSyncedFile(sdFile);
    } else if (!ok && sdFile) {
      showToast('M5 SD카드(/pending)에 원본이 유지되어 추후 SD 동기화로 재전송할 수 있습니다.');
    }
  },
});

const webRecorder = new WebMicRecorder({
  onAudioLevel(level, elapsedSec) {
    document.getElementById('bar-audio-level').style.width = `${Math.round(level * 100)}%`;
    document.getElementById('label-rec-timer').textContent = formatTimer(elapsedSec);
  },
  onLiveChunk(chunkWav, sec) {
    enqueueRollingChunk(chunkWav, sec);
  },
});

// --- Renderers for the 5 Studio Views ---
function renderEntriesView() {
  while (activeAudioObjectUrls.length) {
    try {
      URL.revokeObjectURL(activeAudioObjectUrls.pop());
    } catch {
      // Ignore revoke error
    }
  }
  const container = document.getElementById('container-entries');
  const filtered =
    state.intentFilter === 'ALL'
      ? state.entries
      : state.entries.filter((e) => e.intent === state.intentFilter);

  document.getElementById('badge-count-inbox').textContent = String(state.entries.length);

  if (!filtered.length) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>아직 이 카테고리에 적재된 음성 기록이 없습니다.</strong>
        <p style="margin: 6px 0 0; font-size: 0.86rem;">
          M5Stack 마이크 버튼을 누르거나 상단 [웹/폰 마이크 녹음] 또는 텍스트 입력창으로 첫 기록을 남겨 보세요.
        </p>
      </div>`;
    return;
  }

  container.innerHTML = filtered
    .map((e) => {
      const entityChips = [
        ...(e.projects || []).map(
          (p) => `<button type="button" class="wikilink-chip" data-wikilink="${escapeHtml(p)}">[[${escapeHtml(p)}]]</button>`
        ),
        ...(e.people || []).map(
          (p) => `<button type="button" class="wikilink-chip" data-wikilink="${escapeHtml(p)}">@[[${escapeHtml(p)}]]</button>`
        ),
      ].join('');

      const agyBanner = e.agyCommand
        ? `<div style="margin: 8px 0; padding: 10px 12px; border-radius: 6px; background: var(--agy-teal-soft); font-size: 0.84rem;">
             <strong>agy GitHub 작업 (${escapeHtml(e.agyCommand.status)})</strong> · 저장소: <code>${escapeHtml(e.agyCommand.targetRepo)}</code>
             ${
               e.agyCommand.prUrl
                 ? ` · <a href="${escapeHtml(e.agyCommand.prUrl)}" target="_blank" rel="noopener noreferrer"><strong>PR 결과 열기 →</strong></a>`
                 : ''
             }
             <div style="margin-top:4px; color: var(--ink-secondary);">${escapeHtml(e.agyCommand.resultSummary || e.agyCommand.instruction)}</div>
           </div>`
        : '';

      const audioPlayer = e.audioFileName
        ? `<span class="audio-slot"><button type="button" class="btn" data-play-audio="${escapeHtml(e.audioFileName)}" style="padding:5px 10px; font-size:0.8rem;">▶ 녹음 듣기</button></span>`
        : '';

      return `
        <article class="entry-card" id="entry-${escapeHtml(e.id)}">
          <div class="entry-head">
            <div class="entry-meta-left">
              <span class="intent-badge intent-${escapeHtml(e.intent)}">${escapeHtml(e.intentLabel)}</span>
              <span class="entry-time">${escapeHtml(e.recordedKst)} · ${escapeHtml(e.source)}${e.durationSec ? ` (${e.durationSec.toFixed(1)}s)` : ''}</span>
            </div>
            <div style="display:flex; align-items:center; gap:6px;">
              <label for="reclass-${escapeHtml(e.id)}" style="font-size:0.75rem; color:var(--ink-muted);">정체 변경:</label>
              <select class="btn" id="reclass-${escapeHtml(e.id)}" data-reclassify-id="${escapeHtml(e.id)}" style="padding:4px 8px; font-size:0.78rem;">
                ${['AGY_COMMAND', 'DELEGATION', 'MEETING', 'MEMO', 'REFLECTION']
                  .map(
                    (code) =>
                      `<option value="${code}" ${e.intent === code ? 'selected' : ''}>${
                        {
                          AGY_COMMAND: 'agy 명령',
                          DELEGATION: '타인 전달 명령',
                          MEETING: '회의록',
                          MEMO: '개인 메모',
                          REFLECTION: '사색',
                        }[code]
                      }</option>`
                  )
                  .join('')}
              </select>
            </div>
          </div>

          <h2 class="entry-title">${escapeHtml(e.title)}</h2>
          <p class="entry-reason">판별 근거: ${escapeHtml(e.intentReason)}</p>
          <p class="entry-summary">${escapeHtml(e.summary)}</p>
          ${agyBanner}
          <div class="wikilink-row">${entityChips}</div>

          <div class="entry-actions">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <button type="button" class="btn" data-open-wiki="${escapeHtml(e.wikiPath)}" style="padding:5px 10px; font-size:0.8rem;">위키 문서 열기</button>
              <button type="button" class="btn" data-toggle-raw="${escapeHtml(e.id)}" style="padding:5px 10px; font-size:0.8rem;">전사 원문 보기</button>
              ${audioPlayer}
            </div>
            <span class="entry-time">비용 ₩${Number((e.sttCostKrw || 0) + (e.llmCostKrw || 0)).toFixed(1)}</span>
          </div>

          <div class="raw-drawer" id="raw-${escapeHtml(e.id)}">${escapeHtml(e.transcript)}</div>
        </article>`;
    })
    .join('');
}

function renderWikiTree() {
  const sidebar = document.getElementById('container-wiki-tree');
  document.getElementById('badge-count-wiki').textContent = String(state.wikiFiles.length);

  const groups = [
    { key: 'root', label: '핵심 마스터 문서 (Core)' },
    { key: 'wiki/projects', label: '프로젝트 (Projects)' },
    { key: 'wiki/people', label: '인물 사전 (People)' },
    { key: 'wiki/commands', label: 'agy 명령 리포트' },
    { key: 'wiki/delegations', label: '타인 전달 지시' },
    { key: 'wiki/meetings', label: '회의록' },
    { key: 'wiki/memos', label: '개인 메모' },
    { key: 'wiki/reflections', label: '사색' },
    { key: 'raw', label: '불변 전사 원문 (Layer 1)' },
  ];

  sidebar.innerHTML = groups
    .map((g) => {
      const items = state.wikiFiles.filter((f) => f.folder === g.key);
      if (!items.length) return '';
      return `
        <div class="sidebar-group-title">${escapeHtml(g.label)} (${items.length})</div>
        ${items
          .map(
            (f) => `
          <button type="button" class="tree-item ${state.currentWikiPath === f.path ? 'active' : ''}" data-wiki-path="${escapeHtml(f.path)}" title="${escapeHtml(f.path)}">
            ${escapeHtml(f.name)}
          </button>`
          )
          .join('')}`;
    })
    .join('');
}

async function openWikiDocument(relPath) {
  try {
    const doc = await apiFetch(`/api/wiki/file?path=${encodeURIComponent(relPath)}`);
    state.currentWikiPath = doc.path;
    state.currentWikiContent = doc.content;
    state.editingWiki = false;

    document.getElementById('label-current-wiki-path').textContent = doc.path;
    document.getElementById('link-open-in-drive').href = doc.driveUrl;
    document.getElementById('textarea-wiki-editor').style.display = 'none';
    document.getElementById('btn-save-wiki').style.display = 'none';
    document.getElementById('btn-edit-wiki').textContent = '편집';

    const renderedEl = document.getElementById('container-wiki-rendered');
    renderedEl.style.display = 'block';
    renderedEl.innerHTML = renderMarkdownWithWikilinks(doc.content);

    const blEl = document.getElementById('container-wiki-backlinks');
    if (!doc.backlinks?.length) {
      blEl.innerHTML = '<p style="font-size:0.8rem; color:var(--ink-muted);">아직 역링크가 없습니다.</p>';
    } else {
      blEl.innerHTML = doc.backlinks
        .map(
          (b) =>
            `<button type="button" class="tree-item" data-wiki-path="${escapeHtml(b.path)}">← [[${escapeHtml(b.from)}]]</button>`
        )
        .join('');
    }
    renderWikiTree();
  } catch (err) {
    showToast(err.message);
  }
}

function resolveWikilinkAndOpen(targetName) {
  const lower = targetName.toLowerCase();
  const match = state.wikiFiles.find(
    (f) => f.name.toLowerCase() === lower || f.path.toLowerCase() === `${lower}.md`
  );
  if (match) {
    state.currentWikiPath = match.path;
    switchTab('wiki', { skipAutoOpen: true });
    openWikiDocument(match.path);
  } else {
    // Karpathy LLM Wiki forward-link creation!
    const newPath = `wiki/memos/${targetName}.md`;
    state.currentWikiPath = newPath;
    state.currentWikiContent = `# ${targetName}\n\n새로 연결된 위키 문서입니다.\n`;
    switchTab('wiki', { skipAutoOpen: true });
    document.getElementById('label-current-wiki-path').textContent = newPath;
    document.getElementById('container-wiki-rendered').style.display = 'none';
    const editor = document.getElementById('textarea-wiki-editor');
    editor.value = state.currentWikiContent;
    editor.style.display = 'block';
    document.getElementById('btn-save-wiki').style.display = 'inline-flex';
    document.getElementById('btn-edit-wiki').textContent = '취소';
    state.editingWiki = true;
  }
}

function renderCommandsView() {
  const container = document.getElementById('container-commands');
  document.getElementById('badge-count-commands').textContent = String(state.commands.length);

  if (!state.commands.length) {
    container.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <strong>대기 중이거나 완료된 agy 음성 명령이 없습니다.</strong>
        <p style="margin: 6px 0 0; font-size: 0.85rem;">
          길에서 M5 마이크 버튼을 두 번 클릭해 말하거나 "앤티그래비티야, ~ 해줘"라고 녹음하면 자동으로 이곳에 등록됩니다.
        </p>
      </div>`;
    return;
  }

  const statusLabels = {
    queued: '대기열 (agy 15분 트리거 대기)',
    in_progress: 'agy 실행 중',
    completed: '실행 완료',
    failed: '확인 필요',
  };

  container.innerHTML = state.commands
    .map(
      (c) => `
      <article class="cmd-card">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <span class="cmd-status-pill cmd-status-${escapeHtml(c.status)}">${escapeHtml(statusLabels[c.status] || c.status)}</span>
          <span class="entry-time">${escapeHtml(c.recordedKst || '')}</span>
        </div>
        <h3 style="margin: 2px 0; font-size: 1rem;">${escapeHtml(c.title)}</h3>
        <div style="font-family: var(--font-mono); font-size: 0.78rem; color: var(--agy-teal);">
          대상 GitHub: ${escapeHtml(c.targetRepo)}
        </div>
        <p style="margin: 0; font-size: 0.86rem; color: var(--ink-secondary);">
          ${escapeHtml(c.instruction)}
        </p>
        ${
          c.result
            ? `<div style="padding:10px; border-radius:6px; background: var(--bg-recessed); font-size: 0.83rem;">
                 <strong>실행 결과:</strong> ${escapeHtml(c.result.summary || '완료')}
                 ${
                   c.result.prUrl
                     ? `<div style="margin-top:6px;"><a href="${escapeHtml(c.result.prUrl)}" target="_blank" rel="noopener noreferrer"><strong>GitHub PR / 커밋 확인하기 →</strong></a></div>`
                     : ''
                 }
               </div>`
            : ''
        }
        <div style="display:flex; justify-content:flex-end; margin-top:auto;">
          <button type="button" class="btn" data-open-wiki="${escapeHtml(c.wikiPath)}" style="padding:4px 10px; font-size:0.78rem;">명령 위키 리포트 열기</button>
        </div>
      </article>`
    )
    .join('');
}

function renderDelegationsView() {
  const container = document.getElementById('container-delegations');
  const allDels = [];
  for (const e of state.entries) {
    for (const d of e.delegations || []) {
      allDels.push({ ...d, entryTitle: e.title, recordedKst: e.recordedKst, wikiPath: e.wikiPath });
    }
  }
  const pendingCount = allDels.filter((d) => !d.done).length;
  document.getElementById('badge-count-delegations').textContent = String(pendingCount);

  if (!allDels.length) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>추출된 타인 전달 명령이 없습니다.</strong>
        <p style="margin: 6px 0 0; font-size: 0.85rem;">
          "김 대리한테 내일 오전까지 시안 보내달라고 전해줘야지"처럼 녹음하면 수신자별로 자동 정리되고 전달 문구 초안이 생성됩니다.
        </p>
      </div>`;
    return;
  }

  const byPerson = new Map();
  for (const d of allDels) {
    const key = d.assignee || '담당자';
    if (!byPerson.has(key)) byPerson.set(key, []);
    byPerson.get(key).push(d);
  }

  container.innerHTML = [...byPerson.entries()]
    .map(
      ([person, items]) => `
      <div class="delegation-group">
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px;">
          <h3 style="margin:0; font-size:1rem;">@${escapeHtml(person)} (${items.length}건)</h3>
          <button type="button" class="wikilink-chip" data-wikilink="${escapeHtml(person)}">[[${escapeHtml(person)}]] 인물 위키</button>
        </div>
        ${items
          .map(
            (item) => `
          <div class="delegation-item" style="${item.done ? 'opacity: 0.55;' : ''}">
            <label style="display:flex; gap:10px; align-items:flex-start; cursor:pointer; flex:1;">
              <input type="checkbox" data-delegation-id="${escapeHtml(item.id)}" ${item.done ? 'checked' : ''} style="margin-top:4px;" />
              <div>
                <div style="font-weight:600; ${item.done ? 'text-decoration:line-through;' : ''}">
                  ${escapeHtml(item.task)}
                  ${item.dueHint ? `<span class="intent-badge intent-DELEGATION" style="margin-left:6px;">기한: ${escapeHtml(item.dueHint)}</span>` : ''}
                </div>
                <div style="font-size:0.83rem; color:var(--ink-secondary); margin-top:3px;">
                  전달 초안: "${escapeHtml(item.messageDraft)}"
                </div>
              </div>
            </label>
            <button type="button" class="btn" data-copy-draft="${escapeHtml(item.messageDraft)}" style="padding:5px 10px; font-size:0.78rem;">메시지 복사</button>
          </div>`
          )
          .join('')}
      </div>`
    )
    .join('');
}

// --- Graph View ---
let graphRenderer = null;
async function loadAndRenderGraph() {
  try {
    const data = await apiFetch('/api/wiki/graph');
    requestAnimationFrame(() => {
      if (!graphRenderer) {
        graphRenderer = new WikiGraphRenderer(
          document.getElementById('wiki-graph-canvas'),
          (node) => {
            if (node.path) {
              switchTab('wiki', { skipAutoOpen: true });
              openWikiDocument(node.path);
            }
          }
        );
      }
      graphRenderer.setData(data);
    });
  } catch (err) {
    showToast(`그래프 로드 오류: ${err.message}`);
  }
}

// --- Navigation & Global Refresh ---
function switchTab(tabName, { skipAutoOpen = false } = {}) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.view-pane').forEach((p) => {
    p.classList.toggle('active', p.id === `view-${tabName}`);
  });
  if (tabName === 'graph') {
    loadAndRenderGraph();
  } else {
    graphRenderer?.stop();
    if (tabName === 'wiki' && !skipAutoOpen) {
      openWikiDocument(state.currentWikiPath);
    }
  }
}

async function refreshAllData() {
  const [health, entriesRes, treeRes, cmdRes] = await Promise.all([
    apiFetch('/api/health'),
    apiFetch('/api/entries'),
    apiFetch('/api/wiki/tree'),
    apiFetch('/api/commands'),
  ]);

  updateBudgetUi(health.budget);
  const driveDot = document.getElementById('dot-drive');
  const driveLbl = document.getElementById('label-drive-status');
  driveDot.classList.toggle('online', Boolean(health.drive?.connected));
  driveLbl.textContent = health.drive?.connected
    ? `Drive Trio/ (${health.drive.trackedFiles}파일)`
    : '로컬 미러 모드';

  state.entries = entriesRes.entries || [];
  state.wikiFiles = treeRes.files || [];
  state.commands = cmdRes.commands || [];

  renderEntriesView();
  renderWikiTree();
  renderCommandsView();
  renderDelegationsView();
}

// --- Wire Up UI Events ---
function bindUiEvents() {
  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Theme toggle
  const savedTheme = localStorage.getItem('cbv_theme') || 'day';
  if (savedTheme === 'night') document.documentElement.setAttribute('data-theme', 'night');
  document.getElementById('btn-toggle-theme').addEventListener('click', (e) => {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'night' ? 'day' : 'night';
    if (next === 'night') document.documentElement.setAttribute('data-theme', 'night');
    else document.documentElement.removeAttribute('data-theme');
    localStorage.setItem('cbv_theme', next);
    e.currentTarget.textContent = next === 'night' ? '주간 모드' : '야간 모드';
  });

  // agy Priority Mode toggle
  document.getElementById('btn-toggle-agy-mode').addEventListener('click', (e) => {
    state.agyPriorityMode = !state.agyPriorityMode;
    e.currentTarget.classList.toggle('active', state.agyPriorityMode);
    e.currentTarget.textContent = `agy 명령 우선: ${state.agyPriorityMode ? 'ON' : 'OFF'}`;
  });

  // Web/Phone Mic Record button
  document.getElementById('btn-record-mic').addEventListener('click', async () => {
    const btn = document.getElementById('btn-record-mic');
    const lbl = document.getElementById('label-record-btn');
    if (!webRecorder.isRecording()) {
      try {
        const nextSession = createRollingSession();
        state.rollingSession = nextSession;
        await webRecorder.start();
        btn.classList.add('is-recording');
        lbl.textContent = '녹음 종료 및 전송';
        document.getElementById('label-live-preview').textContent = state.agyPriorityMode
          ? '녹음 중 [agy 명령 우선 모드] — 말씀이 끝나면 [녹음 종료]를 누르세요.'
          : '녹음 중 — 회의·메모·사색·전달사항·명령 무엇이든 말씀하세요.';
      } catch (err) {
        state.rollingSession = null;
        showToast(`마이크 접근 실패: ${err.message}`);
      }
    } else {
      btn.classList.remove('is-recording');
      lbl.textContent = '웹/폰 마이크 녹음';
      document.getElementById('bar-audio-level').style.width = '0%';
      const session = state.rollingSession;
      state.rollingSession = null;
      const rec = await webRecorder.stop();
      if (rec && rec.durationSec >= 0.4) {
        const { complete, prefilled } = await finalizeRollingSession(session, rec.hadRollingChunks);
        const targetBlob = complete ? rec.tailWavBlob : rec.fullWavBlob;
        await uploadAudioToServer(targetBlob, {
          mode: state.agyPriorityMode ? 'agy' : 'normal',
          source: 'web-mic',
          durationSec: rec.durationSec,
          tailDurationSec: complete ? rec.tailDurationSec : rec.durationSec,
          prefilledTranscript: complete ? prefilled : '',
        });
      }
    }
  });

  // M5 BLE Connect & SD Sync
  document.getElementById('btn-connect-ble').addEventListener('click', async () => {
    try {
      if (bleClient.isConnected()) {
        await bleClient.sendCommand({ cmd: 'status' });
        showToast('M5 마이크 상태를 갱신했습니다.');
      } else {
        await bleClient.connect();
        showToast('M5Stack 마이크와 BLE로 연결되었습니다!');
      }
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('btn-sync-sd').addEventListener('click', async () => {
    try {
      showToast('M5 32GB SD카드의 미전송 녹음을 가져오는 중...');
      const synced = await bleClient.syncAllPendingSdFiles();
      for (const item of synced) {
        const ok = await uploadAudioToServer(item.wavBlob, {
          mode: item.mode === 'agy' || String(item.file || '').includes('REC_AGY_') ? 'agy' : 'normal',
          source: 'm5-sd-sync',
          durationSec: item.durationSec,
          allowOfflineFallback: false,
        });
        if (ok) await bleClient.acknowledgeSyncedFile(item.file);
      }
      await bleClient.sendCommand({ cmd: 'status' });
    } catch (err) {
      showToast(`SD 동기화 실패: ${err.message}`);
    }
  });

  // Quick text note / command
  document.getElementById('form-quick-input').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('input-quick-note');
    const text = input.value.trim();
    if (!text) return;
    try {
      const res = await apiFetch('/api/ingest/text', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          mode: state.agyPriorityMode ? 'agy' : 'normal',
          source: 'quick-text',
        }),
      });
      input.value = '';
      showToast(`[${res.entry.intentLabel}] 적재 완료: ${res.entry.title}`);
      await refreshAllData().catch(() => {});
    } catch (err) {
      showToast(err.message);
    }
  });

  // Direct agy command form
  document.getElementById('form-direct-agy').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('input-direct-agy');
    const text = input.value.trim();
    if (!text) return;
    try {
      const res = await apiFetch('/api/ingest/text', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, mode: 'agy', source: 'agy-console' }),
      });
      input.value = '';
      showToast(`agy 작업 큐에 등록됨: ${res.entry.title}`);
      await refreshAllData().catch(() => {});
    } catch (err) {
      showToast(err.message);
    }
  });

  // Manual Drive sync
  document.getElementById('btn-sync-drive').addEventListener('click', async () => {
    try {
      showToast('Google Drive Trio/와 동기화 중...');
      const res = await apiFetch('/api/drive/sync', { method: 'POST' });
      await refreshAllData();
      showToast(`Google Drive 동기화 완료 (${res.pulled}개 파일 확인)`);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Filter pills
  document.getElementById('inbox-filter-pills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-intent]');
    if (!btn) return;
    state.intentFilter = btn.dataset.intent;
    document.querySelectorAll('#inbox-filter-pills .pill-btn').forEach((p) => {
      p.classList.toggle('active', p === btn);
    });
    renderEntriesView();
  });

  // Wiki Edit & Save & New & Search
  document.getElementById('btn-edit-wiki').addEventListener('click', () => {
    const editor = document.getElementById('textarea-wiki-editor');
    const rendered = document.getElementById('container-wiki-rendered');
    const saveBtn = document.getElementById('btn-save-wiki');
    const editBtn = document.getElementById('btn-edit-wiki');

    state.editingWiki = !state.editingWiki;
    if (state.editingWiki) {
      editor.value = state.currentWikiContent;
      rendered.style.display = 'none';
      editor.style.display = 'block';
      saveBtn.style.display = 'inline-flex';
      editBtn.textContent = '취소';
    } else {
      editor.style.display = 'none';
      rendered.style.display = 'block';
      saveBtn.style.display = 'none';
      editBtn.textContent = '편집';
    }
  });

  document.getElementById('btn-save-wiki').addEventListener('click', async () => {
    const content = document.getElementById('textarea-wiki-editor').value;
    try {
      await apiFetch('/api/wiki/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: state.currentWikiPath, content }),
      });
      showToast(`${state.currentWikiPath} 저장 및 Google Drive 반영 완료`);
      await refreshAllData();
      await openWikiDocument(state.currentWikiPath);
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('btn-new-wiki-doc').addEventListener('click', () => {
    const name = window.prompt('새 위키 문서 경로를 입력하세요 (예: wiki/projects/NewApp.md):', 'wiki/projects/');
    if (!name) return;
    const clean = name.endsWith('.md') ? name : `${name}.md`;
    state.currentWikiPath = clean;
    state.currentWikiContent = `# ${clean.split('/').pop().replace(/\.md$/, '')}\n\n내용을 작성하세요.\n`;
    document.getElementById('label-current-wiki-path').textContent = clean;
    document.getElementById('container-wiki-rendered').style.display = 'none';
    const editor = document.getElementById('textarea-wiki-editor');
    editor.value = state.currentWikiContent;
    editor.style.display = 'block';
    document.getElementById('btn-save-wiki').style.display = 'inline-flex';
    document.getElementById('btn-edit-wiki').textContent = '취소';
    state.editingWiki = true;
  });

  const runSearch = async () => {
    const q = document.getElementById('input-wiki-search').value.trim();
    const box = document.getElementById('wiki-search-results');
    if (!q) {
      box.style.display = 'none';
      return;
    }
    const res = await apiFetch(`/api/wiki/search?q=${encodeURIComponent(q)}`);
    box.style.display = 'block';
    if (!res.results.length) {
      box.innerHTML = `<div class="entry-card">검색 결과가 없습니다: "${escapeHtml(q)}"</div>`;
      return;
    }
    box.innerHTML = `
      <div class="entry-card">
        <div style="font-weight:700; margin-bottom:8px;">검색 결과 (${res.results.length}건)</div>
        ${res.results
          .map(
            (r) => `
          <div style="padding:6px 0; border-top:1px solid var(--border-subtle);">
            <button type="button" class="wikilink-chip" data-wiki-path="${escapeHtml(r.path)}">${escapeHtml(r.path)}</button>
            <span style="font-size:0.83rem; color:var(--ink-secondary); margin-left:6px;">${escapeHtml(r.snippet)}</span>
          </div>`
          )
          .join('')}
      </div>`;
  };
  document.getElementById('btn-wiki-search').addEventListener('click', runSearch);
  document.getElementById('input-wiki-search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runSearch();
  });

  // Delegated click & change events across cards and wiki links
  document.body.addEventListener('click', async (e) => {
    const playBtn = e.target.closest('[data-play-audio]');
    if (playBtn) {
      const fileName = playBtn.dataset.playAudio;
      const slot = playBtn.closest('.audio-slot');
      playBtn.disabled = true;
      playBtn.textContent = '로딩 중...';
      try {
        const blobUrl = await fetchAuthenticatedAudioUrl(fileName);
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.autoplay = true;
        audio.src = blobUrl;
        audio.style.height = '30px';
        audio.style.maxWidth = '240px';
        if (slot) {
          slot.replaceChildren(audio);
        } else {
          playBtn.replaceWith(audio);
        }
        audio.play().catch(() => {});
      } catch (err) {
        playBtn.disabled = false;
        playBtn.textContent = '▶ 녹음 듣기';
        showToast(err.message);
      }
      return;
    }
    const wl = e.target.closest('[data-wikilink]');
    if (wl) {
      resolveWikilinkAndOpen(wl.dataset.wikilink);
      return;
    }
    const wp = e.target.closest('[data-wiki-path]');
    if (wp) {
      state.currentWikiPath = wp.dataset.wikiPath;
      switchTab('wiki', { skipAutoOpen: true });
      openWikiDocument(wp.dataset.wikiPath);
      return;
    }
    const openBtn = e.target.closest('[data-open-wiki]');
    if (openBtn) {
      state.currentWikiPath = openBtn.dataset.openWiki;
      switchTab('wiki', { skipAutoOpen: true });
      openWikiDocument(openBtn.dataset.openWiki);
      return;
    }
    const rawBtn = e.target.closest('[data-toggle-raw]');
    if (rawBtn) {
      const drawer = document.getElementById(`raw-${rawBtn.dataset.toggleRaw}`);
      drawer?.classList.toggle('open');
      return;
    }
    const copyBtn = e.target.closest('[data-copy-draft]');
    if (copyBtn) {
      await navigator.clipboard.writeText(copyBtn.dataset.copyDraft);
      showToast('전달 메시지 초안을 클립보드에 복사했습니다.');
    }
  });

  document.body.addEventListener('change', async (e) => {
    const reclass = e.target.closest('[data-reclassify-id]');
    if (reclass) {
      try {
        await apiFetch(`/api/entries/${encodeURIComponent(reclass.dataset.reclassifyId)}/reclassify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ intent: reclass.value }),
        });
        showToast('녹음 정체를 변경하고 위키 경로를 이동했습니다.');
        await refreshAllData();
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const delChk = e.target.closest('[data-delegation-id]');
    if (delChk) {
      try {
        await apiFetch(`/api/delegations/${encodeURIComponent(delChk.dataset.delegationId)}/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ done: delChk.checked }),
        });
        await refreshAllData();
      } catch (err) {
        showToast(err.message);
      }
    }
  });

  // Real-time Server-Sent Events subscription
  connectEventStream();
}

if ('serviceWorker' in navigator) {
  if (window.location.protocol === 'https:') {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  } else {
    navigator.serviceWorker.getRegistrations().then((regs) => {
      regs.forEach((r) => r.unregister());
    }).catch(() => {});
  }
}

bindUiEvents();
refreshAllData()
  .then(() => flushOfflineQueue())
  .catch((err) => showToast(`초기 로드 오류: ${err.message}`));
