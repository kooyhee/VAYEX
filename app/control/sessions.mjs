import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { DEFAULT_PRESET, DEFAULT_ROUTE, PRESET_IDS, ROUTE_VALUES } from './policy.mjs';

export function createSessionStore({ stateDir, getPolicy = null } = {}) {
  const resolvedStateDir = stateDir ? resolve(stateDir) : null;
  const filePath = resolvedStateDir ? resolve(resolvedStateDir, 'control', 'sessions.json') : null;
  const records = new Map();
  let writeQueue = Promise.resolve();

  if (filePath && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      const list = Array.isArray(parsed?.sessions) ? parsed.sessions : (Array.isArray(parsed) ? parsed : []);
      for (const entry of list) {
        if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id.trim()) continue;
        records.set(entry.id, {
          id: entry.id,
          title: typeof entry.title === 'string' ? entry.title : '새 대화',
          workspace: typeof entry.workspace === 'string' && entry.workspace.trim() ? entry.workspace : null,
          preset: PRESET_IDS.includes(entry.preset) ? entry.preset : DEFAULT_PRESET,
          route: ROUTE_VALUES.includes(entry.route) ? entry.route : DEFAULT_ROUTE,
          draft: typeof entry.draft === 'string' ? entry.draft : '',
          policyRevision: Number.isInteger(entry.policyRevision) ? entry.policyRevision : 1,
          createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : Date.now(),
          updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
        });
      }
    } catch {
      // Ignore corrupt session store on startup and start clean.
    }
  }

  function snapshotList() {
    return [...records.values()]
      .map((item) => ({ ...item }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async function persistAtomic() {
    if (!filePath) return;
    const payload = JSON.stringify({ sessions: snapshotList() }, null, 2) + '\n';
    writeQueue = writeQueue.catch(() => {}).then(async () => {
      await mkdir(dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${randomUUID()}.tmp`;
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpPath, filePath);
    });
    await writeQueue;
  }

  function get(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const found = records.get(id.trim());
    return found ? { ...found } : null;
  }

  function list() {
    return snapshotList();
  }

  async function upsert(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      const err = new Error('Session payload must be a JSON object');
      err.code = 'INVALID_SESSION';
      err.status = 400;
      throw err;
    }

    let id;
    if (Object.hasOwn(input, 'id') && input.id !== undefined && input.id !== null) {
      if (typeof input.id !== 'string' || !input.id.trim() || input.id.trim().length > 128) {
        const err = new Error('Session id must be a non-empty string up to 128 characters');
        err.code = 'INVALID_SESSION_ID';
        err.status = 400;
        throw err;
      }
      id = input.id.trim();
    } else {
      id = randomUUID();
    }

    const existing = records.get(id) ?? null;
    const policy = typeof getPolicy === 'function' ? getPolicy() : null;

    let preset = existing?.preset ?? policy?.preset ?? DEFAULT_PRESET;
    if (Object.hasOwn(input, 'preset') && input.preset !== undefined) {
      if (!PRESET_IDS.includes(input.preset)) {
        const err = new Error(`Invalid session preset: ${String(input.preset)}`);
        err.code = 'INVALID_PRESET';
        err.status = 400;
        throw err;
      }
      preset = input.preset;
    }

    let route = existing?.route ?? policy?.route ?? DEFAULT_ROUTE;
    if (Object.hasOwn(input, 'route') && input.route !== undefined) {
      if (!ROUTE_VALUES.includes(input.route)) {
        const err = new Error(`Invalid session route: ${String(input.route)}`);
        err.code = 'INVALID_ROUTE';
        err.status = 400;
        throw err;
      }
      route = input.route;
    }

    let workspace = existing?.workspace ?? policy?.workspace ?? null;
    if (Object.hasOwn(input, 'workspace')) {
      workspace = typeof input.workspace === 'string' && input.workspace.trim()
        ? resolve(input.workspace.trim())
        : null;
    }

    let title = existing?.title ?? '새 대화';
    if (Object.hasOwn(input, 'title') && input.title !== undefined) {
      if (typeof input.title !== 'string') {
        const err = new Error('Session title must be a string');
        err.code = 'INVALID_TITLE';
        err.status = 400;
        throw err;
      }
      title = input.title.trim() || '새 대화';
    }

    let draft = existing?.draft ?? '';
    if (Object.hasOwn(input, 'draft') && input.draft !== undefined) {
      if (typeof input.draft !== 'string') {
        const err = new Error('Session draft must be a string');
        err.code = 'INVALID_DRAFT';
        err.status = 400;
        throw err;
      }
      draft = input.draft;
    }

    let policyRevision = policy?.revision ?? existing?.policyRevision ?? 1;
    if (Object.hasOwn(input, 'policyRevision') && Number.isInteger(input.policyRevision) && input.policyRevision >= 1) {
      policyRevision = input.policyRevision;
    }

    const now = Date.now();
    const record = {
      id,
      title,
      workspace,
      preset,
      route,
      draft,
      policyRevision,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    records.set(id, record);
    await persistAtomic();
    return { ...record };
  }

  async function remove(id) {
    if (typeof id !== 'string' || !id.trim()) {
      const err = new Error('Session id is required');
      err.code = 'INVALID_SESSION_ID';
      err.status = 400;
      throw err;
    }
    const key = id.trim();
    if (!records.has(key)) return false;
    records.delete(key);
    await persistAtomic();
    return true;
  }

  async function flush() {
    await writeQueue;
  }

  return {
    list,
    get,
    upsert,
    remove,
    flush,
    filePath,
  };
}
