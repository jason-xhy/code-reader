// one-shot: code-reader 应用源码（本项目固定模块，非 agent 探索脚本）; no-generalize: Git 操作层与 code-reader API 强绑定
// grill: 成品检索=skill 库无 code-reader Git 操作成品; 输入固定=仓库路径+固定 git 参数; 步骤机械=按 API 组装 git 命令; 判读固定=解析 porcelain/for-each-ref 输出; 失效场景=构造不出（仅本应用）
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync, statSync, watch as fsWatch } from 'node:fs';
import { realpath, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { AppError } from './errors.js';
import { detectFunctionSegment, detectSegment } from './faq.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GIT_OUTPUT = 32 * 1024 * 1024;
const NETWORK_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
  GIT_ASKPASS: 'true',
  SSH_ASKPASS: 'true',
};
const BRANCH_FORMAT = '%(refname)%00%(refname:short)%00%(HEAD)%00%(upstream:short)';
const CODE_READER_STASH_PREFIX = 'code-reader:';
const FUNCTION_HISTORY_CACHE_LIMIT = 500;
const READ_SOURCE_CACHE_LIMIT = 256;
const REPO_CACHE_LIMIT = 32;
const HISTORY_CACHE_LIMIT = 500;
const COMMIT_CACHE_LIMIT = 200;

const functionHistoryCache = new Map();
const readSourceCache = new Map();
const listFilesCache = new Map();
const statusCache = new Map();
const metaCache = new Map();
const lineHistoryCache = new Map();
const commitDetailsCache = new Map();
const shortHeadCache = new Map();
const gitDirCache = new Map();
const inFlight = new Map();
const repoWatchers = new Map();
const repoVersions = new Map();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function lruGet(map, key) {
  const entry = map.get(key);
  if (!entry) return undefined;
  map.delete(key);
  map.set(key, entry);
  return entry;
}

function lruSet(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
}

