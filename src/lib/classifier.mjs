import { CONFIG } from './config.mjs';
import { recordSpend } from './budget.mjs';

export const VALID_INTENTS = [
  'AGY_COMMAND',
  'DELEGATION',
  'MEETING',
  'REFLECTION',
  'MEMO',
];

export const INTENT_LABELS = {
  AGY_COMMAND: 'agy 명령',
  DELEGATION: '타인 전달 명령',
  MEETING: '회의록',
  REFLECTION: '사색',
  MEMO: '개인 메모',
};

function heuristicClassify(transcript, forceMode = 'normal') {
  const t = transcript.trim();
  const lower = t.toLowerCase();
  const isAgy =
    forceMode === 'agy' ||
    /앤티그래비티|안티그래비티|\bagy\b|에이지와이|(?:pr|피알)\s*올려|버그\s*고쳐\s*줘|코드\s*수정해\s*줘/.test(lower);
  const isDelegation =
    !isAgy && /전해\s*줘|전달해|달라고\s*해|요청해야|지시해야|말해야겠다|보내라고/.test(lower);
  const isMeeting =
    !isAgy && !isDelegation && (t.length > 260 || /회의|미팅|안건|논의|합의|일정\s*조율/.test(lower));
  const isReflection =
    !isAgy && !isDelegation && !isMeeting && /생각해\s*보니|요즘\s*느끼는|삶|돌아보면|마음|성찰|사색/.test(lower);

  const intent = isAgy
    ? 'AGY_COMMAND'
    : isDelegation
      ? 'DELEGATION'
      : isMeeting
        ? 'MEETING'
        : isReflection
          ? 'REFLECTION'
          : 'MEMO';

  const firstSentence = t.split(/[.!?\n]/)[0].trim().slice(0, 36) || '음성 기록';
  return {
    intent,
    intentReason:
      forceMode === 'agy'
        ? 'M5 마이크 버튼 agy 우선 모드로 녹음되어 즉시 agy 명령으로 분류됨'
        : '발화 키워드 및 문맥 휴리스틱 기반 자동 분류',
    confidence: 0.78,
    title: firstSentence,
    summary: t.slice(0, 220),
    keyPoints: [t.slice(0, 160)],
    people: [],
    projects: ['ControlByVoice'],
    tags: [intent.toLowerCase()],
    actionItems: [],
    delegations:
      intent === 'DELEGATION'
        ? [{ assignee: '담당자', task: t, dueHint: '', messageDraft: t }]
        : [],
    agyCommand:
      intent === 'AGY_COMMAND'
        ? {
            targetRepo: CONFIG.defaultGithubRepo,
            instruction: t,
            acceptanceCriteria: ['요청 사항을 코드 또는 문서에 반영하고 동작을 검증할 것'],
            priority: forceMode === 'agy' ? 'urgent' : 'normal',
          }
        : null,
    costKrw: 0,
    provider: 'heuristic',
  };
}

function extractJsonObject(rawText) {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
  }
  return JSON.parse(cleaned);
}

/**
 * Context-First Voice Classifier & Wiki Entity Extractor.
 * Reads live `index.md` context so incoming voice clips are immediately identified
 * and linked against existing projects, GitHub repos, and people.
 */
