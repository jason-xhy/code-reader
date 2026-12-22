// one-shot: code-reader 应用源码（本项目固定模块，非 agent 探索脚本）; no-generalize: 文本检索兜底与 code-reader 的 LSP 回退路径强绑定
// grill: 成品检索=skill 库无 code-reader 文本符号检索成品; 输入固定=仓库根/文件/行列/内容; 步骤机械=取词+git grep+打分/去重; 判读固定=定义形态与命中行; 失效场景=构造不出（仅本应用）
// 文本检索兜底：LSP 无结果时，按定义形态打分在源码中定位符号。
import path from 'node:path';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { getGitSignature, readSource, runGit } from './git.js';

const MAX_RESULTS = 12;
const MIN_DEFINITION_SCORE = 60;
const SOURCE_PATHS = ['*.c', '*.h', '*.cc', '*.cpp', '*.hpp', '*.S', '*.s'];
const IDENTIFIER_RE = /[A-Za-z_][A-Za-z0-9_]*/g;
const MAX_REFERENCE_RESULTS = 300;
const KCONFIG_PATHS = ['*Kconfig*'];
const KCONFIG_DEFINITION_SCORE = 140;
const CONFIG_SYMBOL_RE = /^CONFIG_([A-Z][A-Z0-9_]*)$/;

const DEF_CACHE_LIMIT = 512;
const REF_CACHE_LIMIT = 512;
const defCache = new Map();
const refCache = new Map();
const autoconfCache = new Map();
const symInFlight = new Map();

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
  const existing = symInFlight.get(key);
  if (existing) return existing;
  const p = Promise.resolve().then(factory).finally(() => {
    if (symInFlight.get(key) === p) symInFlight.delete(key);
  });
  symInFlight.set(key, p);
  return p;
}

