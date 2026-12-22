// Black-box HTTP verification: spawns `node server.js` on an ephemeral port and tests all core APIs,
// security boundaries, ETag/304, gzip, concurrent bursts, and live file-mutation invalidation over HTTP.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.on('error', reject);
  });
}

function httpReq(port, method, pathname, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, raw });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function decodeBody(res) {
  if (res.headers['content-encoding'] === 'gzip') return gunzipSync(res.raw);
  return res.raw;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'BB Tester',
      GIT_AUTHOR_EMAIL: 'bb@example.com',
      GIT_COMMITTER_NAME: 'BB Tester',
      GIT_COMMITTER_EMAIL: 'bb@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const results = [];
let failures = 0;

async function check(name, fn) {
  const t0 = performance.now();
  try {
    await fn();
    const ms = +(performance.now() - t0).toFixed(2);
    results.push({ name, ok: true, ms });
    console.log(`PASS | ${ms}ms | ${name}`);
  } catch (error) {
    failures += 1;
    const ms = +(performance.now() - t0).toFixed(2);
    results.push({ name, ok: false, ms, error: error?.message || String(error) });
    console.log(`FAIL | ${ms}ms | ${name} -> ${error?.message || error}`);
  }
}

const tempBase = await mkdtemp(path.join(os.tmpdir(), 'cr-bb-audit-'));
const dataDir = path.join(tempBase, 'data');
const repoDir = path.join(tempBase, 'repo');
const outsideDir = path.join(tempBase, 'outside');
const docsDir = path.join(tempBase, 'docs');
await mkdir(path.join(repoDir, 'drivers'), { recursive: true });
await mkdir(path.join(repoDir, 'arch', 'arm64', 'configs'), { recursive: true });
await mkdir(outsideDir, { recursive: true });
await mkdir(docsDir, { recursive: true });

await writeFile(path.join(outsideDir, 'secret.c'), 'int top_secret(void) { return 1; }\n');
const demoFile = path.join(repoDir, 'drivers', 'demo.c');
await writeFile(demoFile, [
  '#include <linux/kernel.h>',
  'int demo_helper(int x)',
  '{',
  '  return x + 42;',
  '}',
  'int demo_entry(void)',
  '{',
  '  return demo_helper(1);',
  '}',
  '',
].join('\n'));
await writeFile(path.join(repoDir, 'Kconfig'), 'config DEMO_DRV\n\tbool "Demo driver"\n\tdefault y\n');
await writeFile(path.join(repoDir, 'arch', 'arm64', 'Kconfig'), 'source "Kconfig"\n');
await writeFile(path.join(repoDir, 'arch', 'arm64', 'configs', 'demo_defconfig'), 'CONFIG_DEMO_DRV=y\n');
await writeFile(path.join(docsDir, 'notes.md'), '# Notes\n\nBLACKBOX_DOC_TOKEN explains demo_helper.\n');

// git < 2.28 没有 `init -b`，用 symbolic-ref 指定初始分支（对空仓库同样有效）。
git(repoDir, ['init']);
git(repoDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
git(repoDir, ['add', '.']);
git(repoDir, ['commit', '-m', 'bb initial commit']);
const initialHash = git(repoDir, ['rev-parse', '--short', 'HEAD']);
await symlink(path.join(outsideDir, 'secret.c'), path.join(repoDir, 'drivers', 'escape.c'));

const port = await getFreePort();
const child = spawn(process.execPath, ['server.js'], {
  cwd: REPO_ROOT,
  env: {
    ...process.env,
    PORT: String(port),
    CODE_READER_DATA_DIR: dataDir,
    CODE_READER_KCONFIG_ENGINE: 'js',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderrBuf = '';
child.stderr.on('data', (c) => { stderrBuf += c.toString(); });

async function waitReady(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await httpReq(port, 'GET', '/');
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`server failed to start on port ${port}: ${stderrBuf}`);
}

try {
  await waitReady();

  // 1. Static assets, gzip, ETag/304, HEAD
  await check('static GET / + security headers + ETag + 304', async () => {
    const r1 = await httpReq(port, 'GET', '/', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(r1.status, 200);
    assert.ok(r1.headers.etag);
    assert.equal(r1.headers['x-content-type-options'], 'nosniff');
    assert.ok(r1.headers['content-security-policy']);
    const body = decodeBody(r1).toString('utf8');
    assert.ok(body.toLowerCase().includes('<!doctype html'));

    const r304 = await httpReq(port, 'GET', '/', { headers: { 'if-none-match': r1.headers.etag } });
    assert.equal(r304.status, 304);
    assert.equal(r304.raw.length, 0);
  });

  await check('static GET /vendor/cm6/editor.bundle.js gzip compression & HEAD /', async () => {
    const rGz = await httpReq(port, 'GET', '/vendor/cm6/editor.bundle.js', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(rGz.status, 200);
    assert.equal(rGz.headers['content-encoding'], 'gzip');
    const rPlain = await httpReq(port, 'GET', '/vendor/cm6/editor.bundle.js');
    assert.equal(rPlain.status, 200);
    assert.ok(rGz.raw.length < rPlain.raw.length);
    assert.equal(decodeBody(rGz).length, rPlain.raw.length);

    const rHead = await httpReq(port, 'HEAD', '/');
    assert.equal(rHead.status, 200);
    assert.equal(rHead.raw.length, 0);
  });

  // 2. HTTP security boundaries
  await check('security boundaries: DNS rebinding Host, traversal, bad URI, 405, 400 JSON, 413 payload', async () => {
    const rHost = await httpReq(port, 'GET', '/', { headers: { host: 'evil.example.com:80' } });
    assert.equal(rHost.status, 403);

    const rTrav1 = await httpReq(port, 'GET', '/../server.js');
    assert.ok([400, 403, 404].includes(rTrav1.status), `got ${rTrav1.status}`);

    const rTrav2 = await httpReq(port, 'GET', '/%2e%2e/server.js');
    assert.ok([400, 403, 404].includes(rTrav2.status), `got ${rTrav2.status}`);

    const rBadUri = await httpReq(port, 'GET', '/api/repositories/%E0%A4%A/tree');
    assert.equal(rBadUri.status, 400);

    const r404 = await httpReq(port, 'GET', '/api/does-not-exist');
    assert.equal(r404.status, 404);

    const r405 = await httpReq(port, 'DELETE', '/');
    assert.equal(r405.status, 405);

    const rBadJson = await httpReq(port, 'POST', '/api/repositories/open-local', {
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{bad'),
    });
    assert.equal(rBadJson.status, 400);
  });

  await check('security boundary: oversized JSON body returns HTTP 413 (not socket hang up)', async () => {
    const rBig = await httpReq(port, 'POST', '/api/repositories/open-local', {
      headers: { 'content-type': 'application/json' },
      body: Buffer.alloc(70 * 1024, 'a'),
    });
    assert.equal(rBig.status, 413);
  });

  // 3. Open repo & test all core API endpoints
  const openRes = await httpReq(port, 'POST', '/api/repositories/open-local', {
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ path: repoDir })),
  });
  assert.equal(openRes.status, 200, `open-local failed: ${openRes.raw.toString()}`);
  const openData = JSON.parse(openRes.raw.toString('utf8'));
  const repoId = openData.repository.id;

  let initialTreeEtag = '';
  let initialFileEtag = '';

  await check('API tree + meta (gzip, ETag, 304) & branches', async () => {
    const rTree = await httpReq(port, 'GET', `/api/repositories/${repoId}/tree`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(rTree.status, 200);
    initialTreeEtag = rTree.headers.etag;
    assert.ok(initialTreeEtag);
    const treeJson = JSON.parse(decodeBody(rTree).toString('utf8'));
    assert.ok(treeJson.files.includes('drivers/demo.c'));
    const rTree304 = await httpReq(port, 'GET', `/api/repositories/${repoId}/tree`, { headers: { 'if-none-match': initialTreeEtag } });
    assert.equal(rTree304.status, 304);

    const rMeta = await httpReq(port, 'GET', `/api/repositories/${repoId}/meta`);
    assert.equal(rMeta.status, 200);
    assert.equal(JSON.parse(rMeta.raw.toString('utf8')).repository.head, initialHash);

    const rBr = await httpReq(port, 'GET', `/api/repositories/${repoId}/branches`);
    assert.equal(rBr.status, 200);
  });

  await check('API file (200, gzip, 304) + traversal/null/symlink security boundaries', async () => {
    const rFile = await httpReq(port, 'GET', `/api/repositories/${repoId}/file?path=drivers/demo.c`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(rFile.status, 200);
    initialFileEtag = rFile.headers.etag;
    const fJson = JSON.parse(decodeBody(rFile).toString('utf8'));
    assert.ok(fJson.content.includes('demo_helper'));
    const rFile304 = await httpReq(port, 'GET', `/api/repositories/${repoId}/file?path=drivers/demo.c`, { headers: { 'if-none-match': initialFileEtag } });
    assert.equal(rFile304.status, 304);

    for (const badPath of ['../../etc/passwd', 'drivers/demo.c%00.txt', 'drivers/escape.c']) {
      const rBad = await httpReq(port, 'GET', `/api/repositories/${repoId}/file?path=${badPath}`);
      assert.ok([400, 403, 404].includes(rBad.status), `expected reject for ${badPath}, got ${rBad.status}`);
    }
  });

  await check('API history: line-history, function-history, commit, and flag-injection rejection', async () => {
    const rLine = await httpReq(port, 'GET', `/api/repositories/${repoId}/line-history?path=drivers/demo.c&line=4`);
    assert.equal(rLine.status, 200);
    assert.ok(JSON.parse(rLine.raw.toString('utf8')).commits.length >= 1);

    const rFn = await httpReq(port, 'GET', `/api/repositories/${repoId}/function-history?path=drivers/demo.c&line=4`);
    assert.equal(rFn.status, 200);

    const rCommit = await httpReq(port, 'GET', `/api/repositories/${repoId}/commit?hash=${initialHash}`);
    assert.equal(rCommit.status, 200);

    const rBadRef = await httpReq(port, 'GET', `/api/repositories/${repoId}/commit?hash=--stat`);
    assert.ok([400, 404].includes(rBadRef.status), `expected reject for --stat, got ${rBadRef.status}`);
  });

  await check('API search (200, ETag/304) + ReDoS regex guard (400)', async () => {
    const rSearch = await httpReq(port, 'GET', `/api/repositories/${repoId}/search?q=demo_helper`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(rSearch.status, 200);
    const sJson = JSON.parse(decodeBody(rSearch).toString('utf8'));
    assert.ok(sJson.results || sJson.functions || sJson.files);
    assert.ok(rSearch.headers.etag);
    const rSearch304 = await httpReq(port, 'GET', `/api/repositories/${repoId}/search?q=demo_helper`, { headers: { 'if-none-match': rSearch.headers.etag } });
    assert.equal(rSearch304.status, 304);

    const rRedos = await httpReq(port, 'GET', `/api/repositories/${repoId}/search?q=${encodeURIComponent('/(a+)+$/')}`);
    assert.equal(rRedos.status, 400);
  });

  await check('API kconfig list, resolve, and values (ETag + 304)', async () => {
    const rKc = await httpReq(port, 'GET', `/api/repositories/${repoId}/kconfig`);
    assert.equal(rKc.status, 200);
    const kcJson = JSON.parse(rKc.raw.toString('utf8'));
    assert.ok(kcJson.arches.includes('arm64'));

    const rRes = await httpReq(port, 'POST', `/api/repositories/${repoId}/kconfig/resolve`, {
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ arch: 'arm64', defconfig: 'demo_defconfig' })),
    });
    assert.equal(rRes.status, 200, `kconfig resolve failed: ${rRes.raw.toString()}`);

    const rVals = await httpReq(port, 'GET', `/api/repositories/${repoId}/kconfig/values`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(rVals.status, 200);
    const vJson = JSON.parse(decodeBody(rVals).toString('utf8'));
    assert.equal(vJson.available, true);
    assert.equal(vJson.values.DEMO_DRV, 'y');
    assert.ok(rVals.headers.etag);
    const rVals304 = await httpReq(port, 'GET', `/api/repositories/${repoId}/kconfig/values`, { headers: { 'if-none-match': rVals.headers.etag } });
    assert.equal(rVals304.status, 304);
  });

  await check('API lsp/status + lsp/goto-definition + lsp/references (symbol-search fallback)', async () => {
    const rStatus = await httpReq(port, 'GET', `/api/repositories/${repoId}/lsp/status`);
    assert.equal(rStatus.status, 200);

    const rDef = await httpReq(port, 'POST', `/api/repositories/${repoId}/lsp/goto-definition`, {
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ path: 'drivers/demo.c', line: 8, character: 12 })),
    });
    assert.equal(rDef.status, 200);

    const rRefs = await httpReq(port, 'POST', `/api/repositories/${repoId}/lsp/references`, {
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ path: 'drivers/demo.c', line: 2, character: 7 })),
    });
    assert.equal(rRefs.status, 200);
  });

  await check('API docs config/reindex, faq, fs/list, workspace, history', async () => {
    const rDocCfg = await httpReq(port, 'POST', '/api/docs/config', {
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ directories: [docsDir] })),
    });
    assert.equal(rDocCfg.status, 200);
    assert.equal((await httpReq(port, 'GET', '/api/docs/config')).status, 200);
    assert.equal((await httpReq(port, 'POST', '/api/docs/reindex')).status, 200);

    const rFaq = await httpReq(port, 'GET', `/api/repositories/${repoId}/faq?path=drivers/demo.c&line=4`);
    assert.equal(rFaq.status, 200);
    assert.deepEqual(JSON.parse(rFaq.raw.toString('utf8')).entries, []);

    const rFs = await httpReq(port, 'GET', `/api/fs/list?path=${encodeURIComponent(tempBase)}`);
    assert.equal(rFs.status, 200);
    assert.ok(JSON.parse(rFs.raw.toString('utf8')).entries.some((e) => e.name === 'repo'));

    assert.equal((await httpReq(port, 'GET', '/api/workspace')).status, 200);
    assert.equal((await httpReq(port, 'GET', '/api/history')).status, 200);
  });

  // 4. Concurrent burst requests
  await check('concurrent burst: 24 parallel requests across static + API', async () => {
    const paths = [
      '/',
      '/vendor/cm6/editor.bundle.js',
      `/api/repositories/${repoId}/tree`,
      `/api/repositories/${repoId}/file?path=drivers/demo.c`,
      `/api/repositories/${repoId}/search?q=demo_helper`,
      `/api/repositories/${repoId}/kconfig/values`,
    ];
    const reqs = Array.from({ length: 24 }, (_, i) =>
      httpReq(port, 'GET', paths[i % paths.length], { headers: { 'accept-encoding': 'gzip' } }));
    const responses = await Promise.all(reqs);
    for (const r of responses) {
      assert.equal(r.status, 200);
      assert.ok(decodeBody(r).length > 0);
    }
  });

  // 5. Live file mutation & git commit invalidation over HTTP
  await check('live HTTP invalidation: file edit busts ETag/304 & git commit updates tree/meta', async () => {
    await writeFile(demoFile, [
      '#include <linux/kernel.h>',
      'int demo_helper(int x)',
      '{',
      '  return x + 99999; /* LIVE_HTTP_MUTATION */',
      '}',
      'int demo_entry(void)',
      '{',
      '  return demo_helper(1);',
      '}',
      '',
    ].join('\n'));
    const rFileNew = await httpReq(port, 'GET', `/api/repositories/${repoId}/file?path=drivers/demo.c`, {
      headers: { 'if-none-match': initialFileEtag },
    });
    assert.equal(rFileNew.status, 200, 'file mutation must bust ETag cache (must NOT return 304)');
    assert.ok(rFileNew.raw.toString('utf8').includes('LIVE_HTTP_MUTATION'));

    await writeFile(path.join(repoDir, 'drivers', 'added.c'), 'int added_live_fn(void) { return 123; }\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'live commit']);
    const newHash = git(repoDir, ['rev-parse', '--short', 'HEAD']);

    const rTreeNew = await httpReq(port, 'GET', `/api/repositories/${repoId}/tree`, {
      headers: { 'if-none-match': initialTreeEtag },
    });
    assert.equal(rTreeNew.status, 200, 'git commit must bust tree ETag cache');
    assert.ok(JSON.parse(rTreeNew.raw.toString('utf8')).files.includes('drivers/added.c'));

    const rMetaNew = await httpReq(port, 'GET', `/api/repositories/${repoId}/meta`);
    assert.equal(rMetaNew.status, 200);
    assert.equal(JSON.parse(rMetaNew.raw.toString('utf8')).repository.head, newHash);
  });
} finally {
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 3000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }
  await rm(tempBase, { recursive: true, force: true });
}

console.log(`\nBLACKBOX SUMMARY: passed=${results.filter((r) => r.ok).length} failed=${failures} total=${results.length}`);
if (failures > 0) process.exit(1);