function dedupe(key, factory) {
  const existing = inFlight.get(key);
  if (existing) return existing;
  const promise = Promise.resolve().then(factory).finally(() => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

function statSig(target) {
  try {
    const info = statSync(target, { bigint: true });
    return `${info.mtimeNs}:${info.size}:${info.ino}`;
  } catch {
    return '-';
  }
}

function ensureRepoWatcher(root) {
  if (repoWatchers.has(root)) return;
  try {
    // On macOS, recursive fs.watch uses kernel FSEvents (O(1) overhead).
    // Calling .unref() ensures watchers never keep the Node process alive.
    const watcher = fsWatch(root, { recursive: process.platform === 'darwin' }, (_event, filename) => {
      const next = (repoVersions.get(root) || 0) + 1;
      repoVersions.set(root, next);
      if (filename) {
        const rel = String(filename).replace(/\\/g, '/');
        if (!rel.startsWith('.git/')) {
          readSourceCache.delete(`${root}\0${rel}`);
        }
      }
      statusCache.delete(root);
      listFilesCache.delete(root);
      metaCache.delete(root);
      shortHeadCache.delete(root);
    });
    if (typeof watcher.unref === 'function') watcher.unref();
    watcher.on('error', () => {
      try { watcher.close(); } catch { /* ignore */ }
      repoWatchers.delete(root);
    });
    repoWatchers.set(root, watcher);
  } catch {
    repoWatchers.set(root, null);
  }
}

function resolveGitDir(root) {
  const cached = gitDirCache.get(root);
  const dotGit = path.join(root, '.git');
  const dotGitSig = statSig(dotGit);
  if (cached && cached.dotGitSig === dotGitSig) return cached.gitDir;
  let gitDir = dotGit;
  try {
    const info = statSync(dotGit);
    if (info.isFile()) {
      const content = readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match) gitDir = path.resolve(root, match[1].trim());
    }
  } catch {
    return null;
  }
  lruSet(gitDirCache, root, { dotGitSig, gitDir }, REPO_CACHE_LIMIT);
  return gitDir;
}

const gitSigCache = new Map();

function resolveRefPath(gitDir) {
  const headPath = path.join(gitDir, 'HEAD');
  try {
    const headRaw = readFileSync(headPath, 'utf8').trim();
    if (headRaw.startsWith('ref: ')) {
      return path.join(gitDir, headRaw.slice(5).trim());
    }
  } catch {
    return null;
  }
  return null;
}

export function getGitSignature(root) {
  ensureRepoWatcher(root);
  const gitDir = resolveGitDir(root);
  const ver = repoVersions.get(root) || 0;
  if (!gitDir) return `nogit:${ver}`;
  const headPath = path.join(gitDir, 'HEAD');
  const headSig = statSig(headPath);
  const indexSig = statSig(path.join(gitDir, 'index'));
  const cached = gitSigCache.get(root);
  if (cached && cached.gitDir === gitDir && cached.headSig === headSig && cached.indexSig === indexSig && cached.ver === ver) {
    const refSig = cached.refPath ? statSig(cached.refPath) : '-';
    if (refSig === cached.refSig) return cached.sig;
  }
  const refPath = resolveRefPath(gitDir);
  const refSig = refPath ? statSig(refPath) : '-';
  const packedSig = refSig === '-' ? statSig(path.join(gitDir, 'packed-refs')) : '-';
  const sig = `${headSig}|${refSig}|${indexSig}|${packedSig}|${ver}`;
  lruSet(gitSigCache, root, { gitDir, headSig, indexSig, refPath, refSig, ver, sig }, REPO_CACHE_LIMIT);
  return sig;
}

export function getShortHeadWithSig(root) {
  const sig = getGitSignature(root);
  const cached = lruGet(shortHeadCache, root);
  if (cached && cached.sig === sig) return { head: cached.value, sig };
  return null;
}

export function getRepoVersion(root) {
  return getGitSignature(root);
}

export function invalidateGitCaches(root) {
  if (!root) {
    listFilesCache.clear();
    statusCache.clear();
    metaCache.clear();
    shortHeadCache.clear();
    readSourceCache.clear();
    lineHistoryCache.clear();
    functionHistoryCache.clear();
    commitDetailsCache.clear();
    return;
  }
  repoVersions.set(root, (repoVersions.get(root) || 0) + 1);
  gitSigCache.delete(root);
  listFilesCache.delete(root);
  statusCache.delete(root);
  metaCache.delete(root);
  shortHeadCache.delete(root);
  for (const key of readSourceCache.keys()) {
    if (key.startsWith(`${root}\0`)) readSourceCache.delete(key);
  }
  for (const key of lineHistoryCache.keys()) {
    if (key.startsWith(`${root}\0`)) lineHistoryCache.delete(key);
  }
  for (const key of functionHistoryCache.keys()) {
    if (key.startsWith(`${root}\0`)) functionHistoryCache.delete(key);
  }
}

function readShortHeadFast(root) {
  const gitDir = resolveGitDir(root);
  if (!gitDir) return null;
  const headPath = path.join(gitDir, 'HEAD');
  try {
    const content = readFileSync(headPath, 'utf8').trim();
    if (/^[0-9a-f]{40}$/i.test(content)) return content.slice(0, 7);
    if (content.startsWith('ref: ')) {
      const refName = content.slice(5).trim();
      const refPath = path.join(gitDir, refName);
      try {
        const refHash = readFileSync(refPath, 'utf8').trim();
        if (/^[0-9a-f]{40}$/i.test(refHash)) return refHash.slice(0, 7);
      } catch {
        const packedPath = path.join(gitDir, 'packed-refs');
        try {
          const packed = readFileSync(packedPath, 'utf8');
          for (const line of packed.split('\n')) {
            if (!line || line.startsWith('#') || line.startsWith('^')) continue;
            const space = line.indexOf(' ');
            if (space > 0 && line.slice(space + 1).trim() === refName) {
              return line.slice(0, 7);
            }
          }
        } catch {
          return null;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function getShortHead(root) {
  const sig = getGitSignature(root);
  const cached = lruGet(shortHeadCache, root);
  if (cached && cached.sig === sig) return cached.value;
  return dedupe(`head:${root}`, async () => {
    const fast = readShortHeadFast(root);
    let value = fast;
    if (!value) {
      value = (await runGit(['rev-parse', '--short', 'HEAD'], { cwd: root, timeout: 10_000 })).trim();
    } else {
      // Ensure length matches git rev-parse --short for consistency (7 chars on small repos)
      try {
        const actual = (await runGit(['rev-parse', '--short', 'HEAD'], { cwd: root, timeout: 10_000 })).trim();
        if (actual) value = actual;
      } catch {
        // fallback to fast value
      }
    }
    lruSet(shortHeadCache, root, { sig: getGitSignature(root), value }, REPO_CACHE_LIMIT);
    return value;
  });
}

function isCodeReaderStash(subject) {
  return String(subject || '').includes(CODE_READER_STASH_PREFIX);
}

function stashMessage(subject) {
  const text = String(subject || '');
  const index = text.indexOf(CODE_READER_STASH_PREFIX);
  return index === -1 ? text : text.slice(index + CODE_READER_STASH_PREFIX.length).trim();
}

function cleanMessage(value) {
  return String(value || '')
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, 'https://<credentials>@')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .trim();
}

export function runGit(args, options = {}) {
  const {
    cwd,
    timeout = 30_000,
    env = {},
    maxOutput = MAX_GIT_OUTPUT,
    // >0 时改为「够了就停」：缓冲到该字节数即杀掉 git 并返回部分输出。
    // 用于 diff 这类调用方本来就会截断的场景（巨型 merge commit 的 patch
    // 可达 GB 级，先整体缓冲再截断会撞上 maxOutput 直接 413）。
    truncateAt = 0,
  } = options;

  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    let stdoutSize = 0;
    let stderrSize = 0;
    let settled = false;

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(reject, new AppError('Git 操作超时', 504, 'GIT_TIMEOUT'));
    }, timeout);

    let truncated = false;
    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      const before = stdoutSize;
      stdoutSize += chunk.length;
      if (truncateAt > 0) {
        if (stdoutSize >= truncateAt) {
          const take = truncateAt - before;
          if (take > 0) stdout.push(chunk.subarray(0, take));
          truncated = true;
          child.kill('SIGTERM');
          return;
        }
        stdout.push(chunk);
        return;
      }
      if (stdoutSize > maxOutput) {
        child.kill('SIGTERM');
        finish(reject, new AppError('Git 输出过大', 413, 'GIT_OUTPUT_TOO_LARGE'));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrSize += chunk.length;
      if (stderrSize <= 1024 * 1024) stderr.push(chunk);
    });
    child.on('error', (error) => {
      finish(reject, new AppError(`无法执行 Git：${error.message}`, 500, 'GIT_UNAVAILABLE'));
    });
    child.on('close', (code) => {
      const out = Buffer.concat(stdout).toString('utf8');
      const err = cleanMessage(Buffer.concat(stderr).toString('utf8'));
      if (code === 0 || truncated) {
        finish(resolve, out);
      } else {
        finish(reject, new AppError(err || `Git 退出码 ${code}`, 400, 'GIT_ERROR'));
      }
    });
  });
}

