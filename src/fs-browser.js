// one-shot: code-reader 应用源码（本项目固定模块，非 agent 探索脚本）; no-generalize: 目录浏览 API 与本地文件系统强绑定
// grill: 成品检索=skill 库无 code-reader 目录浏览成品; 输入固定=绝对路径或空; 步骤机械=realpath/stat/readdir; 判读固定=Dirent 类型与 .git 存在性; 失效场景=构造不出（仅本应用）
import { statSync, watch as fsWatch } from 'node:fs';
import { realpath, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { AppError } from './errors.js';

const dirCache = new Map();
const dirWatchers = new Map();
const dirVersions = new Map();
const DIR_CACHE_LIMIT = 64;

function statSig(target) {
  try {
    const info = statSync(target, { bigint: true });
    return info.isDirectory() ? `${info.mtimeNs}:${info.ino}` : 'notdir';
  } catch {
    return '-';
  }
}

function ensureWatcher(target) {
  if (dirWatchers.has(target)) return;
  try {
    const watcher = fsWatch(target, { recursive: false }, () => {
      dirVersions.set(target, (dirVersions.get(target) || 0) + 1);
      dirCache.delete(target);
    });
    if (typeof watcher.unref === 'function') watcher.unref();
    watcher.on('error', () => {
      try { watcher.close(); } catch { /* ignore */ }
      dirWatchers.delete(target);
    });
    dirWatchers.set(target, watcher);
  } catch {
    dirWatchers.set(target, null);
  }
}

export async function listDirectories(inputPath) {
  const requested = typeof inputPath === 'string' && inputPath.trim() ? inputPath.trim() : homedir();
  if (requested.includes('\0')) throw new AppError('目录路径无效', 400, 'INVALID_DIRECTORY');

  const fastSig = statSig(requested);
  const cachedByInput = dirCache.get(requested);
  if (cachedByInput && fastSig !== '-' && cachedByInput.sig === fastSig && cachedByInput.ver === (dirVersions.get(cachedByInput.result.path) || 0)) {
    return { ...cachedByInput.result, entries: cachedByInput.result.entries.slice() };
  }

  let target;
  try {
    target = await realpath(requested);
  } catch {
    throw new AppError('目录不存在或不可访问', 400, 'INVALID_DIRECTORY');
  }
  const targetSig = statSig(target);
  if (targetSig === '-') throw new AppError('目录不可访问', 400, 'INVALID_DIRECTORY');
  if (targetSig === 'notdir') throw new AppError('目标不是目录', 400, 'INVALID_DIRECTORY');

  ensureWatcher(target);
  const ver = dirVersions.get(target) || 0;
  const cached = dirCache.get(target);
  if (cached && cached.sig === targetSig && cached.ver === ver) {
    return { ...cached.result, entries: cached.result.entries.slice() };
  }

  let dirents;
  try {
    dirents = await readdir(target, { withFileTypes: true });
  } catch {
    throw new AppError('没有权限读取该目录', 403, 'DIRECTORY_FORBIDDEN');
  }
  const candidates = await Promise.all(dirents.map(async (dirent) => {
    if (dirent.name === '.git') return null;
    let directory = dirent.isDirectory();
    const entryPath = path.join(target, dirent.name);
    if (!directory && dirent.isSymbolicLink()) {
      try {
        directory = (await stat(entryPath)).isDirectory();
      } catch {
        directory = false;
      }
    }
    if (!directory) return null;
    let git = false;
    try {
      git = (await stat(path.join(entryPath, '.git'))).isDirectory();
    } catch {
      git = false;
    }
    return { name: dirent.name, path: entryPath, directory: true, git };
  }));
  const entries = candidates.filter(Boolean);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const result = {
    path: target,
    parent: path.dirname(target) === target ? null : path.dirname(target),
    home: homedir(),
    entries: entries.slice(0, 2000),
  };
  const entry = { sig: targetSig, ver: dirVersions.get(target) || 0, result };
  dirCache.set(target, entry);
  if (requested !== target) dirCache.set(requested, { sig: fastSig, ver: entry.ver, result });
  while (dirCache.size > DIR_CACHE_LIMIT) dirCache.delete(dirCache.keys().next().value);
  return { ...result, entries: result.entries.slice() };
}