function statSig(target) {
  try {
    const info = statSync(target, { bigint: true });
    return `${info.mtimeNs}:${info.size}:${info.ino}`;
  } catch {
    return '-';
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function wordAt(content, line, character) {
  const text = String(content || '').split('\n')[line - 1] || '';
  if (!text) return null;
  const target = Math.max(0, Math.min(character, text.length));
  for (const match of text.matchAll(IDENTIFIER_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    if (target >= start && target < end) return match[0];
  }
  return null;
}

function makeDefRegexes(identifier) {
  const id = escapeRegExp(identifier);
  return {
    define: new RegExp(`^#\\s*define\\s+${id}\\b`),
    type: new RegExp(`^\\s*(?:struct|union|enum|class)\\s+${id}\\s*(?:\\{|;)`),
    typedef: new RegExp(`^\\s*typedef\\b[^;]*\\b${id}\\b`),
    fn: new RegExp(`^[A-Za-z_][A-Za-z0-9_\\s*]*\\b${id}\\s*\\(`),
    word: new RegExp(`\\b${id}\\b`),
  };
}

function definitionScore(text, regexes, filePath, candidatePath) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('//')) return 0;
  let score = 10;
  if (regexes.define.test(trimmed)) {
    score = 100;
  } else if (regexes.type.test(text)) {
    score = 95;
  } else if (regexes.typedef.test(text)) {
    score = 90;
  } else if (regexes.fn.test(text)
    && !/;\s*(?:\/\*.*)?$/.test(trimmed)
    && !trimmed.startsWith('#')) {
    score = 70;
  }
  if (candidatePath === filePath) score += 30;
  return score;
}

function identifierStart(text, wordRegex) {
  const match = wordRegex.exec(text);
  return match ? match.index : 0;
}

function isDefinitionTarget(text, identifier) {
  const match = new RegExp(`\\b${escapeRegExp(identifier)}\\b`).exec(text);
  if (!match) return false;
  const before = text.slice(0, match.index).trimEnd();
  const previous = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(before)?.[1] || '';
  if (/^(struct|union|enum|class)$/.test(previous)) return true;
  const after = text.slice(match.index + identifier.length).trimStart();
  if (after.startsWith('(')) return true;
  if (/^#\s*define\b/.test(text.trim())) return true;
  return /^[A-Z][A-Z0-9_]*$/.test(identifier) && identifier.length >= 3;
}

async function gitGrepDefinitions(root, identifier) {
  // 标识符只允许 C 标识符字符，作为参数数组传给 git（shell: false），不存在命令拼接。
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) return [];
  try {
    const stdout = await runGit(
      ['grep', '-n', '-I', '-w', '-F', '--no-color', '-e', identifier, '--', ...SOURCE_PATHS],
      { cwd: root, timeout: 20_000 },
    );
    return stdout.split('\n');
  } catch {
    return [];
  }
}

// CONFIG_FOO 的 Kconfig 定义行是 `config FOO`（不带前缀）；
// CONFIG_FOO_MODULE 对应 `config FOO`（=m 时宏名带 _MODULE 后缀）。
function kconfigCandidateNames(identifier) {
  const match = CONFIG_SYMBOL_RE.exec(identifier);
  if (!match) return null;
  const name = match[1];
  return name.endsWith('_MODULE') ? [name, name.slice(0, -'_MODULE'.length)] : [name];
}

async function gitGrepKconfigDefinitions(root, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return [];
  try {
    // git grep -E 是 POSIX ERE：不吃 \s 与 (?:)；字尾用 ([[:space:]]|$) 锚定，
    // 防止 config FOO 误配 config FOO_BAR。
    const stdout = await runGit(
      ['grep', '-n', '-I', '-E', '--no-color', '-e', `^[[:space:]]*(menu)?config[[:space:]]+${escapeRegExp(name)}([[:space:]]|$)`, '--', ...KCONFIG_PATHS],
      { cwd: root, timeout: 20_000 },
    );
    return stdout.split('\n');
  } catch {
    return [];
  }
}

// 把 Kconfig 定义合并进已有结果集：CONFIG_FOO 必查（分数高于 #define）；
// 裸全大写标识符（如在 Kconfig 文件里 gd `depends on FOO` 的 FOO）在 C 源
// 无命中时回退查 `config FOO`。沿用同一去重键与行解析格式。
async function mergeKconfigDefinitions({ root, identifier, results, seen }) {
  let names = kconfigCandidateNames(identifier);
  if (!names && /^[A-Z][A-Z0-9_]*$/.test(identifier) && identifier.length >= 3) {
    names = results.length ? [] : [identifier];
  }
  if (!names?.length) return;
  for (const name of names) {
    const lines = await gitGrepKconfigDefinitions(root, name);
    for (const entry of lines) {
      const match = /^(.*?):(\d+):(.*)$/.exec(entry);
      if (!match) continue;
      const [, candidatePath, candidateLine, lineSource] = match;
      const key = `${candidatePath}:${candidateLine}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        path: path.normalize(candidatePath),
        line: Number(candidateLine),
        character: identifierStart(lineSource, new RegExp(`\\b${escapeRegExp(name)}\\b`)),
        score: KCONFIG_DEFINITION_SCORE,
      });
    }
  }
}

export async function searchDefinitionsForIdentifier({ root, identifier, filePath }) {
  if (!identifier || identifier.length < 2) return [];
  const sig = getGitSignature(root);
  const cacheKey = `${root}\0${identifier}\0${filePath || ''}`;
  const cached = lruGet(defCache, cacheKey);
  if (cached && cached.sig === sig) {
    return cached.value.map((entry) => ({ ...entry }));
  }
  return dedupe(`def:${cacheKey}`, async () => {
    const regexes = makeDefRegexes(identifier);
    const lines = await gitGrepDefinitions(root, identifier);
    const results = [];
    const seen = new Set();
    for (const entry of lines) {
      const match = /^(.*?):(\d+):(.*)$/.exec(entry);
      if (!match) continue;
      const [, candidatePath, candidateLine, lineSource] = match;
      const key = `${candidatePath}:${candidateLine}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const score = definitionScore(lineSource, regexes, filePath, candidatePath);
      if (score < MIN_DEFINITION_SCORE) continue;
      results.push({
        path: path.normalize(candidatePath),
        line: Number(candidateLine),
        character: identifierStart(lineSource, regexes.word),
        score,
      });
    }
    await mergeKconfigDefinitions({ root, identifier, results, seen });
    results.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.line - b.line);
    const best = results[0]?.score;
    const value = results
      .filter((result) => result.score === best)
      .slice(0, MAX_RESULTS)
      .map(({ path: candidatePath, line: candidateLine, character: column }) => ({
        path: candidatePath,
        line: candidateLine,
        character: column,
      }));
    lruSet(defCache, cacheKey, { sig: getGitSignature(root), value }, DEF_CACHE_LIMIT);
    return value.map((entry) => ({ ...entry }));
  });
}

export async function searchSymbolDefinitions({ root, filePath, line, character, content }) {
  let text = content;
  if (typeof text !== 'string') {
    try {
      text = (await readSource(root, filePath)).content;
    } catch {
      return [];
    }
  }
  const identifier = wordAt(text, line, character);
  if (!identifier || identifier.length < 2) return [];
  if (!isDefinitionTarget(text.split('\n')[line - 1] || '', identifier)) return [];
  return searchDefinitionsForIdentifier({ root, identifier, filePath });
}

// ---- gr 文本检索兜底/补充 ----