function validateRelativePath(filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || filePath.includes('\n')) {
    throw new AppError('文件路径无效', 400, 'INVALID_PATH');
  }
  if (path.isAbsolute(filePath) || path.normalize(filePath) !== filePath || filePath === '..' || filePath.startsWith(`..${path.sep}`)) {
    throw new AppError('文件路径必须位于仓库内', 400, 'INVALID_PATH');
  }
  return filePath;
}

function assertInside(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new AppError('目标不在仓库内', 403, 'PATH_OUTSIDE_REPOSITORY');
  }
}

export async function repositoryRoot(inputPath) {
  if (typeof inputPath !== 'string' || !path.isAbsolute(inputPath)) {
    throw new AppError('请输入本地仓库的绝对路径', 400, 'INVALID_REPOSITORY_PATH');
  }
  let resolved;
  try {
    resolved = await realpath(inputPath);
    const info = await stat(resolved);
    if (!info.isDirectory()) throw new Error('not a directory');
  } catch {
    throw new AppError('仓库路径不存在或不是目录', 400, 'INVALID_REPOSITORY_PATH');
  }
  const root = (await runGit(['rev-parse', '--show-toplevel'], { cwd: resolved })).trim();
  if (!root) throw new AppError('无法定位 Git 仓库根目录', 400, 'INVALID_REPOSITORY');
  return realpath(root);
}

export async function repositoryMeta(root) {
  const sig = getGitSignature(root);
  const cached = lruGet(metaCache, root);
  if (cached && cached.sig === sig) {
    return { ...cached.value, tags: cached.value.tags.slice() };
  }
  return dedupe(`meta:${root}`, async () => {
    const [head, branch, tags] = await Promise.all([
      runGit(['rev-parse', '--short', 'HEAD'], { cwd: root }),
      runGit(['branch', '--show-current'], { cwd: root }),
      runGit(['tag', '--points-at', 'HEAD', '--sort=-creatordate'], { cwd: root }),
    ]);
    const shortHead = head.trim();
    const currentBranch = branch.trim();
    const value = {
      name: path.basename(root),
      root,
      head: shortHead,
      branch: currentBranch || `detached@${shortHead}`,
      tags: tags.split('\n').map((tag) => tag.trim()).filter(Boolean),
    };
    const finalSig = getGitSignature(root);
    lruSet(metaCache, root, { sig: finalSig, value }, REPO_CACHE_LIMIT);
    lruSet(shortHeadCache, root, { sig: finalSig, value: shortHead }, REPO_CACHE_LIMIT);
    return { ...value, tags: value.tags.slice() };
  });
}

export async function listSourceFiles(root) {
  const sig = getGitSignature(root);
  const cached = lruGet(listFilesCache, root);
  if (cached && cached.sig === sig) return cached.value.slice();
  return dedupe(`ls:${root}`, async () => {
    const output = await runGit(['ls-files', '-coz', '--exclude-standard'], { cwd: root });
    const value = output.split('\0').filter(Boolean);
    lruSet(listFilesCache, root, { sig: getGitSignature(root), value }, REPO_CACHE_LIMIT);
    return value.slice();
  });
}

