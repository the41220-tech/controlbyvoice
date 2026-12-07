import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, STATE_DIR, WIKI_MIRROR_DIR } from './config.mjs';

const execFileAsync = promisify(execFile);
const DRIVE_MAP_FILE = path.join(STATE_DIR, 'drive-map.json');

/**
 * Dual-Engine Google Drive Synchronizer for Trio/ (1P1uSV3WUrcmGRAlKBQV0x1rRw35h4eDW):
 * 1) Production Railway Mode: Direct Google Drive v3 REST API using OAuth2 Refresh Token
 *    OR Service Account JSON (zero external npm packages).
 * 2) Antigravity / Local CLI Mode: Seamless fallback to pre-authenticated `gdrive` CLI.
 */
export class DriveSync {
  constructor(rootFolderId = CONFIG.googleDriveFolderId) {
    this.rootFolderId = rootFolderId;
    this.map = { rootFolderId, folders: { '': rootFolderId }, files: {}, pendingPushes: [] };
    this.pendingPushes = new Set();
    this.pullListeners = new Set();
    this.mode = 'none';
    this.cachedAccessToken = null;
    this.tokenExpiresAt = 0;
    this.syncQueue = Promise.resolve();
    this.lastSyncAt = null;
    this.lastError = null;
    this._loadMap();
  }

  onPull(fn) {
    this.pullListeners.add(fn);
    return () => this.pullListeners.delete(fn);
  }

  _loadMap() {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    if (fs.existsSync(DRIVE_MAP_FILE)) {
      try {
        const loaded = JSON.parse(fs.readFileSync(DRIVE_MAP_FILE, 'utf8'));
        if (loaded?.rootFolderId === this.rootFolderId) {
          if (loaded?.folders && typeof loaded.folders === 'object') {
            this.map.folders = { ...loaded.folders, '': this.rootFolderId };
          }
          if (loaded?.files && typeof loaded.files === 'object') {
            this.map.files = loaded.files;
          }
          if (Array.isArray(loaded?.pendingPushes)) {
            for (const p of loaded.pendingPushes) {
              const norm = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
              if (norm) this.pendingPushes.add(norm);
            }
          }
        }
      } catch {
        // Re-initialize clean map
      }
    }
    this.map.pendingPushes = [...this.pendingPushes];
  }