// git grep 的 path:line:content → { path, line, character }；character 落在
// 本行第一个词匹配处（0 基列，与 LSP 位置同构）。
function parseGrepLine(entry, wordRegex) {
  const match = /^(.*?):(\d+):(.*)$/.exec(entry);
  if (!match) return null;
  const [, candidatePath, candidateLine, lineSource] = match;
  if (!candidatePath) return null;
  const word = wordRegex.exec(lineSource);
  return {
    path: path.normalize(candidatePath),
    line: Number(candidateLine),
    character: word ? word.index : 0,
  };
}

// 引用排序：按「与当前文件目录的共享前缀深度」分桶——当前文件所在目录的
// 命中最前，逐级向外（父目录、顶层目录、其余）保持 git grep 的路径序。
// 冷索引场景下跨文件调用点是否进列表很依赖这个排序（全词 connect 在内核树
// 命中 3000+ 行，朴素截断会漏掉 drivers/input 的调用点；按子目录分桶后
// drivers/input 的 87 处命中排在前 90 以内）。
function referencePrioritySort(matches, filePath) {
  const own = (filePath || '').split('/');
  own.pop();
  const bucket = (candidate) => {
    const parts = candidate.path.split('/');
    parts.pop();
    let shared = 0;
    while (shared < own.length && parts[shared] === own[shared]) shared += 1;
    return own.length - shared;
  };
  return matches
    .map((match, index) => ({ match, index, rank: bucket(match) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.match);
}

// CONFIG_* 是 gitignored 的 include/generated/autoconf.h 里的宏，git grep
// 搜不到（不在索引里）：直接读该文件找 `#define CONFIG_…` 行补进结果。
async function loadAutoconfMap(root) {
  const autoconfPath = 'include/generated/autoconf.h';
  const fullPath = path.join(root, autoconfPath);
  const sig = statSig(fullPath);
  const cached = autoconfCache.get(fullPath);
  if (cached && cached.sig === sig) return cached.map;
  const map = new Map();
  if (sig === '-') {
    autoconfCache.set(fullPath, { sig, map });
    return map;
  }
  let content;
  try {
    content = await readFile(fullPath, 'utf8');
  } catch {
    autoconfCache.set(fullPath, { sig: '-', map });
    return map;
  }
  const lines = content.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^#define\s+(CONFIG_[A-Z0-9_]+)\b/.exec(lines[index]);
    if (!match) continue;
    const name = match[1];
    let list = map.get(name);
    if (!list) {
      list = [];
      map.set(name, list);
    }
    if (list.length <= 32) {
      list.push({ path: autoconfPath, line: index + 1, character: match[0].length - name.length });
    }
  }
  lruSet(autoconfCache, fullPath, { sig, map }, 16);
  return map;
}

async function autoconfReferences(root, identifier) {
  const map = await loadAutoconfMap(root);
  return map.get(identifier) || [];
}

export async function searchSymbolReferences({ root, filePath, line, character, content }) {
  let text = content;
  if (typeof text !== 'string') {
    try {
      text = (await readSource(root, filePath)).content;
    } catch {
      return [];
    }
  }
  const identifier = wordAt(text, line, character);
  if (!identifier || identifier.length < 2) return [];
  const sig = getGitSignature(root);
  const autoSig = /^CONFIG_[A-Z0-9_]+$/.test(identifier)
    ? statSig(path.join(root, 'include/generated/autoconf.h'))
    : '-';
  const cacheKey = `${root}\0${identifier}\0${filePath || ''}\0${autoSig}`;
  const cached = lruGet(refCache, cacheKey);
  if (cached && cached.sig === sig) {
    return cached.value.map((entry) => ({ ...entry }));
  }
  return dedupe(`ref:${cacheKey}`, async () => {
    const matches = [];
    const seen = new Set();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
      const wordRegex = new RegExp(`\\b${escapeRegExp(identifier)}\\b`);
      let lines = [];
      try {
        const stdout = await runGit(
          ['grep', '-n', '-I', '-w', '-F', '--no-color', '-e', identifier, '--', ...SOURCE_PATHS],
          { cwd: root, timeout: 20_000 },
        );
        lines = stdout.split('\n');
      } catch {
        lines = [];
      }
      for (const entry of lines) {
        if (!entry) continue;
        const location = parseGrepLine(entry, wordRegex);
        if (!location) continue;
        const key = `${location.path}:${location.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        matches.push(location);
      }
    }
    const sorted = referencePrioritySort(matches, filePath).slice(0, MAX_REFERENCE_RESULTS);
    if (/^CONFIG_[A-Z0-9_]+$/.test(identifier)) {
      for (const location of await autoconfReferences(root, identifier)) {
        const key = `${location.path}:${location.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        sorted.push(location);
      }
    }
    lruSet(refCache, cacheKey, { sig: getGitSignature(root), value: sorted }, REF_CACHE_LIMIT);
    return sorted.map((entry) => ({ ...entry }));
  });
}