// 读磁盘的实际校验与读取。resolve 与 realpath 两次 assertInside：前者拦住 ../
// 与符号链接路径，后者确保符号链接目标仍在仓库内。
async function readSourceFromDisk(root, filePath) {
  const candidate = path.resolve(root, filePath);
  assertInside(root, candidate);
  let resolved;
  try {
    resolved = await realpath(candidate);
  } catch {
    throw new AppError('文件不存在', 404, 'FILE_NOT_FOUND');
  }
  assertInside(root, resolved);
  const info = await stat(resolved);
  if (!info.isFile()) throw new AppError('目标不是普通文件', 400, 'NOT_A_FILE');
  if (info.size > MAX_FILE_BYTES) {
    throw new AppError('文件超过 2 MiB，暂不支持在线阅读', 413, 'FILE_TOO_LARGE');
  }
  const buffer = await readFile(resolved);
  if (buffer.includes(0)) throw new AppError('二进制文件不支持源码阅读', 415, 'BINARY_FILE');
  let content;
  try {
    content = utf8Decoder.decode(buffer);
  } catch {
    throw new AppError('文件不是有效 UTF-8 文本', 415, 'UNSUPPORTED_ENCODING');
  }
  const lineCount = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
  return {
    path: filePath,
    content,
    lines: content ? Math.max(lineCount, 1) : 0,
    truncated: false,
  };
}

export async function readSource(root, filePath) {
  validateRelativePath(filePath);
  const cacheKey = `${root}\0${filePath}`;
  const cached = readSourceCache.get(cacheKey);
  if (cached) {
    // Always stat the target file (single ~5us syscall on APFS) so same-millisecond
    // uncommitted edits invalidate immediately without waiting for async FSEvents.
    const fileSig = statSig(cached.candidate);
    if (fileSig !== '-' && fileSig === cached.fileSig) {
      return { ...cached.value };
    }
    readSourceCache.delete(cacheKey);
  }
  ensureRepoWatcher(root);
  return dedupe(`read:${cacheKey}`, async () => {
    let realRoot;
    try {
      realRoot = cached?.realRoot || realpathSync(root);
    } catch {
      realRoot = await realpath(root);
    }
    const value = await readSourceFromDisk(realRoot, filePath);
    const candidate = path.resolve(realRoot, filePath);
    const finalSig = statSig(candidate);
    if (finalSig !== '-') {
      lruSet(readSourceCache, cacheKey, {
        candidate,
        fileSig: finalSig,
        realRoot,
        value,
      }, READ_SOURCE_CACHE_LIMIT);
    }
    return { ...value };
  });
}

// 引用预览：目标行前后 N 行 + 所在函数（Caller）范围，供 gr 弹窗的另一窗口显示。
export async function sourceContext(root, filePath, line, radius = 10) {
  validateRelativePath(filePath);
  if (!Number.isInteger(line) || line < 1) {
    throw new AppError('行号必须是正整数', 400, 'INVALID_LINE');
  }
  const windowRadius = Math.min(Math.max(Number.isInteger(radius) ? radius : 10, 1), 200);
  const source = await readSource(root, filePath);
  if (line > source.lines) throw new AppError('行号超出文件范围', 400, 'INVALID_LINE');
  const lineStart = Math.max(1, line - windowRadius);
  const lineEnd = Math.min(source.lines, line + windowRadius);
  const segment = detectFunctionSegment(source.content, line);
  const rows = source.content.split('\n').slice(lineStart - 1, lineEnd);
  return {
    path: filePath,
    line,
    lineStart,
    lineEnd,
    caller: segment?.symbol || null,
    callerStart: segment?.lineStart || null,
    callerEnd: segment?.lineEnd || null,
    lines: rows.map((text, index) => ({ number: lineStart + index, text })),
  };
}

