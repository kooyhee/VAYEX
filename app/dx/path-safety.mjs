import { realpath, lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Resolve every symlink/junction on the way to `absPath`, appending any part that
 * does not exist yet. A lexical check alone lets an in-tree link point outside.
 * @param {string} absPath
 * @returns {Promise<string|null>}
 */
export async function realPathOf(absPath) {
  const missing = [];
  let probe = resolve(absPath);
  for (;;) {
    try {
      const real = await realpath(probe);
      return missing.length ? join(real, ...missing.reverse()) : real;
    } catch (err) {
      if (err.code !== 'ENOENT') return null;
      try { await lstat(probe); return null; }
      catch (missingError) { if (missingError.code !== 'ENOENT') return null; }
      const parent = dirname(probe);
      if (parent === probe) return null;
      missing.push(basename(probe));
      probe = parent;
    }
  }
}

/**
 * Separator-aware containment: `/srv/app2` is not inside `/srv/app`.
 * @param {string} root
 * @param {string} target
 * @param {{ allowEqual?: boolean }} [options]
 * @returns {boolean}
 */
export function isWithinRoot(root, target, { allowEqual = false } = {}) {
  const rel = relative(root, target);
  if (rel === '') return allowEqual;
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return true;
}

/**
 * Resolve `target` through the filesystem and return it only when it stays inside
 * `root`, otherwise null.
 * @param {string} root
 * @param {string} target
 * @param {{ allowEqual?: boolean }} [options]
 * @returns {Promise<string|null>}
 */
export async function resolveContainedPath(root, target, options = {}) {
  const resolvedRoot = resolve(root);
  if (!isWithinRoot(resolvedRoot, target, options)) return null;
  const realRoot = await realpath(resolvedRoot).catch(() => null);
  const realTarget = await realpath(target).catch(() => null);
  if (!realRoot || !realTarget) return null;
  return isWithinRoot(realRoot, realTarget, options) ? realTarget : null;
}
