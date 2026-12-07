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

function validateCmdId(cmdId) {
  const clean = String(cmdId || '').trim();
  if (!clean || !/^[A-Za-z0-9_-]+$/.test(clean) || clean.includes('..')) {
    throw new Error(`Invalid command ID: ${cmdId}`);
  }
  return clean;
}

function resolveSafeWikiPath(relPath) {
  const normalized = path.posix.normalize(String(relPath || '').replace(/\\/g, '/')).replace(/^\/+/, '');
  const mirrorRoot = path.resolve(WIKI_MIRROR_DIR);
  const abs = path.resolve(mirrorRoot, normalized);
  if (
    !normalized ||
    !normalized.endsWith('.md') ||
    normalized === '_inbox' ||
    normalized.startsWith('_inbox/') ||
    !abs.startsWith(mirrorRoot + path.sep)
  ) {
    throw new Error(`Invalid ticket wikiPath: ${relPath}`);
  }
  return { rel: normalized, abs };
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
    const rawId = args._[1];
    if (!rawId) throw new Error('Usage: agy-inbox.mjs claim <CMD_ID>');
    const cmdId = validateCmdId(rawId);
    const rel = `_inbox/commands/${cmdId}.json`;
    const abs = path.join(WIKI_MIRROR_DIR, rel);
    if (!fs.existsSync(abs)) throw new Error(`Command ticket not found: ${cmdId}`);

    const ticket = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (ticket.status !== 'queued') {
      throw new Error(`Command ticket ${cmdId} is not queued (current status: ${ticket.status})`);
    }
    ticket.status = 'in_progress';
    ticket.claimedAt = new Date().toISOString();
    fs.writeFileSync(abs, JSON.stringify(ticket, null, 2), 'utf8');
    driveSync.markPendingPush([rel]);
    await driveSync.pushFile(rel);
    console.log(JSON.stringify(ticket, null, 2));
    return;
  }

  if (subcmd === 'complete') {
    const rawId = args._[1];
    if (!rawId) throw new Error('Usage: agy-inbox.mjs complete <CMD_ID> --summary "..." [--pr URL] [--branch NAME]');
    const cmdId = validateCmdId(rawId);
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

    const toPush = [];

    // Update compiled Wiki report page (`wiki/commands/CMD-...md`) before marking ticket uploaded
    if (ticket.wikiPath) {
      const { rel: safeWikiRel, abs: wikiAbs } = resolveSafeWikiPath(ticket.wikiPath);
      if (fs.existsSync(wikiAbs)) {
        let md = fs.readFileSync(wikiAbs, 'utf8');
        const statusNote = status === 'completed' ? `${kst} 완료` : `${kst} 실행 실패`;
        md = md
          .replace(/status:\s*"[^"]+"/, `status: "${status}"`)
          .replace(/- \*\*상태\*\*: `[^`]+`[^\n]*/, `- **상태**: \`${status}\` (${statusNote})`);
        if (status === 'completed') {
          md = md.replace(/- \[ \] /g, '- [x] ');
        }

        const reportBlock = `### agy 실행 리포트
- **완료 시각**: ${kst}
- **실행 상태**: \`${status}\`
- **대상 저장소**: \`${ticket.targetRepo}\`
${branch ? `- **작업 브랜치**: \`${branch}\`\n` : ''}${prUrl ? `- **GitHub PR / 결과 링크**: [${prUrl}](${prUrl})\n` : ''}- **요약**: ${summary}
`;
        if (md.includes('### agy 실행 리포트')) {
          md = md.replace(/### agy 실행 리포트[\s\S]*$/, reportBlock);
        } else {
          md = `${md.trimEnd()}\n\n${reportBlock}`;
        }
        fs.writeFileSync(wikiAbs, md, 'utf8');
        toPush.push(safeWikiRel);
      }
    }

    // Append completion record to `log.md` idempotently
    const logCur = wikiStore.readWikiFile('log.md') || '# Trio LLM Wiki — 작업 및 음성 기록 원장 (log.md)\n\n';
    const logTag = status === 'completed' ? '[AGY_DONE]' : '[AGY_FAILED]';
    const logMarker = `\`${logTag}\` [[${cmdId}]]`;
    if (!logCur.includes(logMarker)) {
      const logLine = `- **${kst}** · ${logMarker} (${ticket.targetRepo}) — ${summary}${prUrl ? ` ([PR 보기](${prUrl}))` : ''}`;
      const lines = logCur.split('\n');
      const hIdx = lines.findIndex((l) => l.startsWith('# '));
      if (hIdx >= 0) lines.splice(hIdx + 2, 0, logLine);
      else lines.push(logLine);
      fs.writeFileSync(path.join(WIKI_MIRROR_DIR, 'log.md'), lines.join('\n'), 'utf8');
    }
    toPush.push('log.md');
    // Push report & log before finalizing ticket status on Drive, persisting all in pendingPushes outbox first
    toPush.push(rel);
    driveSync.markPendingPush(toPush);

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
