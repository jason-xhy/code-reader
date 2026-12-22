// 静态资源服务：只读 publicRoot 内的文件，目录穿越/符号链接逃逸一律 404。
// 内置 stat(mtimeNs, size) 校验的内存缓存 + 预压缩 gzip + ETag/304。
import { createHash } from 'node:crypto';
import { realpathSync, statSync, watch as fsWatch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { AppError } from '../errors.js';
import { contentTypes, publicRoot, staticExtensions, staticFiles } from '../config.js';

const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.txt', '.svg']);
const GZIP_THRESHOLD_BYTES = 256;
const STATIC_CACHE_LIMIT = 256;

let publicRealRoot = null;
try {
  publicRealRoot = realpathSync(publicRoot);
} catch {
  publicRealRoot = path.resolve(publicRoot);
}

const staticCache = new Map();
let staticWatcher = null;
let staticWatcherActive = false;

try {
  staticWatcher = fsWatch(publicRealRoot, { recursive: process.platform === 'darwin' }, (_event, filename) => {
    if (!filename) {
      staticCache.clear();
      return;
    }
    const target = path.join(publicRealRoot, String(filename));
    staticCache.delete(target);
  });
  if (typeof staticWatcher.unref === 'function') staticWatcher.unref();
  staticWatcher.on('error', () => {
    staticWatcherActive = false;
    try { staticWatcher.close(); } catch { /* ignore */ }
  });
  staticWatcherActive = process.platform === 'darwin';
} catch {
  staticWatcherActive = false;
}

function isInsideRoot(root, target) {
  const rel = path.relative(root, target);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function acceptsGzip(request) {
  const header = request?.headers?.['accept-encoding'];
  return typeof header === 'string' && /\bgzip\b/i.test(header);
}

async function loadStaticEntry(candidate) {
  const ext = path.extname(candidate);
  const existing = staticCache.get(candidate);
  let info;
  try {
    info = statSync(candidate, { bigint: true });
  } catch {
    staticCache.delete(candidate);
    throw new AppError('页面不存在', 404, 'NOT_FOUND');
  }
  if (!info.isFile()) {
    staticCache.delete(candidate);
    throw new AppError('页面不存在', 404, 'NOT_FOUND');
  }
  const sig = `${info.mtimeNs}:${info.size}:${info.ino}`;
  if (existing && existing.sig === sig) {
    return existing;
  }
  let resolved;
  try {
    resolved = realpathSync(candidate);
  } catch {
    throw new AppError('页面不存在', 404, 'NOT_FOUND');
  }
  if (!isInsideRoot(publicRealRoot, resolved)) {
    throw new AppError('页面不存在', 404, 'NOT_FOUND');
  }
  let raw;
  try {
    raw = await readFile(resolved);
  } catch {
    throw new AppError('页面不存在', 404, 'NOT_FOUND');
  }
  const etag = `"${createHash('sha1').update(raw).digest('base64url').slice(0, 16)}"`;
  const gzip = COMPRESSIBLE_EXTS.has(ext) && raw.length >= GZIP_THRESHOLD_BYTES
    ? gzipSync(raw, { level: 6 })
    : null;
  const entry = {
    sig,
    raw,
    gzip,
    etag,
    contentType: contentTypes[ext] || 'application/octet-stream',
  };
  staticCache.delete(candidate);
  staticCache.set(candidate, entry);
  if (staticCache.size > STATIC_CACHE_LIMIT) {
    staticCache.delete(staticCache.keys().next().value);
  }
  return entry;
}

export async function serveStatic(response, pathname, request = null) {
  const alias = staticFiles.get(pathname);
  const candidate = alias
    ? path.join(publicRealRoot, alias)
    : path.resolve(publicRealRoot, `.${path.sep}${pathname.replace(/^\/+/, '')}`);
  if (!isInsideRoot(publicRealRoot, candidate)) {
    throw new AppError('页面不存在', 404, 'NOT_FOUND');
  }
  // 新增前端模块后仍按后缀白名单放行；非白名单后缀统一 404。
  if (!staticExtensions.has(path.extname(candidate))) {
    throw new AppError('页面不存在', 404, 'NOT_FOUND');
  }
  const entry = await loadStaticEntry(candidate);
  if (request?.headers?.['if-none-match'] === entry.etag) {
    response.writeHead(304, {
      etag: entry.etag,
      'cache-control': 'no-cache',
      ...securityHeaders,
    });
    response.end();
    return;
  }
  const useGzip = Boolean(entry.gzip && acceptsGzip(request));
  const body = useGzip ? entry.gzip : entry.raw;
  const headers = {
    'content-type': entry.contentType,
    'content-length': body.length,
    'cache-control': 'no-cache',
    etag: entry.etag,
    vary: 'Accept-Encoding',
    ...securityHeaders,
  };
  if (useGzip) headers['content-encoding'] = 'gzip';
  response.writeHead(200, headers);
  response.end(body);
}