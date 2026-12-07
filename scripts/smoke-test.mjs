#!/usr/bin/env node
import assert from 'node:assert/strict';
import { classifyTranscriptWithContext } from '../src/lib/classifier.mjs';
import { wikiStore } from '../src/lib/wiki-store.mjs';

async function runSmoke() {
  await wikiStore.init();
  const indexMd = wikiStore.readWikiFile('index.md') || '';

  console.log('[smoke] 1. Testing real PleumRouter Flash-Lite context classification (AGY_COMMAND)...');
  const agyRes = await classifyTranscriptWithContext({
    transcript: '앤티그래비티야, 컨트롤바이보이스 저장소 README 하단에 M5 마이크 원버튼 조작 요약표를 보기 좋게 추가해서 PR 올려줘.',
    indexContextMd: indexMd,
    forceMode: 'normal',
  });
  console.log('  -> Classified intent:', agyRes.intent, '| Provider:', agyRes.provider, '| Repo:', agyRes.agyCommand?.targetRepo, '| Reason:', agyRes.intentReason);
  assert.equal(agyRes.provider, 'llm', 'Live-provider smoke test requires live LLM response (got heuristic fallback)');
  assert.equal(agyRes.intent, 'AGY_COMMAND');
  assert.equal(agyRes.agyCommand?.targetRepo, 'the41220-tech/controlbyvoice');

  console.log('[smoke] 2. Testing real context classification (DELEGATION)...');
  const delRes = await classifyTranscriptWithContext({
    transcript: '박 팀장님께 이번 주 금요일 오후 3시까지 1분기 예산안 검토 의견 부탁드린다고 메시지 보내야겠다.',
    indexContextMd: indexMd,
    forceMode: 'normal',
  });
  console.log('  -> Classified intent:', delRes.intent, '| Provider:', delRes.provider, '| Assignee:', delRes.delegations?.[0]?.assignee);
  assert.equal(delRes.provider, 'llm', 'Live-provider smoke test requires live LLM response (got heuristic fallback)');
  assert.equal(delRes.intent, 'DELEGATION');
  assert.ok(delRes.delegations.length >= 1);

  console.log('[smoke] ALL PASSED!');
}

runSmoke().catch((err) => {
  console.error('[smoke] FAILED:', err);
  process.exit(1);
});
