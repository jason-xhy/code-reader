// White-box verification: cache hit correctness, strict invalidation, security guards, edge cases, and in-flight dedup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const tempBase = await mkdtemp(path.join(os.tmpdir(), 'cr-wb-audit-'));
process.env.CODE_READER_DATA_DIR = path.join(tempBase, 'data');

const gitMod = await import('../src/git.js');
const {
  commitDetails,
  functionHistory,
  getShortHead,
  invalidateGitCaches,
  lineHistory,
  listSourceFiles,
  readSource,
  repositoryMeta,
  repositoryStatus,
} = gitMod;
const { parseKconfigTree } = await import('../src/kconfig/parser.js');
const { evaluateKconfig } = await import('../src/kconfig/evaluate.js');
const { findFaq, recordFaq } = await import('../src/faq.js');
const { invalidateDocsIndex, saveDocsConfig, searchDocumentation } = await import('../src/docs.js');
const { listDirectories } = await import('../src/fs-browser.js');
const { prepareCompilationDatabase } = await import('../src/compile-db.js');
const { parseQuery } = await import('../src/search/query.js');
const { compareResults } = await import('../src/search/ranking.js');
const { parseGoogleResults } = await import('../src/websearch.js');
const { createRouter } = await import('../src/http/router.js');
const { getCachedJsonEntry, readJson, sendCachedJsonEntry } = await import('../src/http/json.js');
const { serveStatic } = await import('../src/http/static.js');

const results = [];
let failures = 0;

async function test(name, fn) {
  const t0 = performance.now();
  try {
    await fn();
    const ms = +(performance.now() - t0).toFixed(2);
    results.push({ name, ok: true, ms });
    console.log(`PASS | ${ms}ms | ${name}`);
  } catch (error) {
    failures += 1;
    const ms = +(performance.now() - t0).toFixed(2);
    results.push({ name, ok: false, ms, error: error?.stack || String(error) });
    console.log(`FAIL | ${ms}ms | ${name} -> ${error?.message || error}`);
  }
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'WB Tester',
      GIT_AUTHOR_EMAIL: 'wb@example.com',
      GIT_COMMITTER_NAME: 'WB Tester',
      GIT_COMMITTER_EMAIL: 'wb@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function mockRes() {
  const chunks = [];
  return {
    statusCode: 0,
    headers: {},
    ended: false,
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    },
    end(body) {
      if (body) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(body));
      this.ended = true;
    },
    body() {
      return Buffer.concat(chunks);
    },
  };
}

async function expectThrowsStatus(fn, expectedStatuses, label) {
  let threw = false;
  try {
    await fn();
  } catch (err) {
    threw = true;
    const status = err?.status;
    assert.ok(
      expectedStatuses.includes(status),
      `${label}: expected status in ${JSON.stringify(expectedStatuses)}, got ${status} (${err?.code}: ${err?.message})`,
    );
  }
  assert.ok(threw, `${label}: expected call to throw`);
}

