import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';

function turnKey(sessionId, turnId) {
  return `${sessionId}::${turnId}`;
}

export function createTurnStore({ stateDir, maxTurns = 1000 } = {}) {
  const resolvedStateDir = stateDir ? resolve(stateDir) : null;
  const filePath = resolvedStateDir ? resolve(resolvedStateDir, 'control', 'turns.json') : null;
  const turns = new Map();
  let writeQueue = Promise.resolve();

  if (filePath && existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      const list = Array.isArray(parsed?.turns) ? parsed.turns : (Array.isArray(parsed) ? parsed : []);
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        if (typeof entry.sessionId !== 'string' || !entry.sessionId) continue;
        if (typeof entry.turnId !== 'string' || !entry.turnId) continue;
        turns.set(turnKey(entry.sessionId, entry.turnId), { ...entry });
      }
    } catch {
      // Ignore corrupt turn store on startup.
    }
  }

  function snapshotList() {
    return [...turns.values()].map((item) => ({ ...item }));
  }

  function schedulePersist() {
    if (!filePath) return Promise.resolve();
    const payload = JSON.stringify({ turns: snapshotList() }, null, 2) + '\n';
    writeQueue = writeQueue.catch(() => {}).then(async () => {
      await mkdir(dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${randomUUID()}.tmp`;
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpPath, filePath);
    });
    return writeQueue;
  }

  function record({
    sessionId,
    turnId,
    policyRevision,
    role,
    route,
    preset,
    primaryModel = null,
    fallbackChain = [],
    ambiguousMode = null,
    workspace = null,
  } = {}) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new Error('TurnPlan requires a non-empty sessionId');
    }
    if (typeof turnId !== 'string' || !turnId.trim()) {
      throw new Error('TurnPlan requires a non-empty turnId');
    }
    const sid = sessionId.trim();
    const tid = turnId.trim();
    const key = turnKey(sid, tid);
    const existing = turns.get(key) ?? null;
    const now = Date.now();
    const entry = {
      sessionId: sid,
      turnId: tid,
      policyRevision: Number.isInteger(policyRevision) ? policyRevision : 1,
      role: typeof role === 'string' && role ? role : 'default',
      route: typeof route === 'string' && route ? route : 'local_only',
      preset: typeof preset === 'string' && preset ? preset : 'autopilot',
      primaryModel: typeof primaryModel === 'string' && primaryModel ? primaryModel : null,
      fallbackChain: Array.isArray(fallbackChain) ? [...fallbackChain] : [],
      ambiguousMode: typeof ambiguousMode === 'string' && ambiguousMode ? ambiguousMode : null,
      workspace: typeof workspace === 'string' && workspace ? workspace : null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    turns.set(key, entry);
    while (turns.size > maxTurns) {
      const oldestKey = turns.keys().next().value;
      if (oldestKey === undefined) break;
      turns.delete(oldestKey);
    }
    void schedulePersist().catch(() => {});
    return { ...entry };
  }

  function get(sessionId, turnId) {
    if (!sessionId || !turnId) return null;
    const found = turns.get(turnKey(String(sessionId).trim(), String(turnId).trim()));
    return found ? { ...found } : null;
  }

  function listBySession(sessionId) {
    if (!sessionId) return [];
    const sid = String(sessionId).trim();
    return [...turns.values()]
      .filter((item) => item.sessionId === sid)
      .map((item) => ({ ...item }));
  }

  function list() {
    return snapshotList();
  }

  async function flush() {
    await writeQueue;
  }

  return {
    record,
    get,
    listBySession,
    list,
    flush,
    filePath,
  };
}
