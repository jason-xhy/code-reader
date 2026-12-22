// HTTP 传输层：JSON 读写与统一响应头。与业务能力无关。
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { AppError } from '../errors.js';
import { serverConfig } from '../config.js';

const GZIP_THRESHOLD_BYTES = 256;
const jsonCache = new Map();
const JSON_CACHE_LIMIT = 256;

function acceptsGzip(request) {
  const header = request?.headers?.['accept-encoding'];
  return typeof header === 'string' && /\bgzip\b/i.test(header);
}

function makeEtag(buffer) {
  return `"${createHash('sha1').update(buffer).digest('base64url').slice(0, 16)}"`;
}

export function getCachedJsonEntry(cacheKey, version, buildValue) {
  const existing = jsonCache.get(cacheKey);
  if (existing && existing.version === version) return existing;
  const value = buildValue();
  const raw = Buffer.from(JSON.stringify(value));
  const gzip = raw.length >= GZIP_THRESHOLD_BYTES ? gzipSync(raw, { level: 4 }) : null;
  const entry = { version, raw, gzip, etag: makeEtag(raw) };
  jsonCache.delete(cacheKey);
  jsonCache.set(cacheKey, entry);
  if (jsonCache.size > JSON_CACHE_LIMIT) {
    jsonCache.delete(jsonCache.keys().next().value);
  }
  return entry;
}

export function sendCachedJsonEntry(request, response, status, entry) {
  if (request?.headers?.['if-none-match'] === entry.etag) {
    response.writeHead(304, {
      etag: entry.etag,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    response.end();
    return;
  }
  const useGzip = Boolean(entry.gzip && acceptsGzip(request));
  const body = useGzip ? entry.gzip : entry.raw;
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-cache',
    etag: entry.etag,
    vary: 'Accept-Encoding',
    'x-content-type-options': 'nosniff',
  };
  if (useGzip) headers['content-encoding'] = 'gzip';
  response.writeHead(status, headers);
  response.end(body);
}

export function sendJson(response, status, value, request = null) {
  const raw = Buffer.from(JSON.stringify(value));
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (request && raw.length >= GZIP_THRESHOLD_BYTES && acceptsGzip(request)) {
    const gz = gzipSync(raw, { level: 1 });
    headers['content-encoding'] = 'gzip';
    headers.vary = 'Accept-Encoding';
    headers['content-length'] = gz.length;
    response.writeHead(status, headers);
    response.end(gz);
    return;
  }
  headers['content-length'] = raw.length;
  response.writeHead(status, headers);
  response.end(raw);
}

export async function readJson(request, maxBytes = serverConfig.bodyLimit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      // Stop buffering without killing the TCP socket so server.js can reply with HTTP 413.
      request.resume();
      throw new AppError('请求体过大', 413, 'BODY_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new AppError('请求体必须是有效 JSON', 400, 'INVALID_JSON');
  }
}