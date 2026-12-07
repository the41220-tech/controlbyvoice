#!/usr/bin/env node
import { wikiStore } from '../src/lib/wiki-store.mjs';
import { driveSync } from '../src/lib/drive-sync.mjs';

const FOLDERS = [
  '_inbox',
  '_inbox/commands',
  'raw',
  'wiki',
  'wiki/meetings',
  'wiki/memos',
  'wiki/commands',
  'wiki/reflections',
  'wiki/delegations',
  'wiki/people',
  'wiki/projects',
];

const SEED_FILES = [
  'SCHEMA.md',
  'index.md',
  'log.md',
  'wiki/projects/ControlByVoice.md',
  '_inbox/entries-index.json',
];

async function main() {
  await wikiStore.init();
  const mode = await driveSync.detectMode();
  console.log(`[init-drive-wiki] Drive mode: ${mode} (Folder: ${driveSync.rootFolderId})`);

  if (mode === 'local-only') {
    console.log('[init-drive-wiki] Running in local-only mode. Seed files prepared in data/wiki/.');
    return;
  }

  for (const dir of FOLDERS) {
    const id = await driveSync.ensureFolder(dir);
    console.log(`  [folder] ${dir} -> ${id}`);
  }

  for (const file of SEED_FILES) {
    const existingId = await driveSync.findRemoteFileId(file);
    if (existingId) {
      console.log(`  [exists] ${file} -> ${existingId} (preserved remote file)`);
      continue;
    }
    const id = await driveSync.pushFile(file);
    console.log(`  [file]   ${file} -> ${id}`);
  }

  console.log('[init-drive-wiki] Trio/ Karpathy 3-Layer LLM Wiki initialized on Google Drive.');
}

main().catch((err) => {
  console.error('[init-drive-wiki] Error:', err);
  process.exit(1);
});
