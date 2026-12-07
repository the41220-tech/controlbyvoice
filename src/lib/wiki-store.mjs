import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  AUDIO_CACHE_DIR,
  CONFIG,
  STATE_DIR,
  WIKI_MIRROR_DIR,
} from './config.mjs';
import { classifyTranscriptWithContext, INTENT_LABELS, VALID_INTENTS } from './classifier.mjs';
import { driveSync } from './drive-sync.mjs';

const INTENT_DIRS = {
  AGY_COMMAND: 'wiki/commands',
  DELEGATION: 'wiki/delegations',
  MEETING: 'wiki/meetings',
  REFLECTION: 'wiki/reflections',
  MEMO: 'wiki/memos',
};

const ALL_WIKI_DIRS = [
  '_inbox/commands',
  'raw',
  'wiki/meetings',
  'wiki/memos',
  'wiki/commands',
  'wiki/reflections',
  'wiki/delegations',
  'wiki/people',
  'wiki/projects',
];

function safeSlug(text, maxLen = 36) {
  const cleaned = String(text || '')
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return (cleaned || 'voice-note').slice(0, maxLen);
}

function safeEntityName(name) {
  return String(name || '')
    .trim()
    .replace(/[\\/:*?"<>|\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 48);
}

function formatKstTimestamp(date = new Date()) {
  const kst = new Date(date.getTime() + 9 * 3600 * 1000);
  const iso = kst.toISOString();
  return {
    datePart: iso.slice(0, 10),
    compactStamp: iso.slice(0, 19).replace(/[-:]/g, '').replace('T', '-'),
    humanKst: `${iso.slice(0, 10)} ${iso.slice(11, 16)} KST`,
  };
}

function copyDirRecursive(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (!fs.existsSync(d)) {
      fs.copyFileSync(s, d);
    }
  }
}

const ALLOWED_AUDIO_EXTS = new Set(['wav', 'webm', 'ogg', 'm4a', 'mp3']);

export class WikiStore {
  constructor() {
    this.entriesFile = path.join(WIKI_MIRROR_DIR, '_inbox', 'entries-index.json');
    this.initialized = false;
    this.listeners = new Set();
    this._graphCache = null;
    driveSync.onPull(() => {
      this.invalidateGraphCache();
      this._emit('drive_pulled', {});
    });
  }

  invalidateGraphCache() {
    this._graphCache = null;
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(type, payload) {
    for (const fn of this.listeners) {
      try {
        fn({ type, payload, ts: new Date().toISOString() });
      } catch {
        // Ignore broken SSE listener
      }
    }
  }

  async init() {
    if (this.initialized) return;
    fs.mkdirSync(WIKI_MIRROR_DIR, { recursive: true });
    fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });

    for (const d of ALL_WIKI_DIRS) {
      fs.mkdirSync(path.join(WIKI_MIRROR_DIR, d), { recursive: true });
    }

    // Hydrate from Google Drive Trio/ first so redeployments keep all user knowledge
    await driveSync.pullFromDrive([
      '',
      '_inbox',
      '_inbox/commands',
      'raw',
      'wiki/meetings',
      'wiki/memos',
      'wiki/commands',
      'wiki/reflections',
      'wiki/delegations',
      'wiki/people',
      'wiki/projects',
    ]);

    // Seed any missing foundational Karpathy 3-Layer files
    const indexPath = path.join(WIKI_MIRROR_DIR, 'index.md');
    const hadIndexBeforeSeed = fs.existsSync(indexPath);
    copyDirRecursive(CONFIG.seedDir, WIKI_MIRROR_DIR);
    if (!hadIndexBeforeSeed && CONFIG.defaultGithubRepo && fs.existsSync(indexPath)) {
      const seededIdx = fs.readFileSync(indexPath, 'utf8');
      if (seededIdx.includes('`the41220-tech/controlbyvoice`') && CONFIG.defaultGithubRepo !== 'the41220-tech/controlbyvoice') {
        fs.writeFileSync(
          indexPath,
          seededIdx.replace('`the41220-tech/controlbyvoice`', `\`${CONFIG.defaultGithubRepo}\``),
          'utf8'
        );
      }
    }

    if (!fs.existsSync(this.entriesFile)) {
      fs.writeFileSync(this.entriesFile, JSON.stringify({ entries: [] }, null, 2));
    }

    this._graphCache = null;
    this.initialized = true;
  }

  _loadEntries() {
    if (!fs.existsSync(this.entriesFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.entriesFile, 'utf8'));
      return Array.isArray(parsed.entries) ? parsed.entries : [];
    } catch {
      return [];
    }
  }

  _saveEntries(entries) {
    fs.mkdirSync(path.dirname(this.entriesFile), { recursive: true });
    const tmp = `${this.entriesFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ entries }, null, 2), 'utf8');
      fs.renameSync(tmp, this.entriesFile);
    } finally {
      if (fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Ignore temp cleanup failure
        }
      }
    }
  }

  readWikiFile(relPath) {
    const clean = this._sanitizeRelPath(relPath);
    const abs = path.join(WIKI_MIRROR_DIR, clean);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) return null;
    return fs.readFileSync(abs, 'utf8');
  }

  async writeWikiFile(relPath, content, syncToDrive = true, { allowInbox = false } = {}) {
    const clean = this._sanitizeRelPath(relPath, { forbidInbox: !allowInbox });
    const abs = path.join(WIKI_MIRROR_DIR, clean);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    this.invalidateGraphCache();
    if (syncToDrive) {
      driveSync.enqueuePush([clean]);
    }
    this._emit('wiki_updated', { path: clean });
    return clean;
  }

  _sanitizeRelPath(relPath, { forbidInbox = false } = {}) {
    const normalized = path.posix.normalize(String(relPath || '').replace(/\\/g, '/')).replace(/^\/+/, '');
    const root = path.resolve(WIKI_MIRROR_DIR);
    const abs = path.resolve(WIKI_MIRROR_DIR, normalized);
    if (!normalized || (abs !== root && !abs.startsWith(root + path.sep))) {
      throw new Error('허용되지 않는 위키 경로입니다.');
    }
    if (forbidInbox && (normalized === '_inbox' || normalized.startsWith('_inbox/'))) {
      throw new Error('_inbox 내부 경로는 직접 편집할 수 없습니다.');
    }
    return normalized;
  }

  getVocabularyHint() {
    const idx = this.readWikiFile('index.md') || '';
    const wikiLinks = [...idx.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]);
    return [...new Set(wikiLinks)].slice(0, 30).join(', ');
  }

  /**
   * Full Karpathy 3-Layer Ingest Pipeline:
   * Raw Transcript -> Context Classification -> Layer 1 raw/ + Layer 2 wiki/ + Entity Backlinks
   * + _inbox/commands/ (if agy command) -> Google Drive Trio/ Sync!
   */
  async ingestTranscript({
    transcript,
    forceMode = 'normal',
    source = 'web-mic',
    durationSec = 0,
    audioBuffer = null,
    audioExt = 'wav',
    sttMeta = {},
  }) {
    await this.init();
    const indexMd = this.readWikiFile('index.md') || '';

    const classification = await classifyTranscriptWithContext({
      transcript,
      indexContextMd: indexMd,
      forceMode,
    });

    const now = new Date();
    const { datePart, compactStamp, humanKst } = formatKstTimestamp(now);
    const shortId = crypto.randomBytes(3).toString('hex');
    const entryId = `REC-${compactStamp}-${shortId}`;
    const slug = safeSlug(classification.title);

    // Optional local audio clip cache for playback in Studio (strictly allowlisted audio extensions)
    let audioFileName = null;
    if (audioBuffer && audioBuffer.length > 0) {
      const normalizedExt = String(audioExt || '').toLowerCase().replace(/^\./, '');
      const safeExt = ALLOWED_AUDIO_EXTS.has(normalizedExt) ? normalizedExt : 'wav';
      audioFileName = `${entryId}.${safeExt}`;
      fs.writeFileSync(path.join(AUDIO_CACHE_DIR, audioFileName), audioBuffer);
    }

    // 1. Layer 1 — Immutable Raw Transcript (`raw/RAW-...md`)
    const rawBaseName = `RAW-${compactStamp}-${slug}-${shortId}`;
    const rawRelPath = `raw/${rawBaseName}.md`;
    const rawMd = `---
id: ${entryId}
type: RAW_TRANSCRIPT
title: "${classification.title.replace(/"/g, "'")}"
created_at: "${now.toISOString()}"
recorded_kst: "${humanKst}"
source: "${source}"
duration_sec: ${Number(durationSec || 0).toFixed(1)}
stt_model: "${sttMeta.model || CONFIG.sttModel}"
detected_intent: "${classification.intent}"
---