export async function lineHistory(root, filePath, line) {
  validateRelativePath(filePath);
  if (!Number.isInteger(line) || line < 1) {
    throw new AppError('行号必须是正整数', 400, 'INVALID_LINE');
  }
  const gitSig = getGitSignature(root);
  const fileSig = statSig(path.resolve(root, filePath));
  const cacheKey = `${root}\0${filePath}\0${line}`;
  const cached = lruGet(lineHistoryCache, cacheKey);
  if (cached && cached.gitSig === gitSig && cached.fileSig === fileSig && fileSig !== '-') {
    return cached.value.map((entry) => ({ ...entry }));
  }
  return dedupe(`lineHistory:${cacheKey}`, async () => {
    const source = await readSource(root, filePath);
    if (line > source.lines) throw new AppError('行号超出文件范围', 400, 'INVALID_LINE');
    try {
      await runGit(['ls-files', '--error-unmatch', '--', filePath], { cwd: root });
    } catch {
      throw new AppError('未跟踪文件没有提交历史', 400, 'UNTRACKED_FILE');
    }
    // git log -L 在 kernel 等大仓上需要分钟级时间（实测 linux-next 单行 >120s），
    // 改用 blame：只回答“这一行最后一次由哪个提交引入”，内核仓约 2-3 秒返回。
    const output = await runGit([
      'blame',
      '--line-porcelain',
      '-L', `${line},${line}`,
      '--', filePath,
    ], { cwd: root, timeout: 45_000 });
    const lines = output.split('\n');
    const header = /^([0-9a-f]{40}) \d+ \d+/.exec(lines[0] || '');
    let value;
    if (!header) value = [];
    else if (/^0+$/.test(header[1])) value = [{ hash: '0000000', subject: '未提交的工作区修改' }];
    else {
      const summary = lines.find((entry) => entry.startsWith('summary '));
      value = [{
        hash: header[1].slice(0, 10),
        subject: summary ? summary.slice('summary '.length) : '',
      }];
    }
    lruSet(lineHistoryCache, cacheKey, {
      gitSig: getGitSignature(root),
      fileSig: statSig(path.resolve(root, filePath)),
      value,
    }, HISTORY_CACHE_LIMIT);
    return value.map((entry) => ({ ...entry }));
  });
}

// 函数级历史：blame 当前函数行区间，按提交时间取最近 5 条；按 (仓库,文件,行,fileSig,gitSig) 快速缓存。
export async function functionHistory(root, filePath, line) {
  validateRelativePath(filePath);
  if (!Number.isInteger(line) || line < 1) {
    throw new AppError('行号必须是正整数', 400, 'INVALID_LINE');
  }
  const gitSig = getGitSignature(root);
  const fileSig = statSig(path.resolve(root, filePath));
  const fastKey = `${root}\0${filePath}\0${line}`;
  const fastCached = lruGet(functionHistoryCache, fastKey);
  if (fastCached && fastCached.gitSig === gitSig && fastCached.fileSig === fileSig && fileSig !== '-') {
    return { ...fastCached.value, cached: true };
  }
  const source = await readSource(root, filePath);
  if (line > source.lines) throw new AppError('行号超出文件范围', 400, 'INVALID_LINE');
  const segment = detectFunctionSegment(source.content, line) || detectSegment(source.content, line);
  const lineStart = segment?.lineStart || line;
  const lineEnd = segment?.lineEnd || line;
  let head = '';
  try {
    head = (await runGit(['rev-parse', 'HEAD'], { cwd: root })).trim();
  } catch {
    head = 'unborn';
  }
  const key = [root, filePath, lineStart, lineEnd, head, fileSig].join('\0');
  const cached = lruGet(functionHistoryCache, key);
  if (cached) {
    const out = { ...cached.value, line, cached: true };
    lruSet(functionHistoryCache, fastKey, { gitSig, fileSig, value: out }, FUNCTION_HISTORY_CACHE_LIMIT);
    return out;
  }
  try {
    await runGit(['ls-files', '--error-unmatch', '--', filePath], { cwd: root });
  } catch {
    throw new AppError('未跟踪文件没有提交历史', 400, 'UNTRACKED_FILE');
  }
  const output = await runGit([
    'blame',
    '--line-porcelain',
    '-L', `${lineStart},${lineEnd}`,
    '--', filePath,
  ], { cwd: root, timeout: 60_000 });
  const hashes = [];
  const seen = new Set();
  for (const entry of output.split('\n')) {
    const header = /^([0-9a-f]{40}) \d+ \d+/.exec(entry);
    if (!header) continue;
    const hash = header[1];
    if (!seen.has(hash)) {
      seen.add(hash);
      hashes.push(hash);
    }
    if (hashes.length >= 500) break;
  }
  const real = hashes.filter((hash) => !/^0+$/.test(hash));
  const commits = [];
  if (real.length) {
    try {
      const meta = await runGit([
        'log',
        '--no-walk=unsorted',
        '--format=%H%x00%an%x00%aI%x00%s',
        ...real,
      ], { cwd: root, timeout: 30_000 });
      for (const row of meta.split('\n')) {
        if (!row) continue;
        const [hash, author, date, subject] = row.split('\0');
        if (!hash) continue;
        commits.push({ hash: hash.slice(0, 10), author: author || '', date: date || '', subject: subject || '' });
      }
      commits.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    } catch {
      // 元数据失败时保留 blame 顺序，至少返回提交号
      for (const hash of real) commits.push({ hash: hash.slice(0, 10), author: '', date: '', subject: '' });
    }
  }
  if (hashes.some((hash) => /^0+$/.test(hash))) {
    commits.unshift({ hash: '0000000', author: '', date: '', subject: '未提交的工作区修改' });
  }
  const result = {
    path: filePath,
    line,
    lineStart,
    lineEnd,
    symbol: segment?.symbol || null,
    head,
    commits: commits.slice(0, 5),
  };
  const finalGitSig = getGitSignature(root);
  const finalFileSig = statSig(path.resolve(root, filePath));
  lruSet(functionHistoryCache, key, { gitSig: finalGitSig, fileSig: finalFileSig, value: result }, FUNCTION_HISTORY_CACHE_LIMIT);
  lruSet(functionHistoryCache, fastKey, { gitSig: finalGitSig, fileSig: finalFileSig, value: result }, FUNCTION_HISTORY_CACHE_LIMIT);
  return result;
}

