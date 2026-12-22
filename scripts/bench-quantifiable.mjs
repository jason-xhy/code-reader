// Reproducible, honest, end-to-end quantifiable benchmark harness for code-reader.
// Usage:
//   node scripts/bench-quantifiable.mjs --save out/bench-baseline.json
//   node scripts/bench-quantifiable.mjs --compare out/bench-baseline.json --save out/bench-after.json
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function parseArgs(argv) {
  const args = { save: null, compare: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--save' && argv[i + 1]) args.save = argv[++i];
    else if (argv[i] === '--compare' && argv[i + 1]) args.compare = argv[++i];
  }
  return args;
}

function nowMs() {
  return performance.now();
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round(n, digits = 4) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

async function measureOp(name, category, fn, { warmIters = 15, unit = 'ms', meta = {} } = {}) {
  const c0 = nowMs();
  const coldResult = await fn(true);
  const coldMs = nowMs() - c0;

  const samples = [];
  let lastResult = coldResult;
  for (let i = 0; i < warmIters; i += 1) {
    const t0 = nowMs();
    lastResult = await fn(false);
    samples.push(nowMs() - t0);
  }
  const warmMs = median(samples);
  const meanWarmMs = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    name,
    category,
    unit,
    coldMs: round(coldMs, 4),
    warmMs: round(warmMs, 4),
    warmMeanMs: round(meanWarmMs, 4),
    warmIters,
    ...(coldResult && typeof coldResult === 'object' && coldResult.__meta ? coldResult.__meta : {}),
    ...(lastResult && typeof lastResult === 'object' && lastResult.__meta ? lastResult.__meta : {}),
    ...meta,
  };
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Bench User',
      GIT_AUTHOR_EMAIL: 'bench@example.com',
      GIT_COMMITTER_NAME: 'Bench User',
      GIT_COMMITTER_EMAIL: 'bench@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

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

function httpGetRaw(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method: 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function httpPostJson(port, pathname, payload) {
  const data = Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': data.length,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

function makeCFile(idx, includeTarget = false) {
  const lines = [
    `// Module ${idx} generated for benchmarking`,
    `#include <linux/kernel.h>`,
    `#include "bench_common.h"`,
    ``,
    `#define BENCH_MOD_${idx}_FLAG 1`,
    ``,
    `struct bench_ctx_${idx} {`,
    `\tint id;`,
    `\tint state;`,
    `\tunsigned long ticks;`,
    `};`,
    ``,
  ];
  for (let fn = 0; fn < 6; fn += 1) {
    lines.push(`int bench_mod_${idx}_handler_${fn}(struct bench_ctx_${idx} *ctx, int arg)`);
    lines.push(`{`);
    lines.push(`\tint total = arg + ${idx + fn};`);
    if (includeTarget && fn === 2) {
      lines.push(`\ttotal += xhci_missed_service_recover(ctx->id, total);`);
    }
    lines.push(`#if IS_ENABLED(CONFIG_BENCH_FEATURE_${idx % 8})`);
    lines.push(`\ttotal += BENCH_MOD_${idx}_FLAG;`);
    lines.push(`#else`);
    lines.push(`\ttotal -= 1;`);
    lines.push(`#endif`);
    lines.push(`\tif (total > 100)`);
    lines.push(`\t\treturn total - 10;`);
    lines.push(`\treturn total;`);
    lines.push(`}`);
    lines.push(``);
  }
  return lines.join('\n');
}

function makeBigDimCFile() {
  const lines = ['#include "bench_common.h"', ''];
  for (let i = 0; i < 120; i += 1) {
    const a = `CONFIG_BENCH_FEATURE_${i % 16}`;
    const b = `CONFIG_BENCH_SUB_${i % 12}`;
    lines.push(`#if IS_ENABLED(${a}) && (defined(${b}) || CONFIG_BENCH_LEVEL == ${(i % 4) + 1})`);
    lines.push(`static int dim_fn_${i}(void) { return ${i}; }`);
    lines.push(`#elif IS_MODULE(${a}) && !defined(${b})`);
    lines.push(`static int dim_fn_${i}(void) { return -${i}; }`);
    lines.push(`#else`);
    lines.push(`static int dim_fn_${i}(void) { return 0; }`);
    lines.push(`#endif`);
    lines.push('');
  }
  return lines.join('\n');
}

async function createFixtures() {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'cr-bench-'));
  const repoDir = path.join(baseDir, 'kernel-fixture');
  const docsDir = path.join(baseDir, 'docs-fixture');
  const fsRootDir = path.join(baseDir, 'fs-fixture');

  await mkdir(path.join(repoDir, 'drivers', 'usb', 'host'), { recursive: true });
  await mkdir(path.join(repoDir, 'drivers', 'input'), { recursive: true });
  await mkdir(path.join(repoDir, 'include', 'linux'), { recursive: true });
  await mkdir(path.join(repoDir, 'include', 'generated'), { recursive: true });
  await mkdir(path.join(repoDir, 'arch', 'arm64', 'configs'), { recursive: true });
  await mkdir(path.join(repoDir, 'arch', 'arm64', 'include'), { recursive: true });
  await mkdir(path.join(repoDir, 'kernel'), { recursive: true });
  await mkdir(docsDir, { recursive: true });
  await mkdir(fsRootDir, { recursive: true });

  // Header & main target C file
  await writeFile(path.join(repoDir, 'include', 'linux', 'kconfig.h'), '#ifndef __LINUX_KCONFIG_H\n#define __LINUX_KCONFIG_H\n#include <generated/autoconf.h>\n#endif\n');
  await writeFile(path.join(repoDir, 'include', 'bench_common.h'), '#pragma once\nint xhci_missed_service_recover(int id, int count);\n');
  await writeFile(path.join(repoDir, 'Makefile'), 'VERSION = 6\nPATCHLEVEL = 6\nSUBLEVEL = 103\nEXTRAVERSION =\n');

  const xhciLines = [
    '#include "bench_common.h"',
    '',
    'int xhci_missed_service_recover(int id, int count)',
    '{',
    '\tint status = id;',
    '\tfor (int i = 0; i < count; i++) {',
    '\t\tstatus += i;',
    '\t}',
    '#ifdef CONFIG_BENCH_FEATURE_0',
    '\tstatus *= 2;',
    '#endif',
    '\treturn status;',
    '}',
    '',
    'void xhci_handle_event_loop(int ring_id)',
    '{',
    '\t(void)xhci_missed_service_recover(ring_id, 4);',
    '}',
    '',
  ];
  await writeFile(path.join(repoDir, 'drivers', 'usb', 'host', 'xhci-ring.c'), xhciLines.join('\n'));
  await writeFile(path.join(repoDir, 'drivers', 'usb', 'host', 'dim-stress.c'), makeBigDimCFile());

  for (let i = 0; i < 60; i += 1) {
    const dir = i % 2 === 0 ? 'drivers/usb/host' : 'drivers/input';
    await writeFile(path.join(repoDir, dir, `mod_${i}.c`), makeCFile(i, i % 5 === 0));
  }

  // Kconfig tree + defconfig
  const rootKconfig = [
    'mainmenu "Bench Kernel Configuration"',
    'source "arch/arm64/Kconfig"',
    'source "drivers/usb/host/Kconfig"',
    'source "drivers/input/Kconfig"',
    '',
  ].join('\n');
  const armKconfig = [
    'config ARM64',
    '\tbool "ARM64"',
    '\tdefault y',
    '',
    'config MODULES',
    '\tbool "Enable loadable module support"',
    '\tdefault y',
    '',
    'config BENCH_LEVEL',
    '\tint "Bench level"',
    '\tdefault 2',
    '\trange 1 4',
    '',
    'choice',
    '\tprompt "Scheduler mode"',
    '\tdefault BENCH_SCHED_PREEMPT',
    'config BENCH_SCHED_NONE',
    '\tbool "None"',
    'config BENCH_SCHED_PREEMPT',
    '\tbool "Preempt"',
    'endchoice',
    '',
  ].join('\n');
  const usbKconfigLines = ['menu "USB Bench"'];
  const inputKconfigLines = ['menu "Input Bench"'];
  const defconfigLines = ['CONFIG_ARM64=y', 'CONFIG_MODULES=y', 'CONFIG_BENCH_LEVEL=3'];
  for (let i = 0; i < 120; i += 1) {
    const lines = i % 2 === 0 ? usbKconfigLines : inputKconfigLines;
    lines.push(`config BENCH_FEATURE_${i}`);
    lines.push(`\ttristate "Bench feature ${i}"`);
    if (i > 0) lines.push(`\tdepends on ARM64 && BENCH_FEATURE_${Math.max(0, i - 1)}`);
    lines.push(`\tdefault ${i % 3 === 0 ? 'y' : 'm'}`);
    if (i % 4 === 0) lines.push(`\tselect BENCH_HELPER_${i % 16}`);
    lines.push('');
    if (i < 16) {
      lines.push(`config BENCH_HELPER_${i}`);
      lines.push(`\tbool "Bench helper ${i}"`);
      lines.push('');
    }
    if (i < 24) {
      lines.push(`config BENCH_SUB_${i}`);
      lines.push(`\tbool "Bench sub ${i}"`);
      lines.push(`\tdefault y`);
      lines.push('');
    }
    if (i % 5 === 0) defconfigLines.push(`CONFIG_BENCH_FEATURE_${i}=y`);
    else if (i % 7 === 0) defconfigLines.push(`# CONFIG_BENCH_FEATURE_${i} is not set`);
  }
  usbKconfigLines.push('endmenu', '');
  inputKconfigLines.push('endmenu', '');
  await writeFile(path.join(repoDir, 'Kconfig'), rootKconfig);
  await writeFile(path.join(repoDir, 'arch', 'arm64', 'Kconfig'), armKconfig);
  await writeFile(path.join(repoDir, 'drivers', 'usb', 'host', 'Kconfig'), usbKconfigLines.join('\n'));
  await writeFile(path.join(repoDir, 'drivers', 'input', 'Kconfig'), inputKconfigLines.join('\n'));
  await writeFile(path.join(repoDir, 'arch', 'arm64', 'configs', 'bench_defconfig'), `${defconfigLines.join('\n')}\n`);

  const configLines = defconfigLines.slice();
  for (let i = 0; i < 120; i += 1) {
    configLines.push(`CONFIG_BENCH_FEATURE_${i}=${i % 3 === 0 ? 'y' : 'm'}`);
  }
  await writeFile(path.join(repoDir, '.config'), `${configLines.join('\n')}\n`);
  await writeFile(path.join(repoDir, 'include', 'generated', 'autoconf.h'), '#define CONFIG_BENCH_FEATURE_0 1\n#define CONFIG_BENCH_FEATURE_1_MODULE 1\n#define CONFIG_BENCH_LEVEL 3\n');

  // Docs fixture (30 markdown docs with rich sections)
  for (let i = 0; i < 30; i += 1) {
    const sections = [];
    for (let s = 0; s < 6; s += 1) {
      sections.push(
        `## Section ${s} xHCI Missed Service Recovery (${i})`,
        `This technical note documents isochronous transfer ring handling, ESIT interval scheduling, and COMP_MISSED_SERVICE_ERROR recovery path step ${i}-${s} in the kernel USB host controller driver. Checking doorbell rings, dequeue pointers, and TRB cycle bits prevents DMA stalls during high throughput bursts.`,
        '',
      );
    }
    await writeFile(path.join(docsDir, `xhci-note-${i}.md`), sections.join('\n'));
  }

  // FS-Browser fixture (80 subdirs, half are git repos)
  for (let i = 0; i < 80; i += 1) {
    const d = path.join(fsRootDir, `project-${String(i).padStart(3, '0')}`);
    await mkdir(i % 2 === 0 ? path.join(d, '.git') : d, { recursive: true });
  }

  // Init git repo & create 3 commits so blame/history are realistic
  // git < 2.28 没有 `init -b`，用 symbolic-ref 指定初始分支（对空仓库同样有效）。
  git(repoDir, ['init', '-q']);
  git(repoDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-q', '-m', 'Initial bench fixture']);
  const head1 = git(repoDir, ['rev-parse', '--short', 'HEAD']);

  await writeFile(
    path.join(repoDir, 'drivers', 'usb', 'host', 'xhci-ring.c'),
    xhciLines.join('\n').replace('\t\tstatus += i;', '\t\tstatus += i + 1;'),
  );
  git(repoDir, ['add', 'drivers/usb/host/xhci-ring.c']);
  git(repoDir, ['commit', '-q', '-m', 'Fix missed service accumulator']);

  await writeFile(
    path.join(repoDir, 'drivers', 'usb', 'host', 'xhci-ring.c'),
    xhciLines.join('\n').replace('\t\tstatus += i;', '\t\tstatus += i + 2;'),
  );
  git(repoDir, ['add', 'drivers/usb/host/xhci-ring.c']);
  git(repoDir, ['commit', '-q', '-m', 'Tune missed service delta']);
  const head = git(repoDir, ['rev-parse', '--short', 'HEAD']);

  // Leave one uncommitted tracked modification for realistic status output
  await writeFile(path.join(repoDir, 'drivers', 'input', 'mod_1.c'), `${makeCFile(1, false)}\n// dirty\n`);

  // Prepare FAQ store entries in repo's .data/faq using unique bench ID
  const benchRepoId = 'bench-fixture-0001';
  const faqDir = path.join(REPO_ROOT, '.data', 'faq');
  await mkdir(faqDir, { recursive: true });
  const faqPath = path.join(faqDir, `${benchRepoId}.json`);
  const faqEntries = [];
  for (let i = 0; i < 200; i += 1) {
    faqEntries.push({
      id: `bench-faq-${i}`,
      file: i === 150 ? 'drivers/usb/host/xhci-ring.c' : `drivers/usb/host/mod_${i % 60}.c`,
      line: 5,
      lineStart: 3,
      lineEnd: 13,
      symbol: i === 150 ? 'xhci_missed_service_recover' : `bench_mod_${i % 60}_handler_0`,
      kind: 'function',
      question: `How does entry ${i} work?`,
      overview: `Overview for benchmark entry ${i}`,
      details: `Detailed explanation `.repeat(10),
      summary: `Summary ${i}`,
      specifications: [],
      evidence: [],
      nextSteps: [],
      animation: null,
      model: 'bench',
      head: i === 150 ? head : head1,
      contentHash: '',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  }
  await writeFile(faqPath, JSON.stringify({ entries: faqEntries }, null, 2));

  // Save docs config temporarily? No — we pass repositoryRoot or save via API? Better:
  // place docs inside repoDir/Documentation so we never clobber user's .data/docs-config.json!
  const repoDocsDir = path.join(repoDir, 'Documentation');
  await mkdir(repoDocsDir, { recursive: true });
  for (let i = 0; i < 30; i += 1) {
    const content = await readFile(path.join(docsDir, `xhci-note-${i}.md`), 'utf8');
    await writeFile(path.join(repoDocsDir, `xhci-note-${i}.md`), content);
  }

  return {
    baseDir,
    repoDir,
    repoDocsDir,
    fsRootDir,
    benchRepoId,
    head,
    faqPath,
    dimValues: Object.fromEntries([
      ...Array.from({ length: 16 }, (_, i) => [`BENCH_FEATURE_${i}`, i % 3 === 0 ? 'y' : i % 3 === 1 ? 'm' : 'n']),
      ...Array.from({ length: 12 }, (_, i) => [`BENCH_SUB_${i}`, i % 2 === 0 ? 'y' : 'n']),
      ['BENCH_LEVEL', '3'],
    ]),
  };
}

async function waitForServer(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await httpGetRaw(port, '/');
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for server on port ${port}`);
}

function formatTable(baseline, after) {
  const baseMap = new Map(baseline.metrics.map((m) => [m.name, m]));
  const rows = [
    '| Subsystem / Metric | Base Cold (ms) | Base Warm (ms) | After Cold (ms) | After Warm (ms) | Warm Speedup | Payload / Notes |',
    '|---|---:|---:|---:|---:|---:|---|',
  ];
  const speedups = [];
  for (const m of after.metrics) {
    const b = baseMap.get(m.name);
    if (!b) continue;
    const speedup = b.warmMs / Math.max(m.warmMs, 0.0001);
    speedups.push({ name: m.name, speedup });
    const note = m.wireBytes !== undefined
      ? `wire=${m.wireBytes}B (base=${b.wireBytes ?? '?'}B)${m.encoding ? ` ${m.encoding}` : ''}${m.status ? ` HTTP ${m.status}` : ''}`
      : (m.note || '');
    rows.push(
      `| ${m.name} | ${b.coldMs.toFixed(3)} | ${b.warmMs.toFixed(3)} | ${m.coldMs.toFixed(3)} | ${m.warmMs.toFixed(3)} | **${speedup.toFixed(1)}x** | ${note} |`,
    );
  }
  const minSpeedup = speedups.length ? Math.min(...speedups.map((s) => s.speedup)) : 0;
  const ge100 = speedups.filter((s) => s.speedup >= 100).length;
  rows.push('');
  rows.push(`Summary: ${ge100}/${speedups.length} metrics >= 100x warm speedup (min: ${minSpeedup.toFixed(1)}x).`);
  return rows.join('\n');
}

async function runBenchmarks(fixtures) {
  const metrics = [];
  const repository = { id: fixtures.benchRepoId, root: fixtures.repoDir, source: 'local' };

  const gitMod = await import(pathToFileURL(path.join(REPO_ROOT, 'src/git.js')).href);
  const symMod = await import(pathToFileURL(path.join(REPO_ROOT, 'src/symbol-search.js')).href);
  const searchSvc = await import(pathToFileURL(path.join(REPO_ROOT, 'src/search/service.js')).href);
  const searchIdx = await import(pathToFileURL(path.join(REPO_ROOT, 'src/search/index.js')).href);
  const kconfigMod = await import(pathToFileURL(path.join(REPO_ROOT, 'src/kconfig.js')).href);
  const kcParser = await import(pathToFileURL(path.join(REPO_ROOT, 'src/kconfig/parser.js')).href);
  const kcEval = await import(pathToFileURL(path.join(REPO_ROOT, 'src/kconfig/evaluate.js')).href);
  const compileDbMod = await import(pathToFileURL(path.join(REPO_ROOT, 'src/compile-db.js')).href);
  const docsMod = await import(pathToFileURL(path.join(REPO_ROOT, 'src/docs.js')).href);
  const faqMod = await import(pathToFileURL(path.join(REPO_ROOT, 'src/faq.js')).href);
  const fsBrowserMod = await import(pathToFileURL(path.join(REPO_ROOT, 'src/fs-browser.js')).href);
  const configDimMod = await import(pathToFileURL(path.join(REPO_ROOT, 'public/features/config-dim.js')).href);

  // --- 1. Git layer ---
  metrics.push(await measureOp('git.listSourceFiles', 'git', async () => {
    const files = await gitMod.listSourceFiles(fixtures.repoDir);
    return { __meta: { note: `${files.length} files` } };
  }, { warmIters: 20 }));

  metrics.push(await measureOp('git.repositoryStatus', 'git', async () => {
    const st = await gitMod.repositoryStatus(fixtures.repoDir);
    return { __meta: { note: `${Object.keys(st).length} dirty` } };
  }, { warmIters: 20 }));

  metrics.push(await measureOp('git.readSource', 'git', async () => {
    const src = await gitMod.readSource(fixtures.repoDir, 'drivers/usb/host/xhci-ring.c');
    return { __meta: { note: `${src.lines} lines` } };
  }, { warmIters: 25 }));

  metrics.push(await measureOp('git.lineHistory (blame)', 'git', async () => {
    const h = await gitMod.lineHistory(fixtures.repoDir, 'drivers/usb/host/xhci-ring.c', 7);
    return { __meta: { note: `${h.length} commit` } };
  }, { warmIters: 15 }));

  metrics.push(await measureOp('git.functionHistory (blame+log)', 'git', async () => {
    const h = await gitMod.functionHistory(fixtures.repoDir, 'drivers/usb/host/xhci-ring.c', 7);
    return { __meta: { note: `${h.commits.length} commits` } };
  }, { warmIters: 15 }));

  metrics.push(await measureOp('git.repositoryMeta', 'git', async () => {
    const m = await gitMod.repositoryMeta(fixtures.repoDir);
    return { __meta: { note: `${m.branch}@${m.head}` } };
  }, { warmIters: 15 }));

  metrics.push(await measureOp('git.commitDetails', 'git', async () => {
    const c = await gitMod.commitDetails(fixtures.repoDir, fixtures.head);
    return { __meta: { note: `${c.files.length} file` } };
  }, { warmIters: 15 }));

  // --- 2. Search & Symbol Search ---
  metrics.push(await measureOp('symbol.searchDefinitions', 'search', async () => {
    const res = await symMod.searchDefinitionsForIdentifier({
      root: fixtures.repoDir,
      identifier: 'xhci_missed_service_recover',
      filePath: 'drivers/usb/host/mod_0.c',
    });
    return { __meta: { note: `${res.length} def` } };
  }, { warmIters: 15 }));

  metrics.push(await measureOp('symbol.searchReferences', 'search', async () => {
    const res = await symMod.searchSymbolReferences({
      root: fixtures.repoDir,
      filePath: 'drivers/usb/host/xhci-ring.c',
      line: 3,
      character: 5,
    });
    return { __meta: { note: `${res.length} refs` } };
  }, { warmIters: 15 }));

  // Ensure search index builds before measuring warm searchWorkspace
  await searchSvc.searchWorkspace(repository, 'xhci_missed');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && searchIdx.searchIndexStatus(repository).status === 'building') {
    await new Promise((r) => setTimeout(r, 30));
  }
  metrics.push(await measureOp('search.searchWorkspace (fuzzy)', 'search', async () => {
    const res = await searchSvc.searchWorkspace(repository, 'xhci_missed');
    return { __meta: { note: `${res.counts.functions} fn / ${res.counts.files} files` } };
  }, { warmIters: 25 }));

  // --- 3. Kconfig & .config Dim Evaluator ---
  const configText = await readFile(path.join(fixtures.repoDir, '.config'), 'utf8');
  metrics.push(await measureOp('kconfig.parseConfigContent', 'kconfig', async () => {
    const vals = kconfigMod.parseConfigContent(configText);
    return { __meta: { note: `${Object.keys(vals).length} syms` } };
  }, { warmIters: 30 }));

  metrics.push(await measureOp('kconfig.parseAndEvaluateTree', 'kconfig', async () => {
    const model = await kcParser.parseKconfigTree(fixtures.repoDir, { arch: 'arm64' });
    await kcEval.readUserValues(path.join(fixtures.repoDir, 'arch', 'arm64', 'configs', 'bench_defconfig'), model, model.warnings);
    const out = kcEval.evaluateKconfig(model);
    return { __meta: { note: `${Object.keys(out.values).length} syms` } };
  }, { warmIters: 10 }));

  const dimContent = await readFile(path.join(fixtures.repoDir, 'drivers', 'usb', 'host', 'dim-stress.c'), 'utf8');
  metrics.push(await measureOp('kconfig.computeInactiveRanges (dim)', 'kconfig', async () => {
    const ranges = configDimMod.computeInactiveRanges(dimContent, fixtures.dimValues);
    return { __meta: { note: `${ranges.length} ranges` } };
  }, { warmIters: 25 }));

  // --- 4. Compile DB ---
  const sourceFiles = await gitMod.listSourceFiles(fixtures.repoDir);
  await compileDbMod.clearCompilationDatabase(fixtures.benchRepoId);
  metrics.push(await measureOp('compileDb.prepareCompilationDatabase', 'compile-db', async () => {
    const out = await compileDbMod.prepareCompilationDatabase(fixtures.repoDir, sourceFiles, fixtures.benchRepoId, { arch: 'arm64' });
    return { __meta: { note: `generated=${out.generated}` } };
  }, { warmIters: 20 }));

  // --- 5. Docs / FAQ / FS-Browser ---
  metrics.push(await measureOp('docs.searchDocumentation', 'docs', async () => {
    const res = await docsMod.searchDocumentation({
      repositoryRoot: fixtures.repoDir,
      query: 'xHCI Missed Service Error ESIT Isochronous recovery TRB',
      sourceQuery: 'xhci-ring.c COMP_MISSED_SERVICE_ERROR',
    });
    return { __meta: { note: `${res.hits.length} hits / ${res.stats.chunks} chunks` } };
  }, { warmIters: 15 }));

  const xhciContent = await readFile(path.join(fixtures.repoDir, 'drivers', 'usb', 'host', 'xhci-ring.c'), 'utf8');
  metrics.push(await measureOp('faq.findFaq', 'faq', async () => {
    const entries = await faqMod.findFaq(fixtures.benchRepoId, 'drivers/usb/host/xhci-ring.c', 5, {
      content: xhciContent,
      head: fixtures.head,
    });
    return { __meta: { note: `${entries.length} entries` } };
  }, { warmIters: 25 }));

  metrics.push(await measureOp('fsBrowser.listDirectories', 'fs-browser', async () => {
    const res = await fsBrowserMod.listDirectories(fixtures.fsRootDir);
    return { __meta: { note: `${res.entries.length} dirs` } };
  }, { warmIters: 15 }));

  // Clean up search index written during in-process run so repo .data stays clean
  await searchIdx.invalidateSearchIndex(repository, { dropCache: true }).catch(() => {});

  // --- 6. HTTP Static Asset & API endpoints (spawned real server.js) ---
  const port = await getFreePort();
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server.js')], {
    cwd: REPO_ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitForServer(port);
    const openRes = await httpPostJson(port, '/api/repositories/open-local', {
      path: fixtures.repoDir,
      activate: false,
    });
    if (openRes.status !== 200) throw new Error(`open-local failed: ${openRes.status} ${openRes.body.toString()}`);
    const opened = JSON.parse(openRes.body.toString('utf8'));
    const repoId = opened.repository.id;

    // Static asset (large bundle) with gzip accepted
    metrics.push(await measureOp('http.static (/vendor/cm6/editor.bundle.js)', 'http', async () => {
      const res = await httpGetRaw(port, '/vendor/cm6/editor.bundle.js', { 'accept-encoding': 'gzip' });
      return {
        __meta: {
          wireBytes: res.body.length,
          encoding: res.headers['content-encoding'] || 'identity',
          status: res.status,
        },
      };
    }, { warmIters: 25 }));

    // Static asset ETag / 304 check (baseline returns 200 full body if no ETag support)
    let savedEtag = null;
    metrics.push(await measureOp('http.static.conditional (/app.js)', 'http', async (cold) => {
      const headers = { 'accept-encoding': 'gzip' };
      if (!cold && savedEtag) headers['if-none-match'] = savedEtag;
      const res = await httpGetRaw(port, '/app.js', headers);
      if (res.headers.etag) savedEtag = res.headers.etag;
      return {
        __meta: {
          wireBytes: res.body.length,
          encoding: res.headers['content-encoding'] || 'identity',
          status: res.status,
        },
      };
    }, { warmIters: 25 }));

    // API tree
    metrics.push(await measureOp('http.api (/tree)', 'http', async () => {
      const res = await httpGetRaw(port, `/api/repositories/${repoId}/tree`, { 'accept-encoding': 'gzip' });
      return {
        __meta: {
          wireBytes: res.body.length,
          encoding: res.headers['content-encoding'] || 'identity',
          status: res.status,
        },
      };
    }, { warmIters: 25 }));

    // API file
    metrics.push(await measureOp('http.api (/file)', 'http', async () => {
      const res = await httpGetRaw(port, `/api/repositories/${repoId}/file?path=drivers/usb/host/xhci-ring.c`, { 'accept-encoding': 'gzip' });
      return {
        __meta: {
          wireBytes: res.body.length,
          encoding: res.headers['content-encoding'] || 'identity',
          status: res.status,
        },
      };
    }, { warmIters: 25 }));

    // API search
    await httpGetRaw(port, `/api/repositories/${repoId}/search?q=xhci_missed`, { 'accept-encoding': 'gzip' });
    await new Promise((r) => setTimeout(r, 150));
    metrics.push(await measureOp('http.api (/search)', 'http', async () => {
      const res = await httpGetRaw(port, `/api/repositories/${repoId}/search?q=xhci_missed`, { 'accept-encoding': 'gzip' });
      return {
        __meta: {
          wireBytes: res.body.length,
          encoding: res.headers['content-encoding'] || 'identity',
          status: res.status,
        },
      };
    }, { warmIters: 25 }));
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); r(); }, 1500);
      child.once('exit', () => { clearTimeout(t); r(); });
    });
  }

  return {
    timestamp: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    metrics,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const fixtures = await createFixtures();
  try {
    const result = await runBenchmarks(fixtures);
    if (args.save) {
      const outPath = path.resolve(REPO_ROOT, args.save);
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`);
    }
    if (args.compare) {
      const basePath = path.resolve(REPO_ROOT, args.compare);
      const baseline = JSON.parse(await readFile(basePath, 'utf8'));
      console.log(formatTable(baseline, result));
    } else {
      console.log('| Subsystem / Metric | Cold (ms) | Warm Median (ms) | Warm Mean (ms) | Notes |');
      console.log('|---|---:|---:|---:|---|');
      for (const m of result.metrics) {
        const note = m.wireBytes !== undefined
          ? `wire=${m.wireBytes}B${m.encoding ? ` ${m.encoding}` : ''}${m.status ? ` HTTP ${m.status}` : ''}`
          : (m.note || '');
        console.log(`| ${m.name} | ${m.coldMs.toFixed(3)} | ${m.warmMs.toFixed(3)} | ${m.warmMeanMs.toFixed(3)} | ${note} |`);
      }
    }
  } finally {
    // Clean up temporary fixture and bench artifacts in .data
    await rm(fixtures.baseDir, { recursive: true, force: true }).catch(() => {});
    await rm(fixtures.faqPath, { force: true }).catch(() => {});
    await rm(path.join(REPO_ROOT, '.data', 'lsp', fixtures.benchRepoId), { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