# [원문] ${classification.title}

- **녹음 시각**: ${humanKst}
- **입력 장치**: \`${source}\` (${Number(durationSec || 0).toFixed(1)}초)
- **초기 판별 정체**: **${INTENT_LABELS[classification.intent]}** (\`${classification.intent}\`, 신뢰도 ${Math.round(classification.confidence * 100)}%)
- **판별 근거**: ${classification.intentReason}

---

## 전사 원문 (Immutable Transcript)

${transcript.trim()}
`;
    fs.writeFileSync(path.join(WIKI_MIRROR_DIR, rawRelPath), rawMd, 'utf8');

    // 2. Layer 2 — Compiled Wiki Page (`wiki/<category>/...md`)
    const targetDir = INTENT_DIRS[classification.intent] || 'wiki/memos';
    const cmdId = classification.agyCommand ? `CMD-${compactStamp}-${shortId}` : null;
    const wikiBaseName = cmdId ? cmdId : `${datePart}-${slug}-${shortId}`;
    const wikiRelPath = `${targetDir}/${wikiBaseName}.md`;

    const peopleLinks = classification.people.map((p) => `[[${safeEntityName(p)}]]`).join(', ') || '없음';
    const projectLinks = classification.projects.map((p) => `[[${safeEntityName(p)}]]`).join(', ') || '[[ControlByVoice]]';

    const keyPointsMd = classification.keyPoints.length
      ? classification.keyPoints.map((pt) => `- ${pt}`).join('\n')
      : `- ${classification.summary}`;

    const actionItemsMd = classification.actionItems.length
      ? `\n## 실행 할 일 (Action Items)\n` + classification.actionItems.map((a) => `- [ ] ${a}`).join('\n') + '\n'
      : '';

    const delegationsMd = classification.delegations.length
      ? `\n## 타인 전달 지시사항 (Delegations)\n` +
        classification.delegations
          .map(
            (d) =>
              `- [ ] **[[${safeEntityName(d.assignee || '담당자')}]]** — ${d.task}${d.dueHint ? ` *(기한: ${d.dueHint})*` : ''}\n  > 전달 초안: "${d.messageDraft || d.task}"`
          )
          .join('\n') +
        '\n'
      : '';

    const agySectionMd = classification.agyCommand
      ? `\n## agy GitHub 원격 실행 명세 (\`${cmdId}\`)
- **상태**: \`queued\` (15분 주기 \`agy\` 트리거 대기 중)
- **대상 GitHub 저장소**: \`${classification.agyCommand.targetRepo}\`
- **우선순위**: \`${classification.agyCommand.priority}\`
- **정제된 작업 지시서**:
  ${classification.agyCommand.instruction}
- **완료 검증 기준**:
${classification.agyCommand.acceptanceCriteria.map((c) => `  - [ ] ${c}`).join('\n')}

### agy 실행 리포트
> 아직 실행 대기 중입니다. \`agy\`가 작업을 마치면 이 섹션에 브랜치·PR 링크와 변경 요약이 자동으로 기록됩니다.
`
      : '';

    const wikiMd = `---
id: "${cmdId || entryId}"
entry_id: "${entryId}"
title: "${classification.title.replace(/"/g, "'")}"
intent: "${classification.intent}"
created_at: "${now.toISOString()}"
source_raw: "[[${rawBaseName}]]"
people: [${classification.people.map((p) => `"${safeEntityName(p)}"`).join(', ')}]
projects: [${classification.projects.map((p) => `"${safeEntityName(p)}"`).join(', ')}]
tags: [${classification.tags.map((t) => `"${t}"`).join(', ')}]
status: "${cmdId ? 'queued' : 'compiled'}"
---

# ${classification.title}

> **정체 판별**: **${INTENT_LABELS[classification.intent]}** (\`${classification.intent}\`) — ${classification.intentReason}

- **일시**: ${humanKst}
- **원문 링크**: [[${rawBaseName}]]
- **관련 프로젝트**: ${projectLinks}
- **관련 인물**: ${peopleLinks}

## 핵심 요약
${classification.summary}

## 주요 내용
${keyPointsMd}
${actionItemsMd}${delegationsMd}${agySectionMd}
`;
    fs.writeFileSync(path.join(WIKI_MIRROR_DIR, wikiRelPath), wikiMd, 'utf8');

    const touchedFiles = [rawRelPath, wikiRelPath];

    // 3. Compound Entity Pages (`wiki/people/` & `wiki/projects/`)
    for (const rawPerson of classification.people) {
      const person = safeEntityName(rawPerson);
      if (!person) continue;
      const pRel = `wiki/people/${person}.md`;
      const pAbs = path.join(WIKI_MIRROR_DIR, pRel);
      const line = `- **${datePart}** (${INTENT_LABELS[classification.intent]}): [[${wikiBaseName}]] — ${classification.summary.slice(0, 110)}`;
      if (!fs.existsSync(pAbs)) {
        fs.writeFileSync(
          pAbs,
          `---\ntitle: "${person}"\nintent: "PERSON"\n---\n\n# ${person}\n\n음성 기록에서 자동 추출·누적된 인물 위키 문서입니다.\n\n## 타임라인\n${line}\n`,
          'utf8'
        );
      } else {
        const cur = fs.readFileSync(pAbs, 'utf8');
        fs.writeFileSync(pAbs, `${cur.trimEnd()}\n${line}\n`, 'utf8');
      }
      touchedFiles.push(pRel);
    }

    for (const rawProj of classification.projects) {
      const proj = safeEntityName(rawProj);
      if (!proj) continue;
      const prRel = `wiki/projects/${proj}.md`;
      const prAbs = path.join(WIKI_MIRROR_DIR, prRel);
      const line = `- **${datePart}** (${INTENT_LABELS[classification.intent]}): [[${wikiBaseName}]] — ${classification.title}`;
      if (!fs.existsSync(prAbs)) {
        fs.writeFileSync(
          prAbs,
          `---\ntitle: "${proj}"\nintent: "PROJECT"\ngithub_repo: "${CONFIG.defaultGithubRepo}"\n---\n\n# ${proj}\n\n음성 기록에서 자동 생성된 프로젝트 위키 문서입니다.\n\n## 타임라인\n${line}\n`,
          'utf8'
        );
      } else {
        const cur = fs.readFileSync(prAbs, 'utf8');
        fs.writeFileSync(prAbs, `${cur.trimEnd()}\n${line}\n`, 'utf8');
      }
      touchedFiles.push(prRel);
    }

    // 4. Enqueue `agy` Command Ticket (`_inbox/commands/CMD-...json`)
    let commandTicket = null;
    if (classification.agyCommand && cmdId) {
      const cmdRelPath = `_inbox/commands/${cmdId}.json`;
      commandTicket = {
        id: cmdId,
        entryId,
        status: 'queued',
        createdAt: now.toISOString(),
        recordedKst: humanKst,
        source,
        title: classification.title,
        rawTranscript: transcript.trim(),
        targetRepo: classification.agyCommand.targetRepo,
        instruction: classification.agyCommand.instruction,
        acceptanceCriteria: classification.agyCommand.acceptanceCriteria,
        priority: classification.agyCommand.priority,
        wikiPath: wikiRelPath,
        rawPath: rawRelPath,
        result: null,
      };
      fs.writeFileSync(
        path.join(WIKI_MIRROR_DIR, cmdRelPath),
        JSON.stringify(commandTicket, null, 2),
        'utf8'
      );
      touchedFiles.push(cmdRelPath);
    }

    // 5. Save Structured Entry Index
    const entries = this._loadEntries();
    const entryRecord = {
      id: entryId,
      cmdId,
      title: classification.title,
      intent: classification.intent,
      intentLabel: INTENT_LABELS[classification.intent],
      intentReason: classification.intentReason,
      confidence: classification.confidence,
      summary: classification.summary,
      keyPoints: classification.keyPoints,
      people: classification.people.map(safeEntityName).filter(Boolean),
      projects: classification.projects.map(safeEntityName).filter(Boolean),
      tags: classification.tags,
      actionItems: classification.actionItems,
      delegations: classification.delegations.map((d, idx) => ({
        id: `${entryId}-del-${idx}`,
        assignee: safeEntityName(d.assignee || '담당자'),
        task: d.task,
        dueHint: d.dueHint || '',
        messageDraft: d.messageDraft || d.task,
        done: false,
      })),
      agyCommand: commandTicket
        ? {
            id: cmdId,
            status: 'queued',
            targetRepo: commandTicket.targetRepo,
            instruction: commandTicket.instruction,
            priority: commandTicket.priority,
            prUrl: null,
            branch: null,
            resultSummary: null,
          }
        : null,
      transcript: transcript.trim(),
      rawPath: rawRelPath,
      wikiPath: wikiRelPath,
      audioFileName,
      source,
      durationSec: Number(durationSec || 0),
      sttCostKrw: sttMeta.costKrw || 0,
      llmCostKrw: classification.costKrw || 0,
      createdAt: now.toISOString(),
      recordedKst: humanKst,
    };

    entries.unshift(entryRecord);
    this._saveEntries(entries);
    touchedFiles.push('_inbox/entries-index.json');

    // 6. Update `log.md` and `index.md`
    this._prependLog(
      `- **${humanKst}** · \`[${classification.intent}]\` [[${wikiBaseName}]] (${classification.title}) — 원본: [[${rawBaseName}]]`
    );
    this._refreshIndexMd(entries);
    touchedFiles.push('log.md', 'index.md');

    // 7. Push all touched files asynchronously to Google Drive `Trio/`
    this.invalidateGraphCache();
    driveSync.enqueuePush(touchedFiles);
    this._emit('entry_ingested', entryRecord);

    return entryRecord;
  }

  _prependLog(line) {
    const cur = this.readWikiFile('log.md') || '# Trio LLM Wiki — 작업 및 음성 기록 원장 (log.md)\n\n';
    const lines = cur.split('\n');
    const headerIdx = lines.findIndex((l) => l.startsWith('# '));
    if (headerIdx >= 0) {
      lines.splice(headerIdx + 2, 0, line);
      fs.writeFileSync(path.join(WIKI_MIRROR_DIR, 'log.md'), lines.join('\n'), 'utf8');
    } else {
      fs.writeFileSync(path.join(WIKI_MIRROR_DIR, 'log.md'), `${cur}\n${line}\n`, 'utf8');
    }
  }

  _refreshIndexMd(entries) {
    const cur = this.readWikiFile('index.md') || '';
    // Preserve Section 1 (user-editable GitHub repo routing table!) up to "## 2."
    let topSection = cur;
    const sec2Match = cur.match(/^## 2\./m);
    const sec2Idx = sec2Match ? sec2Match.index : -1;
    if (sec2Idx > 0) {
      topSection = cur.slice(0, sec2Idx).trimEnd();
    } else {
      topSection = `# Trio LLM Wiki — 마스터 인덱스 (index.md)\n\n## 1. GitHub 연결 프로젝트 사전 (\`agy\` 명령 라우팅 대상)\n\n| 위키 페이지 | 음성 호출 별칭 (컨텍스트 단서) | GitHub 저장소 (\`owner/repo\`) | 설명 |\n| :--- | :--- | :--- | :--- |\n| [[ControlByVoice]] | 컨트롤바이보이스, 녹음기, 마이크, 위키 화면, 트리오 | \`${CONFIG.defaultGithubRepo}\` | M5Stack BLE 마이크 + Google Drive LLM 위키 & agy 음성 제어 |`;
    }

    const peopleDir = path.join(WIKI_MIRROR_DIR, 'wiki/people');
    const peopleFiles = fs.existsSync(peopleDir)
      ? fs.readdirSync(peopleDir).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''))
      : [];
    const peopleMd = peopleFiles.length
      ? peopleFiles.map((p) => `- [[${p}]]`).join('\n')
      : '- *(음성에서 언급되는 인물이 등장하면 자동으로 추가됩니다.)*';

    const byIntent = (intent) => {
      const subset = entries.filter((e) => e.intent === intent).slice(0, 8);
      if (!subset.length) return '- *(기록 없음)*';
      return subset
        .map((e) => {
          const base = path.posix.basename(e.wikiPath, '.md');
          return `- **${e.recordedKst.slice(0, 10)}** · [[${base}]] — ${e.title}`;
        })
        .join('\n');
    };

    const rebuilt = `${topSection}

---

## 2. 주요 인물 사전 (\`people/\`)

${peopleMd}

---

## 3. 카테고리별 최근 편찬 문서

### agy 음성 명령 (\`wiki/commands/\`)
${byIntent('AGY_COMMAND')}

### 타인 전달 명령 (\`wiki/delegations/\`)
${byIntent('DELEGATION')}

### 회의록 (\`wiki/meetings/\`)
${byIntent('MEETING')}

### 개인 메모 (\`wiki/memos/\`)
${byIntent('MEMO')}

### 사색 (\`wiki/reflections/\`)
${byIntent('REFLECTION')}
`;
    fs.writeFileSync(path.join(WIKI_MIRROR_DIR, 'index.md'), rebuilt, 'utf8');
  }

  async reclassifyEntry(entryId, newIntent) {
    await this.init();
    if (!VALID_INTENTS.includes(newIntent)) {
      throw new Error(`유효하지 않은 정체 코드입니다: ${newIntent}`);
    }
    const entries = this._loadEntries();
    const entry = entries.find((e) => e.id === entryId);
    if (!entry) throw new Error('해당 녹음 항목을 찾을 수 없습니다.');

    const oldWikiPath = this._sanitizeRelPath(entry.wikiPath);
    const isPromotingToAgy = newIntent === 'AGY_COMMAND' && !entry.agyCommand;
    if (isPromotingToAgy && !entry.cmdId) {
      entry.cmdId = `CMD-${entry.id.replace(/^REC-/, '')}`;
    }
    const newDir = INTENT_DIRS[newIntent];
    const baseName = (newIntent === 'AGY_COMMAND' && entry.cmdId)
      ? `${entry.cmdId}.md`
      : path.posix.basename(oldWikiPath);
    const newWikiPath = this._sanitizeRelPath(`${newDir}/${baseName}`);

    if (oldWikiPath !== newWikiPath && fs.existsSync(path.join(WIKI_MIRROR_DIR, oldWikiPath))) {
      const content = fs.readFileSync(path.join(WIKI_MIRROR_DIR, oldWikiPath), 'utf8')
        .replace(/intent:\s*"[^"]+"/, `intent: "${newIntent}"`);
      fs.mkdirSync(path.join(WIKI_MIRROR_DIR, newDir), { recursive: true });
      fs.writeFileSync(path.join(WIKI_MIRROR_DIR, newWikiPath), content, 'utf8');
      fs.unlinkSync(path.join(WIKI_MIRROR_DIR, oldWikiPath));
      driveSync.enqueueTrash([oldWikiPath]);
    }

    entry.intent = newIntent;
    entry.intentLabel = INTENT_LABELS[newIntent];
    entry.intentReason = '사용자가 위키 관리 화면에서 수동으로 정체를 재지정함';
    entry.wikiPath = newWikiPath;

    const touched = [newWikiPath, '_inbox/entries-index.json', 'index.md'];

    // Update retained ticket's wikiPath when an entry with an existing cmdId moves (#12)
    if (entry.cmdId && !isPromotingToAgy) {
      const existingCmdRel = this._sanitizeRelPath(`_inbox/commands/${entry.cmdId}.json`);
      const existingCmdAbs = path.join(WIKI_MIRROR_DIR, existingCmdRel);
      if (fs.existsSync(existingCmdAbs)) {
        try {
          const existingTicket = JSON.parse(fs.readFileSync(existingCmdAbs, 'utf8'));
          if (existingTicket && typeof existingTicket === 'object' && !Array.isArray(existingTicket)) {
            existingTicket.wikiPath = newWikiPath;
            fs.writeFileSync(existingCmdAbs, JSON.stringify(existingTicket, null, 2), 'utf8');
            touched.push(existingCmdRel);
          }
        } catch {
          // Ignore malformed legacy ticket
        }
      }
    }

    // If newly promoted to AGY_COMMAND and not yet queued, create command ticket! (#13)
    if (isPromotingToAgy) {
      const cmdId = entry.cmdId;
      const ticket = {
        id: cmdId,
        entryId: entry.id,
        status: 'queued',
        createdAt: new Date().toISOString(),
        recordedKst: entry.recordedKst,
        source: entry.source,
        title: entry.title,
        rawTranscript: entry.transcript,
        targetRepo: CONFIG.defaultGithubRepo,
        instruction: entry.transcript,
        acceptanceCriteria: ['요청 사항 반영 및 PR/리포트 기록'],
        priority: 'normal',
        wikiPath: newWikiPath,
        rawPath: entry.rawPath,
        result: null,
      };
      const cmdRel = this._sanitizeRelPath(`_inbox/commands/${cmdId}.json`);
      fs.writeFileSync(path.join(WIKI_MIRROR_DIR, cmdRel), JSON.stringify(ticket, null, 2), 'utf8');
      entry.agyCommand = {
        id: cmdId,
        status: 'queued',
        targetRepo: ticket.targetRepo,
        instruction: ticket.instruction,
        priority: 'normal',
        prUrl: null,
        branch: null,
        resultSummary: null,
      };
      touched.push(cmdRel);
    }

    this._saveEntries(entries);
    this._refreshIndexMd(entries);
    this.invalidateGraphCache();
    driveSync.enqueuePush(touched);
    this._emit('entry_updated', entry);
    return entry;
  }

  async toggleDelegation(delegationId, done) {
    await this.init();
    const entries = this._loadEntries();
    let updatedItem = null;
    for (const entry of entries) {
      for (const del of entry.delegations || []) {
        if (del.id === delegationId) {
          del.done = Boolean(done);
          updatedItem = { entryId: entry.id, ...del };
        }
      }
    }
    if (!updatedItem) throw new Error('전달 항목을 찾을 수 없습니다.');
    this._saveEntries(entries);
    driveSync.enqueuePush(['_inbox/entries-index.json']);
    this._emit('delegation_toggled', updatedItem);
    return updatedItem;
  }

  /**
   * Reconciles `_inbox/commands/*.json` statuses back into `entries` (so when `agy` finishes
   * a command via Google Drive or CLI, the Web Dashboard shows PR links & completion!)
   */
  listCommands() {
    const cmdDir = path.join(WIKI_MIRROR_DIR, '_inbox/commands');
    if (!fs.existsSync(cmdDir)) return [];
    const tickets = [];
    for (const name of fs.readdirSync(cmdDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(cmdDir, name), 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.id === 'string') {
          tickets.push(parsed);
        }
      } catch {
        // Ignore partial JSON
      }
    }
    tickets.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return tickets;
  }

  listEntries() {
    const entries = this._loadEntries();
    const ticketsById = new Map(this.listCommands().map((t) => [t.id, t]));
    for (const e of entries) {
      if (e.cmdId && ticketsById.has(e.cmdId)) {
        const t = ticketsById.get(e.cmdId);
        e.agyCommand = {
          id: t.id,
          status: t.status,
          targetRepo: t.targetRepo,
          instruction: t.instruction,
          priority: t.priority,
          prUrl: t.result?.prUrl || null,
          branch: t.result?.branch || null,
          resultSummary: t.result?.summary || null,
          completedAt: t.result?.completedAt || null,
        };
      }
    }
    return entries;
  }

  listWikiTree() {
    const results = [];
    const walk = (relDir) => {
      const absDir = path.join(WIKI_MIRROR_DIR, relDir);
      if (!fs.existsSync(absDir)) return;
      for (const d of fs.readdirSync(absDir, { withFileTypes: true })) {
        const rel = relDir ? `${relDir}/${d.name}` : d.name;
        if (d.isDirectory()) {
          if (d.name.startsWith('.')) continue;
          walk(rel);
        } else if (d.name.endsWith('.md')) {
          const stat = fs.statSync(path.join(WIKI_MIRROR_DIR, rel));
          results.push({
            path: rel,
            name: d.name.replace(/\.md$/, ''),
            folder: relDir || 'root',
            size: stat.size,
            updatedAt: stat.mtime.toISOString(),
            driveUrl: driveSync.getDriveUrlForPath(rel),
          });
        }
      }
    };
    walk('');
    results.sort((a, b) => {
      const rootOrder = { 'index.md': 0, 'SCHEMA.md': 1, 'log.md': 2 };
      if (a.path in rootOrder || b.path in rootOrder) {
        return (rootOrder[a.path] ?? 99) - (rootOrder[b.path] ?? 99);
      }
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return results;
  }

  searchWiki(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const files = this.listWikiTree();
    const hits = [];
    for (const f of files) {
      const content = this.readWikiFile(f.path) || '';
      const idx = content.toLowerCase().indexOf(q);
      if (idx >= 0 || f.name.toLowerCase().includes(q)) {
        const snippetStart = Math.max(0, idx - 50);
        const snippet = idx >= 0
          ? content.slice(snippetStart, snippetStart + 160).replace(/\n+/g, ' ')
          : content.slice(0, 140).replace(/\n+/g, ' ');
        hits.push({ ...f, snippet });
      }
    }
    return hits.slice(0, 30);
  }

  buildKnowledgeGraph() {
    if (this._graphCache) return this._graphCache;

    const files = this.listWikiTree();
    const nodesByPath = new Map();
    const nodesByName = new Map();
    const nodes = [];
    const edges = [];

    const classifyNodeGroup = (relPath) => {
      if (relPath === 'index.md' || relPath === 'SCHEMA.md' || relPath === 'log.md') return 'core';
      if (relPath.startsWith('wiki/projects/')) return 'project';
      if (relPath.startsWith('wiki/people/')) return 'person';
      if (relPath.startsWith('wiki/commands/')) return 'command';
      if (relPath.startsWith('wiki/delegations/')) return 'delegation';
      if (relPath.startsWith('wiki/meetings/')) return 'meeting';
      if (relPath.startsWith('wiki/reflections/')) return 'reflection';
      if (relPath.startsWith('raw/')) return 'raw';
      return 'memo';
    };

    for (const f of files) {
      const node = {
        id: f.path,
        label: f.name,
        path: f.path,
        group: classifyNodeGroup(f.path),
      };
      nodes.push(node);
      nodesByPath.set(f.path.toLowerCase(), node);
      nodesByPath.set(f.path.replace(/\.md$/i, '').toLowerCase(), node);
      if (!nodesByName.has(f.name.toLowerCase())) {
        nodesByName.set(f.name.toLowerCase(), node);
      }
    }

    const backlinks = Object.create(null);
    for (const f of files) {
      const rawContent = this.readWikiFile(f.path) || '';
      const content = rawContent.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
      const matches = [...content.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)];
      const seenTargetIds = new Set();
      for (const m of matches) {
        const targetRaw = m[1].trim().replace(/\\/g, '/').replace(/^\/+/, '');
        const targetKey = targetRaw.toLowerCase();
        if (!targetRaw) continue;

        let targetNode = nodesByPath.get(targetKey) || nodesByName.get(targetKey);
        if (!targetNode) {
          // Uncreated stub node (Karpathy wiki forward-link pattern!)
          const stubId = `stub:${targetKey}`;
          targetNode = nodesByPath.get(stubId);
          if (!targetNode) {
            targetNode = {
              id: stubId,
              label: targetRaw,
              path: null,
              group: 'stub',
            };
            nodes.push(targetNode);
            nodesByPath.set(stubId, targetNode);
          }
        }

        if (targetNode.id === f.path || seenTargetIds.has(targetNode.id)) continue;
        seenTargetIds.add(targetNode.id);

        edges.push({ source: f.path, target: targetNode.id });
        if (!backlinks[targetNode.id]) backlinks[targetNode.id] = [];
        backlinks[targetNode.id].push({ from: f.name, path: f.path });
      }
    }

    this._graphCache = { nodes, edges, backlinks };
    return this._graphCache;
  }
}

export const wikiStore = new WikiStore();
