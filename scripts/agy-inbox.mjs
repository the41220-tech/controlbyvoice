#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { WIKI_MIRROR_DIR } from '../src/lib/config.mjs';
import { driveSync } from '../src/lib/drive-sync.mjs';
import { wikiStore } from '../src/lib/wiki-store.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const subcmd = args._[0] || 'list';

  await wikiStore.init();
  await driveSync.pullFromDrive(['', '_inbox/commands', 'wiki/commands', 'wiki/projects']);

  const cmdDir = path.join(WIKI_MIRROR_DIR, '_inbox/commands');
  fs.mkdirSync(cmdDir, { recursive: true });

  if (subcmd === 'list') {
    const queuedOnly = Boolean(args['queued-only'] || args.queued);
    const items = wikiStore
      .listCommands()
      .filter((c) => (!queuedOnly ? true : c.status === 'queued'));
    console.log(JSON.stringify(items, null, 2));
    return;
  }

  if (subcmd === 'claim') {
    const cmdId = args._[1];
    if (!cmdId) throw new Error('Usage: agy-inbox.mjs claim <CMD_ID>');
    const rel = `_inbox/commands/${cmdId}.json`;
    const abs = path.join(WIKI_MIRROR_DIR, rel);
    if (!fs.existsSync(abs)) throw new Error(`Command ticket not found: ${cmdId}`);

    const ticket = JSON.parse(fs.readFileSync(abs, 'utf8'));
    ticket.status = 'in_progress';
    ticket.claimedAt = new Date().toISOString();
    fs.writeFileSync(abs, JSON.stringify(ticket, null, 2), 'utf8');
    await driveSync.pushFile(rel);
    console.log(JSON.stringify(ticket, null, 2));
    return;
  }

  if (subcmd === 'complete') {
    const cmdId = args._[1];
    if (!cmdId) throw new Error('Usage: agy-inbox.mjs complete <CMD_ID> --summary "..." [--pr URL] [--branch NAME]');
    const summary = String(args.summary || '요청된 코드/문서 작업을 완료했습니다.').trim();
    const prUrl = args.pr ? String(args.pr).trim() : null;
    const branch = args.branch ? String(args.branch).trim() : null;
    const status = args.failed ? 'failed' : 'completed';

    const rel = `_inbox/commands/${cmdId}.json`;
    const abs = path.join(WIKI_MIRROR_DIR, rel);
    if (!fs.existsSync(abs)) throw new Error(`Command ticket not found: ${cmdId}`);

    const ticket = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const completedAt = new Date().toISOString();
    const kst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' KST';

    ticket.status = status;
    ticket.result = {
      summary,
      prUrl,
      branch,
      completedAt,
      completedKst: kst,
    };
    fs.writeFileSync(abs, JSON.stringify(ticket, null, 2), 'utf8');

    const toPush = [rel];

    // Update compiled Wiki report page (`wiki/commands/CMD-...md`)
    if (ticket.wikiPath) {
      const wikiAbs = path.join(WIKI_MIRROR_DIR, ticket.wikiPath);
      if (fs.existsSync(wikiAbs)) {
        let md = fs.readFileSync(wikiAbs, 'utf8');
        md = md
          .replace(/status:\s*"[^"]+"/, `status: "${status}"`)
          .replace(/- \*\*상태\*\*: `[^`]+`[^\n]*/, `- **상태**: \`${status}\` (${kst} 완료)`)
          .replace(/- \[ \] /g, '- [x] ');

        const reportBlock = `### agy 실행 리포트
- **완료 시각**: ${kst}
- **대상 저장소**: \`${ticket.targetRepo}\`
${branch ? `- **작업 브랜치**: \`${branch}\`\n` : ''}${prUrl ? `- **GitHub PR / 결과 링크**: [${prUrl}](${prUrl})\n` : ''}- **요약**: ${summary}
`;
        if (md.includes('### agy 실행 리포트')) {
          md = md.replace(/### agy 실행 리포트[\s\S]*$/, reportBlock);
        } else {
          md = `${md.trimEnd()}\n\n${reportBlock}`;
        }
        fs.writeFileSync(wikiAbs, md, 'utf8');
        toPush.push(ticket.wikiPath);
      }
    }

    // Append completion record to `log.md`
    const logCur = wikiStore.readWikiFile('log.md') || '# Trio LLM Wiki — 작업 및 음성 기록 원장 (log.md)\n\n';
    const logLine = `- **${kst}** · \`[AGY_DONE]\` [[${cmdId}]] (${ticket.targetRepo}) — ${summary}${prUrl ? ` ([PR 보기](${prUrl}))` : ''}`;
    const lines = logCur.split('\n');
    const hIdx = lines.findIndex((l) => l.startsWith('# '));
    if (hIdx >= 0) lines.splice(hIdx + 2, 0, logLine);
    else lines.push(logLine);
    fs.writeFileSync(path.join(WIKI_MIRROR_DIR, 'log.md'), lines.join('\n'), 'utf8');
    toPush.push('log.md');

    for (const f of toPush) {
      await driveSync.pushFile(f);
    }

    console.log(JSON.stringify({ ok: true, ticket }, null, 2));
    return;
  }

  if (subcmd === 'sync') {
    const pulled = await driveSync.pullFromDrive([
      '',
      '_inbox',
      '_inbox/commands',
      'wiki/commands',
      'wiki/projects',
      'wiki/people',
    ]);
    console.log(JSON.stringify({ ok: true, ...pulled }, null, 2));
    return;
  }

  throw new Error(`Unknown subcommand: ${subcmd}`);
}

main().catch((err) => {
  console.error('[agy-inbox] Error:', err.message);
  process.exit(1);
});