try {
  // Build fixture git repo + outside secret + symlinks
  const repoDir = path.join(tempBase, 'repo');
  const outsideDir = path.join(tempBase, 'outside');
  await mkdir(path.join(repoDir, 'sub'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const outsideSecret = path.join(outsideDir, 'secret.c');
  await writeFile(outsideSecret, 'int secret_value(void) { return 42; }\n');

  const fileA = path.join(repoDir, 'sub', 'alpha.c');
  await writeFile(fileA, 'int alpha_fn(int x)\n{\n  return x + 1;\n}\n');
  await writeFile(path.join(repoDir, 'sub', 'empty.c'), '');
  await writeFile(path.join(repoDir, 'sub', 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));

  // git < 2.28 没有 `init -b`，用 symbolic-ref 指定初始分支（对空仓库同样有效）。
  git(repoDir, ['init']);
  git(repoDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(repoDir, ['add', 'sub/alpha.c', 'sub/empty.c']);
  git(repoDir, ['commit', '-m', 'init commit']);
  const firstHash = git(repoDir, ['rev-parse', '--short', 'HEAD']);

  // Symlinks (inside, escaping file, escaping dir, dangling)
  await symlink(fileA, path.join(repoDir, 'sub', 'inside_link.c'));
  await symlink(outsideSecret, path.join(repoDir, 'sub', 'escape_link.c'));
  await symlink(outsideDir, path.join(repoDir, 'escdir'));
  await symlink(path.join(repoDir, 'sub', 'does_not_exist.c'), path.join(repoDir, 'sub', 'dangling.c'));

  // 1. Cache hit & strict invalidation (git layer)
  await test('git.readSource cache hit and immediate same-ms invalidation on edit', async () => {
    const r1 = await readSource(repoDir, 'sub/alpha.c');
    assert.ok(r1.content.includes('return x + 1;'));
    const r2 = await readSource(repoDir, 'sub/alpha.c');
    assert.equal(r2.content, r1.content);
    await writeFile(fileA, 'int alpha_fn(int x)\n{\n  return x + 99;\n}\n');
    const r3 = await readSource(repoDir, 'sub/alpha.c');
    assert.ok(r3.content.includes('return x + 99;'), `stale readSource: ${r3.content}`);
    await writeFile(fileA, 'int alpha_fn(int x)\n{\n  return x + 1;\n}\n');
    const r4 = await readSource(repoDir, 'sub/alpha.c');
    assert.ok(r4.content.includes('return x + 1;'));
  });

  await test('git.listSourceFiles, status, getShortHead, meta, history, commitDetails invalidate on git commit', async () => {
    const files1 = await listSourceFiles(repoDir);
    assert.ok(files1.includes('sub/alpha.c'));
    assert.ok(!files1.includes('sub/beta.c'));

    const head1 = await getShortHead(repoDir);
    assert.equal(head1, firstHash);

    const status1 = await repositoryStatus(repoDir);
    assert.equal(Object.keys(status1).includes('sub/alpha.c'), false);

    const meta1 = await repositoryMeta(repoDir);
    assert.equal(meta1.head, firstHash);

    const lh1 = await lineHistory(repoDir, 'sub/alpha.c', 3);
    assert.equal(lh1.length, 1);

    const fh1 = await functionHistory(repoDir, 'sub/alpha.c', 3);
    assert.ok(fh1.commits.length >= 1);

    const cd1 = await commitDetails(repoDir, firstHash);
    assert.equal(cd1.files.length >= 1, true);

    // Mutate file + add new file + commit
    await writeFile(fileA, 'int alpha_fn(int x)\n{\n  return x + 2026;\n}\n');
    const fileB = path.join(repoDir, 'sub', 'beta.c');
    await writeFile(fileB, 'int beta_fn(void) { return 7; }\n');
    git(repoDir, ['add', 'sub/alpha.c', 'sub/beta.c']);

    const statusDirty = await repositoryStatus(repoDir);
    assert.ok(statusDirty['sub/beta.c'] || Object.keys(statusDirty).some((k) => k.includes('beta.c')),
      `expected dirty beta.c in status: ${JSON.stringify(statusDirty)}`);

    git(repoDir, ['commit', '-m', 'second commit']);
    const secondHash = git(repoDir, ['rev-parse', '--short', 'HEAD']);
    assert.notEqual(secondHash, firstHash);

    const files2 = await listSourceFiles(repoDir);
    assert.ok(files2.includes('sub/beta.c'), 'listSourceFiles must include newly committed sub/beta.c');

    const head2 = await getShortHead(repoDir);
    assert.equal(head2, secondHash);

    const meta2 = await repositoryMeta(repoDir);
    assert.equal(meta2.head, secondHash);

    const lh2 = await lineHistory(repoDir, 'sub/alpha.c', 3);
    assert.equal(lh2[0].hash.startsWith(secondHash), true, `expected new commit ${secondHash}, got ${lh2[0]?.hash}`);

    const fh2 = await functionHistory(repoDir, 'sub/alpha.c', 3);
    assert.ok(fh2.commits.length >= 2, `expected >=2 commits in functionHistory, got ${fh2.commits.length}`);

    const cd2 = await commitDetails(repoDir, secondHash);
    assert.ok(cd2.files.some((f) => f.path === 'sub/beta.c'));
  });

  await test('git concurrent in-flight dedup (12 parallel calls)', async () => {
    invalidateGitCaches(repoDir);
    const [filesList, statuses, heads, contents] = await Promise.all([
      Promise.all(Array.from({ length: 12 }, () => listSourceFiles(repoDir))),
      Promise.all(Array.from({ length: 12 }, () => repositoryStatus(repoDir))),
      Promise.all(Array.from({ length: 12 }, () => getShortHead(repoDir))),
      Promise.all(Array.from({ length: 12 }, () => readSource(repoDir, 'sub/beta.c'))),
    ]);
    for (let i = 1; i < 12; i += 1) {
      assert.deepEqual(filesList[i], filesList[0]);
      assert.deepEqual(statuses[i], statuses[0]);
      assert.equal(heads[i], heads[0]);
      assert.equal(contents[i].content, contents[0].content);
    }
  });

  // 2. Kconfig cache invalidation + symlink escape + preprocessor cycle protection
  await test('kconfig parse & evaluate invalidate immediately on Kconfig edit', async () => {
    const kroot = path.join(tempBase, 'kroot');
    await mkdir(kroot, { recursive: true });
    await writeFile(path.join(kroot, 'Kconfig'), [
      'config DEMO_BOOL',
      '\tbool "demo"',
      '\tdefault y',
      '',
    ].join('\n'));
    const m1 = await parseKconfigTree(kroot, { arch: 'arm64' });
    const e1 = evaluateKconfig(m1, {});
    assert.equal(e1.values.DEMO_BOOL, 'y');

    await writeFile(path.join(kroot, 'Kconfig'), [
      'config DEMO_BOOL',
      '\tbool "demo"',
      '\tdefault n',
      'config DEMO_EXTRA',
      '\tbool "extra"',
      '\tdefault y',
      '',
    ].join('\n'));
    const m2 = await parseKconfigTree(kroot, { arch: 'arm64' });
    const e2 = evaluateKconfig(m2, {});
    assert.equal(e2.values.DEMO_BOOL, 'n');
    assert.equal(e2.values.DEMO_EXTRA, 'y');
  });

  await test('kconfig source symlink escape is blocked and cycle macros terminate safely', async () => {
    const kroot = path.join(tempBase, 'ksec');
    await mkdir(kroot, { recursive: true });
    const outsideKc = path.join(outsideDir, 'evil_Kconfig');
    await writeFile(outsideKc, 'config EVIL_LEAK\n\tbool "evil"\n\tdefault y\n');
    await symlink(outsideKc, path.join(kroot, 'link_Kconfig'));
    await writeFile(path.join(kroot, 'Kconfig'), [
      'SELF := $(SELF)',
      'A := $(B)',
      'B := $(A)',
      'BAD := $(A)',
      'source "link_Kconfig"',
      'config SAFE_SYM',
      '\tbool "safe"',
      '\tdefault y',
      '',
    ].join('\n'));
    const model = await parseKconfigTree(kroot, { arch: 'arm64' });
    assert.equal(model.symbols.has('EVIL_LEAK'), false, 'symlink escape Kconfig must NOT be sourced');
    assert.equal(model.symbols.has('SAFE_SYM'), true, 'safe symbol must still parse');
    assert.ok(model.warnings.length > 0, 'expected warning for cycle or blocked source');
  });

  await test('kconfig malformed syntax does not crash', async () => {
    const kroot = path.join(tempBase, 'kbad');
    await mkdir(kroot, { recursive: true });
    await writeFile(path.join(kroot, 'Kconfig'), 'config BROKEN\n\tbool "unclosed\n\tdepends on (FOO && \n');
    const model = await parseKconfigTree(kroot, { arch: 'arm64' });
    assert.ok(model);
  });

  // 3. FAQ cache invalidation & malformed JSON
  await test('faq cache invalidates on external JSON edit and survives malformed JSON', async () => {
    const repoId = 'wb-faq-repo';
    const content = 'int f(int x) {\n  return x;\n}\n';
    await recordFaq(repoId, {
      file: 'sub/alpha.c',
      line: 2,
      question: 'first q',
      explanation: 'first answer',
      model: 'mock',
      head: 'abc1234',
      segment: { kind: 'function', symbol: 'f', lineStart: 1, lineEnd: 3, hash: 'h1' },
      content,
    });
    const list1 = await findFaq(repoId, 'sub/alpha.c', 2, { content, head: 'abc1234' });
    assert.equal(list1.length, 1);
    assert.equal(list1[0].question, 'first q');

    const storeFile = path.join(process.env.CODE_READER_DATA_DIR, 'faq', `${repoId}.json`);
    const mutated = JSON.parse(await readFile(storeFile, 'utf8'));
    mutated.entries[0].question = 'updated externally';
    await writeFile(storeFile, JSON.stringify(mutated));
    const list2 = await findFaq(repoId, 'sub/alpha.c', 2, { content, head: 'abc1234' });
    assert.equal(list2[0].question, 'updated externally');

    await writeFile(storeFile, '{corrupt json!!!');
    const list3 = await findFaq(repoId, 'sub/alpha.c', 2, { content, head: 'abc1234' });
    assert.deepEqual(list3, []);
  });

  // 4. Docs cache invalidation & concurrent search
  await test('docs search reflects updated doc after invalidateDocsIndex and handles concurrent queries', async () => {
    const docsDir = path.join(tempBase, 'docs');
    await mkdir(docsDir, { recursive: true });
    await writeFile(path.join(docsDir, 'guide.md'), '# Guide\n\nUNICORN_ALPHA_TOKEN handles DMA rings.\n');
    await saveDocsConfig({ directories: [docsDir] });
    const d1 = await searchDocumentation({ query: 'UNICORN_ALPHA_TOKEN' });
    assert.ok(d1.hits.length >= 1);

    await writeFile(path.join(docsDir, 'guide.md'), '# Guide\n\nPHOENIX_BETA_TOKEN handles interrupts.\n');
    invalidateDocsIndex();
    const batch = await Promise.all(Array.from({ length: 8 }, () => searchDocumentation({ query: 'PHOENIX_BETA_TOKEN' })));
    for (const d of batch) assert.ok(d.hits.length >= 1);
  });

  // 5. fs-browser cache invalidation
  await test('fs-browser.listDirectories immediately reflects newly created subdirectory', async () => {
    const browseDir = path.join(tempBase, 'browse');
    await mkdir(path.join(browseDir, 'dir_one'), { recursive: true });
    const l1 = await listDirectories(browseDir);
    assert.ok(l1.entries.some((e) => e.name === 'dir_one'));
    await mkdir(path.join(browseDir, 'dir_two'), { recursive: true });
    const l2 = await listDirectories(browseDir);
    assert.ok(l2.entries.some((e) => e.name === 'dir_two'), 'listDirectories must invalidate when dir mtime changes');
  });

  // 6. compile-db cache & invalidation
  await test('compile-db handles malformed/missing cleanly and reacts to valid compile_commands.json', async () => {
    const cdbRepo = path.join(tempBase, 'cdb');
    await mkdir(cdbRepo, { recursive: true });
    await writeFile(path.join(cdbRepo, 'compile_commands.json'), JSON.stringify([
      { directory: cdbRepo, command: 'cc -c a.c', file: path.join(cdbRepo, 'a.c') },
    ]));
    const r1 = await prepareCompilationDatabase(cdbRepo, ['a.c'], 'wb-cdb-1');
    assert.equal(r1.generated, false);
    await rm(path.join(cdbRepo, 'compile_commands.json'), { force: true });
    const r2 = await prepareCompilationDatabase(cdbRepo, ['a.c'], 'wb-cdb-1');
    assert.equal(r2.generated, true);
  });

  // 7. http/json cache + gzip + 304 + readJson limits
  await test('http/json getCachedJsonEntry caches, invalidates on version change, serves gzip and 304', async () => {
    let builds = 0;
    const e1 = getCachedJsonEntry('wb:test', 'v1', () => {
      builds += 1;
      return { payload: 'x'.repeat(600) };
    });
    const e2 = getCachedJsonEntry('wb:test', 'v1', () => {
      builds += 1;
      return { payload: 'should-not-rebuild' };
    });
    assert.equal(builds, 1);
    assert.equal(e1.etag, e2.etag);

    const e3 = getCachedJsonEntry('wb:test', 'v2', () => {
      builds += 1;
      return { payload: 'y'.repeat(600) };
    });
    assert.equal(builds, 2);
    assert.notEqual(e1.etag, e3.etag);

    const r304 = mockRes();
    sendCachedJsonEntry({ headers: { 'if-none-match': e3.etag } }, r304, 200, e3);
    assert.equal(r304.statusCode, 304);
    assert.equal(r304.body().length, 0);

    const rGz = mockRes();
    sendCachedJsonEntry({ headers: { 'accept-encoding': 'gzip' } }, rGz, 200, e3);
    assert.equal(rGz.statusCode, 200);
    assert.equal(rGz.headers['content-encoding'], 'gzip');
    assert.ok(rGz.body().length < e3.raw.length);
  });

  await test('http/json readJson rejects oversized body immediately with 413 and malformed JSON with 400', async () => {
    let destroyed = false;
    const bigStream = Readable.from([Buffer.alloc(2048, 'a'), Buffer.alloc(2048, 'b')]);
    bigStream.destroy = () => { destroyed = true; Readable.prototype.destroy.call(bigStream); };
    await expectThrowsStatus(() => readJson(bigStream, 512), [413], 'oversized readJson');
    assert.equal(destroyed, true, 'oversized stream must be destroyed');

    const badStream = Readable.from([Buffer.from('{not valid json')]);
    await expectThrowsStatus(() => readJson(badStream, 512), [400], 'malformed readJson');
  });

  // 8. Security guards: path traversal, null bytes, symlinks, git flag injection, router decoding
  await test('git.readSource symlink containment (real fixture, non-vacuous) & path traversal & null bytes', async () => {
    const inside = await readSource(repoDir, 'sub/inside_link.c');
    assert.ok(inside.content.includes('alpha_fn'));
    await expectThrowsStatus(() => readSource(repoDir, 'sub/escape_link.c'), [400, 403, 404], 'symlink escape file');
    await expectThrowsStatus(() => readSource(repoDir, 'escdir/secret.c'), [400, 403, 404], 'symlink escape dir');
    await expectThrowsStatus(() => readSource(repoDir, 'sub/dangling.c'), [400, 404], 'dangling symlink');
    await expectThrowsStatus(() => readSource(repoDir, '../outside/secret.c'), [400, 403, 404], 'dot-dot traversal');
    await expectThrowsStatus(() => readSource(repoDir, '/etc/passwd'), [400, 403, 404], 'absolute path');
    await expectThrowsStatus(() => readSource(repoDir, 'sub/alpha.c\0.txt'), [400, 403, 404], 'null byte');
  });

  await test('git.readSource edge cases: empty file and binary file', async () => {
    const empty = await readSource(repoDir, 'sub/empty.c');
    assert.equal(empty.content, '');
    await expectThrowsStatus(() => readSource(repoDir, 'sub/bin.dat'), [400, 415], 'binary file');
  });

  await test('git.commitDetails rejects flag injection and invalid refs', async () => {
    for (const bad of ['--stat', '--upload-pack=id', '-n', 'HEAD;id', '../../.git/config', '']) {
      await expectThrowsStatus(() => commitDetails(repoDir, bad), [400, 404], `commitDetails(${bad})`);
    }
  });

  await test('http/static blocks traversal, prefix confusion, and disallowed extensions', async () => {
    for (const p of ['/../server.js', '/../../etc/passwd', '/../public2/a.js', '/data.env', '/index.html\0.js']) {
      await expectThrowsStatus(() => serveStatic(mockRes(), p, null), [400, 403, 404], `serveStatic(${p})`);
    }
  });

  await test('http/router converts malformed URI percent-encoding to 400 INVALID_URL', async () => {
    const dispatch = createRouter([[
      { method: 'GET', pattern: /^\/api\/items\/([^/]+)$/, handler: async () => {} },
    ]]);
    await expectThrowsStatus(
      () => dispatch({ method: 'GET' }, mockRes(), new URL('http://127.0.0.1/api/items/%E0%A4%A')),
      [400],
      'router bad URI encoding',
    );
  });

  await test('search/query rejects ReDoS, null bytes, unsupported flags, empty, and overlong queries', async () => {
    for (const bad of ['/(a+)+$/', '/([a-zA-Z]+)*/', 'foo\0bar', '/abc/g', '', 'x'.repeat(250)]) {
      await expectThrowsStatus(() => parseQuery(bad), [400], `parseQuery(${bad.slice(0, 24)})`);
    }
    const ok = parseQuery('/foo_\\w+/i');
    assert.equal(ok.mode, 'regex');
  });

  await test('search/ranking compareResults handles kind=kconfig without NaN', async () => {
    const a = { rank: 0, kind: 'kconfig', name: 'CONFIG_A', path: 'Kconfig', line: 1 };
    const b = { rank: 0, kind: 'file', name: 'a.c', path: 'a.c', line: 1 };
    const cmp = compareResults(a, b);
    assert.equal(Number.isFinite(cmp), true);
    assert.ok(cmp < 0, 'kconfig (rank 0) should sort before file (rank 1)');
  });

  await test('websearch filters SSRF hosts, handles invalid codepoints, and resists ReDoS HTML', async () => {
    const evilHtml = [
      '<a href="http://127.0.0.1/admin"><h3>Local</h3></a>',
      '<a href="http://[::ffff:127.0.0.1]/admin"><h3>Mapped</h3></a>',
      '<a href="http://[::ffff:169.254.169.254]/latest"><h3>Meta</h3></a>',
      '<a href="http://2130706433/admin"><h3>Dec</h3></a>',
      '<a href="http://0x7f000001/admin"><h3>Hex</h3></a>',
      '<a href="http://0177.0.0.1/admin"><h3>Oct</h3></a>',
      '<a href="javascript:alert(1)"><h3>JS</h3></a>',
      '<a href="https://example.com/ok"><h3>Safe &#999999999; &#xFFFFFFFF;</h3></a>',
    ].join('\n');
    const parsed = parseGoogleResults(evilHtml);
    assert.equal(parsed.length, 1, `expected only https://example.com/ok, got ${JSON.stringify(parsed)}`);
    assert.equal(parsed[0].url, 'https://example.com/ok');

    const t0 = performance.now();
    const crafted = '<a href="x" '.repeat(5000);
    parseGoogleResults(crafted);
    assert.ok(performance.now() - t0 < 500, 'parseGoogleResults took too long on crafted HTML');
  });

  await chmod(tempBase, 0o700).catch(() => {});
} finally {
  await rm(tempBase, { recursive: true, force: true });
}

console.log(`\nWHITEBOX SUMMARY: passed=${results.filter((r) => r.ok).length} failed=${failures} total=${results.length}`);
if (failures > 0) process.exit(1);