  _saveMap() {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    this.map.rootFolderId = this.rootFolderId;
    this.map.pendingPushes = [...this.pendingPushes];
    const tmpFile = `${DRIVE_MAP_FILE}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpFile, JSON.stringify(this.map, null, 2), 'utf8');
      fs.renameSync(tmpFile, DRIVE_MAP_FILE);
    } finally {
      if (fs.existsSync(tmpFile)) {
        try {
          fs.unlinkSync(tmpFile);
        } catch {
          // Ignore temp cleanup error
        }
      }
    }
  }

  markPendingPush(relPaths) {
    const list = Array.isArray(relPaths) ? relPaths : [relPaths];
    let changed = false;
    for (const p of list) {
      const norm = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (norm && !this.pendingPushes.has(norm)) {
        this.pendingPushes.add(norm);
        changed = true;
      }
    }
    if (changed) this._saveMap();
  }

  clearPendingPush(relPath) {
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (this.pendingPushes.delete(norm)) {
      this._saveMap();
    }
  }

  async _execGdrive(args, timeout = 25_000) {
    const bin = this.gdriveBin || (fs.existsSync('/opt/antigravity/bin/gdrive') ? '/opt/antigravity/bin/gdrive' : 'gdrive');
    this.gdriveBin = bin;
    return execFileAsync(bin, args, { timeout });
  }

  async detectMode() {
    if (this.mode !== 'none') return this.mode;
    if (!this.rootFolderId) {
      this.mode = 'local-only';
      return this.mode;
    }
    if (CONFIG.googleRefreshToken && CONFIG.googleClientId && CONFIG.googleClientSecret) {
      this.mode = 'rest-oauth';
      return this.mode;
    }
    if (CONFIG.googleServiceAccountJson) {
      this.mode = 'rest-sa';
      return this.mode;
    }
    try {
      const { stdout, stderr } = await this._execGdrive(['auth', 'status'], 5000);
      if (`${stdout}\n${stderr}`.includes('Logged in')) {
        this.mode = 'gdrive-cli';
        return this.mode;
      }
    } catch {
      // gdrive CLI not installed or not signed in
    }
    this.mode = 'local-only';
    return this.mode;
  }

  async getStatus() {
    const mode = await this.detectMode();
    return {
      mode,
      connected: mode !== 'local-only',
      rootFolderId: this.rootFolderId,
      rootFolderUrl: `https://drive.google.com/drive/folders/${this.rootFolderId}`,
      trackedFolders: Object.keys(this.map.folders).length,
      trackedFiles: Object.keys(this.map.files).length,
      pendingPushes: this.pendingPushes.size,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
    };
  }

  // --- REST API Authentication Helpers (Zero Dependency) ---
  async _getRestToken() {
    if (this.cachedAccessToken && Date.now() < this.tokenExpiresAt - 60_000) {
      return this.cachedAccessToken;
    }
    if (this.mode === 'rest-oauth') {
      const body = new URLSearchParams({
        client_id: CONFIG.googleClientId,
        client_secret: CONFIG.googleClientSecret,
        refresh_token: CONFIG.googleRefreshToken,
        grant_type: 'refresh_token',
      });
      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      if (!res.ok) throw new Error(`Google OAuth refresh failed: ${res.status}`);
      const data = await res.json();
      this.cachedAccessToken = data.access_token;
      this.tokenExpiresAt = Date.now() + (data.expires_in || 3500) * 1000;
      return this.cachedAccessToken;
    }

    if (this.mode === 'rest-sa') {
      const sa = JSON.parse(CONFIG.googleServiceAccountJson);
      const now = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const claim = Buffer.from(JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/drive',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600,
      })).toString('base64url');
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(`${header}.${claim}`);
      const sig = signer.sign(sa.private_key, 'base64url');
      const assertion = `${header}.${claim}.${sig}`;

      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
      });
      if (!res.ok) throw new Error(`Google SA token failed: ${res.status}`);
      const data = await res.json();
      this.cachedAccessToken = data.access_token;
      this.tokenExpiresAt = Date.now() + (data.expires_in || 3500) * 1000;
      return this.cachedAccessToken;
    }
    throw new Error('REST Drive mode not active');
  }

  // --- Low-level Folder/File Primitives ---
  async _listChildren(parentId) {
    const mode = await this.detectMode();
    if (mode === 'local-only') return [];

    if (mode === 'gdrive-cli') {
      const { stdout } = await this._execGdrive(['readonly', 'ls', parentId, '--json'], 30_000);
      const parsed = JSON.parse(stdout || '[]');
      const items = Array.isArray(parsed) ? parsed : (parsed.files || parsed.items || []);
      return items.map((it) => ({
        id: it.id || it.ID,
        name: it.name || it.Name,
        mimeType: it.mimeType || it.MimeType || (it.type === 'folder' || it.Type === 'folder'
          ? 'application/vnd.google-apps.folder'
          : 'application/octet-stream'),
      }));
    }

    const token = await this._getRestToken();
    const q = encodeURIComponent(`'${parentId}' in parents and trashed = false`);
    const allFiles = [];
    let pageToken = '';
    do {
      const pageParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=1000&fields=nextPageToken,files(id,name,mimeType)${pageParam}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!res.ok) throw new Error(`Drive list failed: ${res.status}`);
      const data = await res.json();
      if (Array.isArray(data.files)) allFiles.push(...data.files);
      pageToken = data.nextPageToken || '';
    } while (pageToken);
    return allFiles;
  }

  async _extractGdriveId(stdout, parentId, expectedName) {
    const trimmed = String(stdout || '').trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        const id = parsed.id || parsed.ID || parsed.file?.id;
        if (id) return id;
      } catch {
        // Fall through to regex / listing lookup
      }
    }
    const idMatch = trimmed.match(/\bID:\s*([A-Za-z0-9_-]{15,})/i) || trimmed.match(/\(([A-Za-z0-9_-]{20,})\)/);
    if (idMatch) return idMatch[1];

    const children = await this._listChildren(parentId);
    const found = children.find((c) => c.name === expectedName);
    return found?.id || null;
  }

  async _createFolder(name, parentId) {
    const mode = await this.detectMode();
    if (mode === 'gdrive-cli') {
      const { stdout } = await this._execGdrive(['mutate', 'mkdir', name, '--parent', parentId], 20_000);
      return this._extractGdriveId(stdout, parentId, name);
    }

    const token = await this._getRestToken();
    const res = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentId],
      }),
    });
    if (!res.ok) throw new Error(`Drive mkdir failed: ${res.status}`);
    const data = await res.json();
    return data.id;
  }

  async resolveExistingFolder(relDir) {
    const clean = relDir.replace(/^\/+|\/+$/g, '');
    if (!clean) return this.rootFolderId;
    if (this.map.folders[clean]) return this.map.folders[clean];

    const parts = clean.split('/');
    let accum = '';
    let parentId = this.rootFolderId;
    for (const part of parts) {
      accum = accum ? `${accum}/${part}` : part;
      if (this.map.folders[accum]) {
        parentId = this.map.folders[accum];
        continue;
      }
      const existing = await this._listChildren(parentId);
      const match = existing.find(
        (f) => f.name === part && f.mimeType === 'application/vnd.google-apps.folder'
      );
      if (!match) return null;
      parentId = match.id;
      this.map.folders[accum] = parentId;
      this._saveMap();
    }
    return parentId;
  }

  async findRemoteFileId(relPath) {
    const mode = await this.detectMode();
    if (mode === 'local-only') return null;
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (this.map.files[normalized]) return this.map.files[normalized];

    const dirPart = path.posix.dirname(normalized) === '.' ? '' : path.posix.dirname(normalized);
    const baseName = path.posix.basename(normalized);
    const parentId = dirPart === '' ? this.rootFolderId : await this.resolveExistingFolder(dirPart);
    if (!parentId) return null;

    const siblings = await this._listChildren(parentId);
    const found = siblings.find(
      (f) => f.name === baseName && f.mimeType !== 'application/vnd.google-apps.folder'
    );
    if (found) {
      this.map.files[normalized] = found.id;
      this._saveMap();
      return found.id;
    }
    return null;
  }

  async ensureFolder(relDir) {
    const clean = relDir.replace(/^\/+|\/+$/g, '');
    if (!clean) return this.rootFolderId;
    if (this.map.folders[clean]) return this.map.folders[clean];

    const parts = clean.split('/');
    let accum = '';
    let parentId = this.rootFolderId;

    for (const part of parts) {
      accum = accum ? `${accum}/${part}` : part;
      if (this.map.folders[accum]) {
        parentId = this.map.folders[accum];
        continue;
      }
      const existing = await this._listChildren(parentId);
      const match = existing.find(
        (f) => f.name === part && f.mimeType === 'application/vnd.google-apps.folder'
      );
      if (match) {
        parentId = match.id;
      } else {
        parentId = await this._createFolder(part, parentId);
      }
      this.map.folders[accum] = parentId;
      this._saveMap();
    }
    return parentId;
  }

  async pushFile(relPath, localAbsPath = path.join(WIKI_MIRROR_DIR, relPath)) {
    const mode = await this.detectMode();
    if (mode === 'local-only' || !fs.existsSync(localAbsPath)) return null;

    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const dirPart = path.posix.dirname(normalized) === '.' ? '' : path.posix.dirname(normalized);
    const baseName = path.posix.basename(normalized);
    const mimeType = baseName.endsWith('.md')
      ? 'text/markdown'
      : baseName.endsWith('.json')
        ? 'application/json'
        : baseName.endsWith('.wav')
          ? 'audio/wav'
          : 'application/octet-stream';

    const parentId = await this.ensureFolder(dirPart);
    let fileId = this.map.files[normalized];

    if (!fileId) {
      const siblings = await this._listChildren(parentId);
      const found = siblings.find(
        (f) => f.name === baseName && f.mimeType !== 'application/vnd.google-apps.folder'
      );
      if (found) fileId = found.id;
    }

    if (mode === 'gdrive-cli') {
      if (fileId) {
        try {
          await this._execGdrive(
            ['mutate', 'update', fileId, localAbsPath, '--mime-type', mimeType],
            30_000
          );
        } catch (err) {
          if (/not\s*found|404/i.test(`${err.message || ''}\n${err.stderr || ''}`)) {
            fileId = null;
          } else {
            throw err;
          }
        }
      }
      if (!fileId) {
        const { stdout } = await this._execGdrive(
          ['mutate', 'upload', localAbsPath, '--parent', parentId, '--mime-type', mimeType],
          30_000
        );
        fileId = await this._extractGdriveId(stdout, parentId, baseName);
      }
    } else {
      const token = await this._getRestToken();
      const content = fs.readFileSync(localAbsPath);
      if (fileId) {
        const res = await fetch(
          `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&fields=id`,
          {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': mimeType },
            body: content,
          }
        );
        if (res.status === 404) {
          fileId = null;
        } else if (!res.ok) {
          throw new Error(`Drive update failed: ${res.status}`);
        }
      }
      if (!fileId) {
        const boundary = `cbv_${crypto.randomUUID()}`;
        const meta = JSON.stringify({ name: baseName, parents: [parentId] });
        const multipart = Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`),
          Buffer.from(`--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
          content,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        const res = await fetch(
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body: multipart,
          }
        );
        if (!res.ok) throw new Error(`Drive upload failed: ${res.status}`);
        const data = await res.json();
        fileId = data.id;
      }
    }

    if (fileId) {
      this.map.files[normalized] = fileId;
      this.pendingPushes.delete(normalized);
      this.lastSyncAt = new Date().toISOString();
      if (this.pendingPushes.size === 0) this.lastError = null;
      this._saveMap();
    }
    return fileId;
  }

  async trashFile(relPath) {
    const mode = await this.detectMode();
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    this.pendingPushes.delete(normalized);
    const fileId = this.map.files[normalized];
    if (!fileId || mode === 'local-only') {
      delete this.map.files[normalized];
      this._saveMap();
      return;
    }

    if (mode === 'gdrive-cli') {
      await this._execGdrive(['mutate', 'trash', fileId], 20_000);
    } else {
      const token = await this._getRestToken();
      const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ trashed: true }),
      });
      if (!res.ok && res.status !== 404) {
        throw new Error(`Drive trash failed: ${res.status}`);
      }
    }

    delete this.map.files[normalized];
    this._saveMap();
  }

  enqueueTrash(relPaths) {
    const list = Array.isArray(relPaths) ? relPaths : [relPaths];
    for (const p of list) {
      const norm = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
      this.pendingPushes.delete(norm);
    }
    this._saveMap();
    this.syncQueue = this.syncQueue
      .then(async () => {
        for (const p of list) {
          try {
            await this.trashFile(p);
          } catch (err) {
            this.lastError = err.message;
          }
        }
      })
      .catch((err) => {
        this.lastError = err.message;
      });
    return this.syncQueue;
  }

  async _flushPendingPushesNow() {
    const mode = await this.detectMode();
    if (mode === 'local-only' || this.pendingPushes.size === 0) return;

    let latestErr = null;
    for (const p of [...this.pendingPushes]) {
      const localAbs = path.join(WIKI_MIRROR_DIR, p);
      if (!fs.existsSync(localAbs)) {
        this.pendingPushes.delete(p);
        this._saveMap();
        continue;
      }
      try {
        await this.pushFile(p, localAbs);
      } catch (err) {
        latestErr = err.message;
      }
    }
    if (latestErr) this.lastError = latestErr;
  }

  enqueuePush(relPaths) {
    this.markPendingPush(relPaths);
    this.syncQueue = this.syncQueue
      .then(() => this._flushPendingPushesNow())
      .catch((err) => {
        this.lastError = err.message;
      });
    return this.syncQueue;
  }

  async _downloadFile(fileId, destAbsPath) {
    fs.mkdirSync(path.dirname(destAbsPath), { recursive: true });
    const mode = await this.detectMode();
    if (mode === 'gdrive-cli') {
      await this._execGdrive(['readonly', 'download', fileId, '--out', destAbsPath], 30_000);
      return;
    }
    const token = await this._getRestToken();
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`Drive download failed: ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(destAbsPath, buf);
  }

  async _downloadFileSafely(fileId, relFile, destAbsPath) {
    if (this.pendingPushes.has(relFile)) return false;
    const beforeMtime = fs.existsSync(destAbsPath) ? fs.statSync(destAbsPath).mtimeMs : null;
    fs.mkdirSync(path.dirname(destAbsPath), { recursive: true });
    const tmpDest = `${destAbsPath}.pull-${crypto.randomUUID()}.tmp`;
    try {
      await this._downloadFile(fileId, tmpDest);
      const afterMtime = fs.existsSync(destAbsPath) ? fs.statSync(destAbsPath).mtimeMs : null;
      if (this.pendingPushes.has(relFile) || afterMtime !== beforeMtime) {
        return false;
      }
      fs.renameSync(tmpDest, destAbsPath);
      return true;
    } finally {
      if (fs.existsSync(tmpDest)) {
        try {
          fs.unlinkSync(tmpDest);
        } catch {
          // Ignore temp cleanup error
        }
      }
    }
  }

  /**
   * Pulls updates created externally in Google Drive Trio/ (e.g. completed agy command reports!)
   * into the local mirror so the Web Studio reflects agy's work immediately.
   * Serialized on `syncQueue` so pushes and pulls never overlap.
   */
  pullFromDrive(targets = ['', '_inbox/commands', 'wiki/commands', 'wiki/projects', 'wiki/people']) {
    const job = this.syncQueue.then(() => this._pullFromDriveNow(targets));
    this.syncQueue = job.catch((err) => {
      this.lastError = err.message;
    });
    return job;
  }

  async _pullFromDriveNow(targets) {
    const mode = await this.detectMode();
    if (mode === 'local-only') return { pulled: 0 };

    // Retry any pending local uploads before pulling external changes
    await this._flushPendingPushesNow();

    // Group folder targets vs explicit file targets (such as 'index.md', 'log.md')
    const folderScopes = new Map(); // relDir -> null (all files) | Set<baseName>
    for (const rawTarget of targets) {
      const clean = String(rawTarget || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (clean && (clean.endsWith('.md') || clean.endsWith('.json'))) {
        const dirPart = path.posix.dirname(clean) === '.' ? '' : path.posix.dirname(clean);
        const baseName = path.posix.basename(clean);
        if (!folderScopes.has(dirPart)) {
          folderScopes.set(dirPart, new Set([baseName]));
        } else {
          const existingScope = folderScopes.get(dirPart);
          if (existingScope instanceof Set) existingScope.add(baseName);
        }
      } else {
        folderScopes.set(clean, null);
      }
    }

    const mirrorRoot = path.resolve(WIKI_MIRROR_DIR);
    let pulled = 0;

    for (const [relDir, fileFilter] of folderScopes.entries()) {
      try {
        const folderId = relDir === '' ? this.rootFolderId : await this.resolveExistingFolder(relDir);
        if (!folderId) continue;
        const items = await this._listChildren(folderId);
        for (const item of items) {
          if (!item?.name) continue;
          if (item.name.includes('/') || item.name.includes('\\') || item.name === '.' || item.name === '..') {
            continue;
          }
          if (item.mimeType === 'application/vnd.google-apps.folder') {
            const childPath = relDir ? `${relDir}/${item.name}` : item.name;
            this.map.folders[childPath] = item.id;
            continue;
          }
          if (!item.name.endsWith('.md') && !item.name.endsWith('.json')) continue;
          if (fileFilter instanceof Set && !fileFilter.has(item.name)) continue;

          const relFile = relDir ? `${relDir}/${item.name}` : item.name;
          const dest = path.resolve(mirrorRoot, relFile);
          if (!dest.startsWith(mirrorRoot + path.sep)) continue;

          try {
            const updated = await this._downloadFileSafely(item.id, relFile, dest);
            this.map.files[relFile] = item.id;
            if (updated) pulled++;
          } catch (err) {
            this.lastError = err.message;
          }
        }
      } catch (err) {
        this.lastError = err.message;
      }
    }

    this.lastSyncAt = new Date().toISOString();
    this._saveMap();
    if (pulled > 0) {
      for (const fn of this.pullListeners) {
        try {
          fn(pulled);
        } catch {
          // Ignore listener failure
        }
      }
    }
    return { pulled };
  }

  getDriveUrlForPath(relPath) {
    const clean = relPath.replace(/^\/+/, '');
    const fileId = this.map.files[clean];
    if (fileId) return `https://drive.google.com/file/d/${fileId}/view`;
    return `https://drive.google.com/drive/folders/${this.rootFolderId}`;
  }
}

export const driveSync = new DriveSync();