// 按需深入历史：比 blame 慢，因此只在用户明确点击“深入演进”时运行。
export async function functionEvolution(root, filePath, line) {
  validateRelativePath(filePath);
  if (!Number.isInteger(line) || line < 1) throw new AppError('行号必须是正整数', 400, 'INVALID_LINE');
  const source = await readSource(root, filePath);
  if (line > source.lines) throw new AppError('行号超出文件范围', 400, 'INVALID_LINE');
  const segment = detectFunctionSegment(source.content, line) || detectSegment(source.content, line);
  const lineStart = segment?.lineStart || line;
  const lineEnd = segment?.lineEnd || line;
  const marker = '__CODE_READER_HISTORY__';
  const output = await runGit([
    'log', '-n', '5', `--format=${marker}%H%x00%an%x00%aI%x00%s`,
    '-L', `${lineStart},${lineEnd}:${filePath}`,
  ], { cwd: root, timeout: 120_000, maxOutput: 16 * 1024 * 1024 });
  const commits = [];
  for (const row of output.split('\n')) {
    if (!row.startsWith(marker)) continue;
    const [hash, author, date, subject] = row.slice(marker.length).split('\0');
    if (/^[0-9a-f]{40}$/.test(hash || '')) {
      commits.push({ hash: hash.slice(0, 10), author: author || '', date: date || '', subject: subject || '' });
    }
  }
  return {
    path: filePath,
    line,
    lineStart,
    lineEnd,
    symbol: segment?.symbol || null,
    head: (await runGit(['rev-parse', 'HEAD'], { cwd: root })).trim(),
    commits,
    mode: 'evolution',
  };
}

async function stashEntries(root) {
  const output = await runGit(['stash', 'list', '--format=%gd%x00%H%x00%gs'], { cwd: root });
  return output.split('\n').filter(Boolean).map((line) => {
    const [ref, sha, subject] = line.split('\0');
    return { ref, sha, subject: subject || '' };
  });
}

async function createStash(root, message, files, includeUntracked = false) {
  const args = ['stash', 'push', '-m', message];
  if (includeUntracked) args.push('--include-untracked');
  await runGit(args, { cwd: root, timeout: 180_000 });
  const sha = (await runGit(['rev-parse', '--verify', 'stash@{0}'], { cwd: root })).trim();
  return { sha, files, message };
}

async function popStashEntry(root, entry) {
  await runGit(['stash', 'pop', entry.ref], { cwd: root, timeout: 120_000 });
}

async function restoreStashes(root, stashes) {
  for (const stash of [...stashes].reverse()) {
    const entries = await stashEntries(root);
    const entry = entries.find((candidate) => candidate.sha === stash.sha);
    if (!entry) continue;
    try {
      await popStashEntry(root, entry);
    } catch {
      // 恢复失败的暂存保留在 stash 列表中，由界面继续提示
    }
  }
}

export async function listCodeReaderStashes(root) {
  const entries = await stashEntries(root);
  return entries
    .filter((entry) => isCodeReaderStash(entry.subject))
    .map((entry) => ({
      sha: entry.sha,
      ref: entry.ref,
      message: stashMessage(entry.subject),
    }));
}

export async function popCodeReaderStash(root, sha) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new AppError('暂存标识无效', 400, 'INVALID_STASH');
  }
  const entries = await stashEntries(root);
  const entry = entries.find((candidate) => candidate.sha === sha);
  if (!entry || !isCodeReaderStash(entry.subject)) {
    throw new AppError('暂存不存在或不属于本应用', 404, 'STASH_NOT_FOUND');
  }
  await popStashEntry(root, entry);
  return { sha, message: stashMessage(entry.subject) };
}

