import { CONFIG } from './config.mjs';
import { recordSpend } from './budget.mjs';

/**
 * Transcribes audio buffer in real time using:
 * 1) Groq Whisper Turbo ($0.04/hr ~= 56 KRW/hr) when GROQ_API_KEY is set
 * 2) PleumRouter Whisper Turbo (returns exact `cost.krw`) when PLEUM_API_KEY / BV_LLM_FALLBACK_API_KEY is set
 */
export async function transcribeAudioBuffer({
  audioBuffer,
  mimeType = 'audio/wav',
  fileName = 'recording.wav',
  durationSec = 0,
  vocabularyHint = '',
}) {
  const providers = [];
  if (CONFIG.groqApiKey) {
    providers.push({
      name: 'groq',
      url: `${CONFIG.groqBaseUrl}/audio/transcriptions`,
      apiKey: CONFIG.groqApiKey,
      model: CONFIG.sttModel,
    });
  }
  if (CONFIG.pleumApiKey) {
    providers.push({
      name: 'pleumrouter',
      url: `${CONFIG.pleumBaseUrl}/audio/transcriptions`,
      apiKey: CONFIG.pleumApiKey,
      model: CONFIG.sttModel,
    });
  }

  if (providers.length === 0) {
    throw new Error('전사 API 키가 설정되지 않았습니다 (PLEUM_API_KEY 또는 GROQ_API_KEY 필요).');
  }

  const promptHint = [
    '한국어 및 영어 혼용 음성 기록. 고유명사: Antigravity, agy, 앤티그래비티, ControlByVoice, 컨트롤바이보이스, Trio, M5Stack, GitHub, PR, 커밋.',
    vocabularyHint,
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, 600);

  let lastError = null;
  for (const p of providers) {
    try {
      const form = new FormData();
      const blob = new Blob([audioBuffer], { type: mimeType });
      form.append('file', blob, fileName);
      form.append('model', p.model);
      form.append('language', 'ko');
      form.append('prompt', promptHint);

      const started = Date.now();
      const res = await fetch(p.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${p.apiKey}` },
        body: form,
      });

      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`${p.name} STT HTTP ${res.status}: ${errBody.slice(0, 240)}`);
      }

      const data = await res.json();
      const latencyMs = Date.now() - started;
      const text = (data.text || '').trim();

      // Calculate KRW cost: exact from PleumRouter `cost.krw`, or $0.04/hr (~56 KRW/hr) on Groq
      const estSec = durationSec > 0 ? durationSec : Math.max(1, audioBuffer.length / 32000);
      const usd = data.cost?.usd ?? (p.name === 'groq' ? (estSec / 3600) * 0.04 : 0);
      const krw = data.cost?.krw ?? Number((usd * 1380).toFixed(2));

      recordSpend({
        kind: 'stt',
        krw,
        usd,
        audioSeconds: estSec,
        model: `${p.name}:${p.model}`,
      });

      return {
        text,
        provider: p.name,
        model: data.model || p.model,
        latencyMs,
        durationSec: Number(estSec.toFixed(1)),
        costKrw: krw,
        costUsd: usd,
      };
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError || new Error('모든 STT 공급자 호출에 실패했습니다.');
}