export async function classifyTranscriptWithContext({
  transcript,
  indexContextMd = '',
  forceMode = 'normal',
}) {
  if (!transcript || !transcript.trim()) {
    throw new Error('빈 전사 텍스트는 분류할 수 없습니다.');
  }

  if (!CONFIG.pleumApiKey) {
    return heuristicClassify(transcript, forceMode);
  }

  const systemPrompt = `당신은 사용자의 삶의 모든 음성 기록을 편찬하는 'Karpathy LLM Wiki 컨텍스트 라우터'입니다.
아래 [현재 위키 컨텍스트(index.md)]를 참고하여, 새로 들어온 [음성 전사 원문]의 정체(intent)를 즉시 판별하고 구조화된 JSON만 출력하세요.

[분류 규칙]
1. intent는 반드시 다음 5개 중 하나입니다:
   - "AGY_COMMAND": GitHub에 연결된 코딩 에이전트 agy(앤티그래비티)에게 내리는 코드 수정, 기능 추가, 버그 픽스, 문서 작업, PR 생성 명령 (또는 forceMode="agy" 인 경우 무조건 AGY_COMMAND)
   - "DELEGATION": 다른 사람(동료, 팀원, 지인 등)에게 전달하거나 지시·요청할 내용
   - "MEETING": 회의, 미팅 논의 요약, 복수 참여자 대화 기록
   - "REFLECTION": 개인적인 사색, 성찰, 철학, 일기, 에세이 글감
   - "MEMO": 개인 메모, 아이디어, 기억해 둘 사실, 개인 할 일
2. 회의록이나 개인 메모 도중에 agy 명령이나 타인 전달 지시가 함께 언급되었다면 delegations 또는 agyCommand 필드도 함께 채우세요.
3. agyCommand.targetRepo는 [현재 위키 컨텍스트]의 GitHub 저장소 표에서 가장 알맞은 owner/repo를 매칭하고, 불명확하면 "${CONFIG.defaultGithubRepo}"를 기본값으로 넣으세요.
4. agyCommand.instruction은 사용자가 길에서 구어체로 말한 내용을, 집에서 결과를 바로 확인할 수 있도록 agy 에이전트가 오해 없이 수행할 명확한 엔지니어링 작업 지시서로 다듬어 작성하세요.

[출력 JSON 스키마 — 반드시 순수 JSON 객체만 반환]
{
  "intent": "AGY_COMMAND | DELEGATION | MEETING | REFLECTION | MEMO",
  "intentReason": "위키 컨텍스트와 발화 단서를 근거로 정체를 판별한 이유 1문장(한국어)",
  "confidence": 0.95,
  "title": "핵심 제목 (35자 이내 한국어)",
  "summary": "2~4문장 핵심 요약 (한국어)",
  "keyPoints": ["핵심 요점 1", "핵심 요점 2"],
  "people": ["언급된 인물 실명/호칭 (없으면 빈 배열, '앤티그래비티/agy'는 제외)"],
  "projects": ["매칭된 위키 프로젝트명 (예: ControlByVoice)"],
  "tags": ["소문자-태그"],
  "actionItems": ["내가 직접 할 일 (없으면 빈 배열)"],
  "delegations": [
    {
      "assignee": "전달 대상 이름",
      "task": "전달할 핵심 지시/요청 사항",
      "dueHint": "기한 단서 (없으면 빈 문자열)",
      "messageDraft": "카톡/슬랙/메일로 바로 복사해 보낼 수 있는 정중한 전달 문구 초안"
    }
  ],
  "agyCommand": null 또는 {
    "targetRepo": "owner/repo",
    "instruction": "agy가 실행할 구체적 코드/문서 작업 명세",
    "acceptanceCriteria": ["검증 기준 1", "검증 기준 2"],
    "priority": "normal | urgent"
  }
}`;

  const userPrompt = `[녹음 버튼 모드]: ${forceMode === 'agy' ? 'agy 강제 명령 모드 (반드시 AGY_COMMAND로 분류)' : '일반 문맥 자동 판별 모드'}

[현재 위키 컨텍스트 (index.md 발췌)]:
${indexContextMd.slice(0, 3500)}

[음성 전사 원문]:
${transcript}`;

  try {
    const endpointUrl = new URL(`${CONFIG.pleumBaseUrl}/chat/completions`);
    if (endpointUrl.protocol !== 'https:') {
      throw new Error('Classifier endpoint must use HTTPS');
    }

    const res = await fetch(endpointUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      headers: {
        Authorization: `Bearer ${CONFIG.pleumApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: CONFIG.classifierModel,
        temperature: 0.15,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`Classifier HTTP ${res.status}`);
    }

    const data = await res.json();
    const rawContent = data.choices?.[0]?.message?.content;
    if (typeof rawContent !== 'string' || !rawContent.trim()) {
      throw new Error('Classifier returned empty completion content');
    }
    const parsed = extractJsonObject(rawContent);

    const krw = data.cost?.krw ?? 0.2;
    const usd = data.cost?.usd ?? 0.00015;
    try {
      recordSpend({ kind: 'llm', krw, usd, model: CONFIG.classifierModel });
    } catch {
      // Preserve valid LLM classification even if local ledger write fails
    }

    let intent = VALID_INTENTS.includes(parsed.intent) ? parsed.intent : 'MEMO';
    if (forceMode === 'agy') intent = 'AGY_COMMAND';

    const agyCmdRaw = parsed.agyCommand || (intent === 'AGY_COMMAND' ? {
      targetRepo: CONFIG.defaultGithubRepo,
      instruction: transcript.trim(),
      acceptanceCriteria: ['요청 사항 반영 및 빌드/테스트 통과 확인'],
      priority: forceMode === 'agy' ? 'urgent' : 'normal',
    } : null);

    const normalizedDelegations = Array.isArray(parsed.delegations)
      ? parsed.delegations
          .filter((d) => d && typeof d === 'object' && !Array.isArray(d) && typeof d.task === 'string' && d.task.trim())
          .map((d) => ({
            assignee: typeof d.assignee === 'string' && d.assignee.trim() ? d.assignee.trim() : '담당자',
            task: d.task.trim(),
            dueHint: typeof d.dueHint === 'string' ? d.dueHint.trim() : '',
            messageDraft: typeof d.messageDraft === 'string' ? d.messageDraft.trim() : '',
          }))
      : [];

    const normalizedCriteria = Array.isArray(agyCmdRaw?.acceptanceCriteria)
      ? agyCmdRaw.acceptanceCriteria
          .filter((c) => typeof c === 'string' && c.trim())
          .map((c) => c.trim())
      : [];

    return {
      intent,
      intentReason: parsed.intentReason || '위키 컨텍스트 기반 자동 판별',
      confidence: Number.isFinite(Number(parsed.confidence)) ? Number(parsed.confidence) : 0.9,
      title: (String(parsed.title || '').trim() || transcript.slice(0, 32)).trim(),
      summary: (String(parsed.summary || '').trim() || transcript.slice(0, 220)).trim(),
      keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.filter((v) => typeof v === 'string' && v.trim()) : [],
      people: Array.isArray(parsed.people) ? parsed.people.filter((v) => typeof v === 'string' && v.trim()) : [],
      projects: Array.isArray(parsed.projects) && parsed.projects.length > 0
        ? parsed.projects.filter((v) => typeof v === 'string' && v.trim())
        : [],
      tags: Array.isArray(parsed.tags) ? parsed.tags.filter((v) => typeof v === 'string' && v.trim()) : [],
      actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems.filter((v) => typeof v === 'string' && v.trim()) : [],
      delegations: normalizedDelegations,
      agyCommand: agyCmdRaw
        ? {
            targetRepo: String(agyCmdRaw.targetRepo || '').trim() || CONFIG.defaultGithubRepo,
            instruction: String(agyCmdRaw.instruction || '').trim() || transcript.trim(),
            acceptanceCriteria: normalizedCriteria.length
              ? normalizedCriteria
              : ['요청 사항 구현 및 PR/리포트 생성'],
            priority: agyCmdRaw.priority === 'urgent' || forceMode === 'agy' ? 'urgent' : 'normal',
          }
        : null,
      costKrw: krw,
      provider: 'llm',
    };
  } catch {
    return heuristicClassify(transcript, forceMode);
  }
}