export async function listBranches(root) {
  const [localRaw, remoteRaw] = await Promise.all([
    runGit(['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/heads'], { cwd: root }),
    runGit(['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/remotes'], { cwd: root }),
  ]);
  const parse = (raw, type) => raw.split('\n').filter(Boolean).map((line) => {
    const [refname, name, head, upstream] = line.split('\0');
    return {
      refname,
      name,
      type,
      current: head === '*',
      upstream: upstream || '',
      ahead: 0,
      behind: 0,
    };
  }).filter((branch) => branch.name && !branch.name.endsWith('/HEAD'));

  const locals = parse(localRaw, 'local');
  const localNames = new Set(locals.map((branch) => branch.name));
  const remotes = parse(remoteRaw, 'remote').map((branch) => {
    const localName = branch.name.split('/').slice(1).join('/');
    return { ...branch, localName, hasLocal: Boolean(localName) && localNames.has(localName) };
  });
  // %(upstream:track) 会为每个分支做一次 revision walk，kernel 仓 150 分支实测 19s；
  // 只对当前分支算一次 ahead/behind（rev-list 走 commit-graph，通常 <0.2s）。
  const current = locals.find((branch) => branch.current) || null;
  if (current && current.upstream) {
    try {
      const counts = (await runGit(['rev-list', '--left-right', '--count', `${current.upstream}...HEAD`], { cwd: root }))
        .trim().split(/\s+/).map(Number);
      current.behind = counts[0] || 0;
      current.ahead = counts[1] || 0;
    } catch {
      // 上游引用可能已失效，保留 0
    }
  }
  locals.sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
  remotes.sort((a, b) => a.name.localeCompare(b.name));
  return {
    current: current?.name || null,
    branches: [...locals, ...remotes],
  };
}

export async function checkoutBranch(root, target) {
  if (typeof target !== 'string' || !target.trim() || target.length > 255 || target.startsWith('-') || /[\s\0]/.test(target)) {
    throw new AppError('分支名无效', 400, 'INVALID_BRANCH');
  }
  const { branches } = await listBranches(root);
  const local = branches.find((branch) => branch.type === 'local' && branch.name === target);
  const remote = local ? null : branches.find((branch) => branch.type === 'remote' && branch.name === target);
  if (!local && !remote) throw new AppError('分支不存在', 400, 'BRANCH_NOT_FOUND');
  if (!local && !remote.hasLocal && remote.localName.startsWith('-')) {
    throw new AppError('无法为该远程分支创建本地分支', 400, 'INVALID_BRANCH');
  }

  const checkoutTarget = local
    ? local.name
    : (remote.hasLocal ? remote.localName : remote.name);
  const args = local || remote.hasLocal
    ? ['checkout', checkoutTarget]
    : ['checkout', '-b', remote.localName, '--track', remote.name];

  const status = await runGit(['status', '--porcelain', '--untracked-files=no'], { cwd: root });
  const dirtyFiles = status.split('\n').filter(Boolean).length;
  const stashes = [];
  if (dirtyFiles > 0) {
    stashes.push(await createStash(root, `${CODE_READER_STASH_PREFIX} 切换分支前自动暂存（${dirtyFiles} 个文件）`, dirtyFiles));
  }

  try {
    await runGit(args, { cwd: root, timeout: 120_000 });
    invalidateGitCaches(root);
    return { branch: checkoutTarget, stashes };
  } catch (firstError) {
    let untracked = [];
    try {
      untracked = (await runGit(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root }))
        .split('\0').filter(Boolean);
    } catch {
      untracked = [];
    }
    if (untracked.length > 0 && untracked.length <= 200) {
      try {
        stashes.push(await createStash(root, `${CODE_READER_STASH_PREFIX} 切换分支前自动暂存未跟踪文件（${untracked.length} 个）`, untracked.length, true));
        await runGit(args, { cwd: root, timeout: 120_000 });
        invalidateGitCaches(root);
        return { branch: checkoutTarget, stashes };
      } catch (retryError) {
        await restoreStashes(root, stashes);
        throw retryError;
      }
    }
    await restoreStashes(root, stashes);
    throw firstError;
  }
}

export async function syncRepository(root) {
  await runGit(['fetch', '--all', '--prune'], { cwd: root, timeout: 300_000, env: NETWORK_ENV });
  let upstream;
  try {
    upstream = (await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { cwd: root })).trim();
  } catch {
    return { action: 'no-upstream', ahead: 0, behind: 0, upstream: '' };
  }
  if (!upstream) return { action: 'no-upstream', ahead: 0, behind: 0, upstream: '' };
  const counts = (await runGit(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], { cwd: root }))
    .trim().split(/\s+/).map(Number);
  const behind = counts[0] || 0;
  const ahead = counts[1] || 0;
  const headBefore = (await runGit(['rev-parse', 'HEAD'], { cwd: root })).trim();
  if (behind === 0) return { action: 'up-to-date', ahead, behind, upstream, headChanged: false };
  if (ahead > 0) return { action: 'diverged', ahead, behind, upstream, headChanged: false };
  const dirty = (await runGit(['status', '--porcelain', '--untracked-files=no'], { cwd: root })).trim();
  if (dirty) return { action: 'dirty', ahead, behind, upstream, headChanged: false };
  try {
    await runGit(['merge', '--ff-only', '@{upstream}'], { cwd: root, timeout: 120_000 });
  } catch (error) {
    return { action: 'error', ahead, behind, upstream, headChanged: false, message: error.message };
  }
  const headAfter = (await runGit(['rev-parse', 'HEAD'], { cwd: root })).trim();
  if (headBefore !== headAfter) invalidateGitCaches(root);
  return { action: 'fast-forwarded', ahead, behind, upstream, headChanged: headBefore !== headAfter };
}

export async function repositoryStatus(root) {
  const sig = getGitSignature(root);
  const cached = lruGet(statusCache, root);
  if (cached && cached.sig === sig) {
    return { ...cached.value };
  }
  return dedupe(`status:${root}`, async () => {
    try {
      const output = await runGit(['status', '--porcelain', '-z', '--untracked-files=normal'], {
        cwd: root,
        timeout: 15_000,
        maxOutput: 8 * 1024 * 1024,
      });
      const tokens = output.split('\0');
      const status = {};
      for (let index = 0; index < tokens.length; index += 1) {
        const entry = tokens[index];
        if (entry.length < 4) continue;
        const code = entry.slice(0, 2);
        const filePath = entry.slice(3);
        if (code[0] === 'R' || code[0] === 'C') index += 1;
        status[filePath] = code.trim() || '?';
      }
      lruSet(statusCache, root, { sig: getGitSignature(root), value: status }, REPO_CACHE_LIMIT);
      return { ...status };
    } catch {
      return {};
    }
  });
}

export async function commitDetails(root, hash) {
  if (typeof hash !== 'string' || !/^[0-9a-f]{7,40}$/i.test(hash)) {
    throw new AppError('提交号无效', 400, 'INVALID_COMMIT');
  }
  const cacheKey = `${root}\0${hash.toLowerCase()}`;
  const cached = lruGet(commitDetailsCache, cacheKey);
  if (cached) return { ...cached.value, files: cached.value.files.map((f) => ({ ...f })) };
  return dedupe(`commit:${cacheKey}`, async () => {
    const [metaOutput, numstat, patch] = await Promise.all([
      runGit([
        'show',
        '-s',
        '--format=%H%x00%h%x00%an%x00%ae%x00%aI%x00%B',
        hash,
        '--',
      ], { cwd: root, timeout: 30_000 }),
      runGit(['show', '--numstat', '--format=', '--no-renames', hash, '--'], {
        cwd: root,
        timeout: 60_000,
      }),
      // 1 MiB 足够覆盖 200 KiB 字符上限（UTF-8 最多 4 字节/字符），
      // 超出即停止缓冲：大 merge commit 的完整 patch 可能有 GB 级。
      runGit(['show', '--format=', '--no-color', '--patch', hash, '--'], {
        cwd: root,
        timeout: 60_000,
        truncateAt: 1024 * 1024,
      }),
    ]);
    const parts = metaOutput.split('\0');
    if (parts.length < 6) throw new AppError('无法读取提交信息', 400, 'INVALID_COMMIT');
    const [fullHash, shortHash, author, email, date] = parts;
    const message = parts.slice(5).join('\0').trim();
    const files = numstat.split('\n').filter(Boolean).map((line) => {
      const [added, deleted, filePath] = line.split('\t');
      return {
        path: filePath || '',
        added: Number(added) || 0,
        deleted: Number(deleted) || 0,
      };
    }).filter((entry) => entry.path);
    const limit = 200 * 1024;
    const value = {
      hash: fullHash,
      short: shortHash,
      author,
      email,
      date,
      message,
      files,
      diff: patch.length > limit ? patch.slice(0, limit) : patch,
      truncated: patch.length > limit,
    };
    lruSet(commitDetailsCache, cacheKey, { value }, COMMIT_CACHE_LIMIT);
    lruSet(commitDetailsCache, `${root}\0${fullHash.toLowerCase()}`, { value }, COMMIT_CACHE_LIMIT);
    return { ...value, files: value.files.map((f) => ({ ...f })) };
  });
}

export async function cloneRepository(url, destination) {
  await runGit(['clone', '--', url, destination], {
    cwd: path.dirname(destination),
    timeout: 10 * 60_000,
    env: { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' },
  });
}
