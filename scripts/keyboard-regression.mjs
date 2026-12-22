// Self-contained Chrome/CDP keyboard regression. No user workspace or LSP required.
// RUN_EXISTING_BROWSER=1 also runs browser-check.mjs against the same isolated server.
// Browser profiles and application data live outside the fixture Git repository.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { WebSocket } from "ws";

// Chrome 路径：CHROME_BIN 优先；否则 macOS 的 app 包，其次 PATH 里的 google-chrome。
const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chromeBin =
  process.env.CHROME_BIN || (existsSync(macChrome) ? macChrome : "google-chrome");

// 端口必须由本次运行独占：写死端口时，上一次被 kill 掉的运行留下的 Chrome/
// 服务仍占着端口，新起的进程静默死掉，脚本却连到旧实例上（Page.navigate
// 永远等不到应答）。统一用临时端口，可用 CDP_PORT / PORT 覆盖。
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
const debugPort = process.env.CDP_PORT ? Number(process.env.CDP_PORT) : await freePort();
const serverPort = process.env.PORT ? Number(process.env.PORT) : await freePort();
const sandbox = mkdtempSync(path.join(os.tmpdir(), "cr-keys-"));
const root = path.join(sandbox, "repo");
mkdirSync(root);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base = `http://127.0.0.1:${serverPort}`;
let chrome, socket;
// git < 2.28 没有 `init -b`，用 symbolic-ref 指定初始分支（对空仓库同样有效）。
execFileSync("git", ["init", root]);
execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: root });
for (const name of ["a.js", "b.js", "c.js", "example.js", "extra.js"])
  writeFileSync(
    path.join(root, name),
    `function reader_${name.replace(/\.js$/, "")}() {\n` +
      Array.from({ length: 100 }, (_, i) => `  const value${i} = ${i};`).join("\n") +
      "\n  return value0;\n}\n",
  );
mkdirSync(path.join(root, "src"));
// sample.c 开头的 demo_main 占 1..17 行（第 10 行在它里面），后面才是 300 个
// demo_N。这样第 10 行落在同一个函数体里，多提交改了函数体内的不同行，
// 函数提交历史才会有多行（browser-check 的容器级 j/k、提交详情都依赖这点）。
writeFileSync(
  path.join(root, "src", "sample.c"),
  [
    "int demo_main(void)",
    "{",
    "  int total = 0;",
    ...Array.from({ length: 12 }, (_, i) => `  total += ${i};`),
    "  return total;",
    "}",
    "",
    ...Array.from(
      { length: 300 },
      (_, i) => `int demo_${i}(void) {\n  return ${i};\n}\n`,
    ),
  ].join("\n"),
);
mkdirSync(path.join(root, "drivers", "usb"), {recursive:true});
writeFileSync(path.join(root, "drivers", "usb", "xhci.c"), "int controller;\n");
writeFileSync(path.join(root, "src", "xhci.c"), "int duplicate;\n");
// browser-check 的阅读路径用例会 openFile('Makefile', 5)：fixture 里有这个文件，
// 阅读路径才会有第二条记录（否则「Ctrl+Alt+R 列表」拿不到 ≥2 行）。
writeFileSync(
  path.join(root, "Makefile"),
  "all:\n\t@echo fixture\n\ncheck:\n\t@echo ok\n\nclean:\n\t@true\n",
);
const commit = (message) =>
  execFileSync("git", [
    "-C",
    root,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-a",
    "-m",
    message,
  ]);
execFileSync("git", ["-C", root, "add", "."]);
commit("fixture");
// 后两个提交改 demo_main 函数体内的不同行（第 10、11 行），再加两处其它文件，
// 让函数提交历史有三条记录，同时提交详情里的 diff 依旧很小。
const samplePath = path.join(root, "src", "sample.c");
writeFileSync(
  samplePath,
  readFileSync(samplePath, "utf8").replace("  total += 6;", "  total += 6; /* step 2 */"),
);
writeFileSync(
  path.join(root, "a.js"),
  readFileSync(path.join(root, "a.js"), "utf8").replace("const value0 = 0;", "const value0 = 10;"),
);
commit("fixture: step 2");
writeFileSync(
  samplePath,
  readFileSync(samplePath, "utf8").replace("  total += 7;", "  total += 7; /* step 3 */"),
);
writeFileSync(
  path.join(root, "example.js"),
  readFileSync(path.join(root, "example.js"), "utf8").replace("const value1 = 1;", "const value1 = 11;"),
);
commit("fixture: step 3");
writeFileSync(
  path.join(sandbox, "profile.json"),
  JSON.stringify({
    options: { number: true, relativenumber: false, cursorline: true },
  }),
);
const server = spawn(process.execPath, ["server.js"], {
  env: {
    ...process.env,
    PORT: String(serverPort),
    CODE_READER_NVIM: "/bin/cat",
    CODE_READER_PROFILE_JSON: path.join(sandbox, "profile.json"),
    CODE_READER_DATA_DIR: path.join(sandbox, "data"),
  },
  stdio: "ignore",
});
let failures = 0;
try {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + "/api/workspace")).ok) break;
    } catch {}
    await sleep(100);
  }
  const response = await fetch(base + "/api/repositories/open-local", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: root }),
  });
  assert(response.ok);
  chrome = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${sandbox}/chrome`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let chromeExit = null;
  chrome.once("exit", (code, signal) => {
    chromeExit = `code=${code} signal=${signal}`;
  });
  let target;
  for (let i = 0; i < 100; i++) {
    if (chromeExit) throw new Error(`Chrome 启动后立即退出（${chromeExit}）`);
    try {
      target = await (
        await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, {
          method: "PUT",
        })
      ).json();
      if (target?.webSocketDebuggerUrl) break;
      target = undefined;
    } catch {}
    await sleep(100);
  }
  if (!target?.webSocketDebuggerUrl)
    throw new Error(
      `无法在 ${chromeBin} 的调试端口 ${debugPort} 上创建页面（端口可能被其它浏览器占用，可用 CDP_PORT 换端口）`,
    );
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => socket.once("open", r));
  let id = 0;
  const pending = new Map();
  socket.on("message", (raw) => {
    const m = JSON.parse(raw);
    const entry = pending.get(m.id);
    if (!entry) return;
    pending.delete(m.id);
    if (m.error) entry.reject(new Error(`${entry.method} 失败：${m.error.message}`));
    else entry.resolve(m.result);
  });
  // CDP 命令一律带超时：否则一个没应答的导航/求值会让整个脚本无限挂住。
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const commandId = ++id;
      const timer = setTimeout(() => {
        pending.delete(commandId);
        reject(new Error(`CDP 命令超时（30s）：${method}`));
      }, 30_000);
      pending.set(commandId, {
        method,
        reject,
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
      });
      socket.send(JSON.stringify({ id: commandId, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  const wait = async (expression) => {
    for (let i = 0; i < 150; i++) {
      if (await evaluate(expression)) return;
      await sleep(50);
    }
    throw Error("Timeout " + expression);
  };
  const key = async (key, code, modifiers = 0) => {
    await send("Input.dispatchKeyEvent", {
      type: "keyDown",
      windowsVirtualKeyCode: ({Enter:13, Escape:27, ArrowUp:38, ArrowDown:40, Tab:9})[key],
      key,
      code,
      modifiers,
    });
    await send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      modifiers,
    });
  };
  const cursor = () => evaluate("window.__ts.snapshot().editor.cursor");
  await send("Page.navigate", { url: base });
  await wait("Boolean(window.__ts?.snapshot().fileCount)");
  await evaluate("window.__ts.openFile('a.js', 10)");

  // Deterministic reference results; all navigation still uses the real gr route.
  await evaluate(
    `(() => {const original=window.fetch; window.fetch=async (...args)=>{if(String(args[0]).endsWith('/lsp/references')) {await new Promise(r=>setTimeout(r,80));return new Response(JSON.stringify({locations:[1,2,3].map(line=>({path:'a.js',line,character:0}))}),{headers:{'content-type':'application/json'}});} return original(...args);}; document.querySelector('#explanation-content').classList.remove('empty-insight'); document.querySelector('#explanation-content').innerHTML='<div style="height:5000px">explanation</div>';})()`,
  );
  const test = async (name, fn) => {
    try {
      await fn();
      console.log("PASS", name);
    } catch (e) {
      failures++;
      console.error("FAIL", name, e.message);
    }
  };
  const reset = async () => {
    await evaluate(
      "window.__crPanels.hideAll(); document.querySelector('#quickpick').hidden=true",
    );
    await evaluate("window.__ts.openFile('a.js', 10)");
  };
  for (const panel of ["B", "I", "R"])
    for (let repeat = 0; repeat < 2; repeat++)
      await test(`${panel} open ${repeat + 1}: j/k and Escape`, async () => {
        await reset();
        const before = await cursor();
        if (panel === "R") {
          await key("g", "KeyG");
          await key("r", "KeyR");
          await wait("!document.querySelector('#quickpick').hidden");
        } else await key(panel.toLowerCase(), "Key" + panel, 3);
        const read = () =>
          evaluate(
            panel === "B"
              ? "document.querySelector('#file-tree .key-focus')?.dataset.path"
              : panel === "I"
                ? "document.querySelector('#explanation-content').scrollTop"
                : "[...document.querySelectorAll('.quickpick-row')].findIndex(r=>r.classList.contains('active'))",
          );
        const first = await read();
        await key("j", "KeyJ");
        assert.notDeepEqual(await read(), first);
        assert.deepEqual(await cursor(), before);
        await key("k", "KeyK");
        assert.deepEqual(await read(), first);
        assert.deepEqual(await cursor(), before);
        await key("Escape", "Escape");
        await sleep(180);
        await key("j", "KeyJ");
        assert.notDeepEqual(await cursor(), before);
      });
  await test("first tree open while rows are loading owns j/k immediately", async () => {
    await reset();
    const before = await cursor();
    await evaluate(
      "window.__savedTree = [...document.querySelector('#file-tree').childNodes]; document.querySelector('#file-tree').replaceChildren()",
    );
    try {
      await key("b", "KeyB", 3);
      await key("j", "KeyJ");
      assert.deepEqual(await cursor(), before);
    } finally {
      await evaluate(
        "document.querySelector('#file-tree').replaceChildren(...window.__savedTree)",
      );
    }
    await sleep(200);
    assert.equal(await evaluate("document.activeElement.id"), "file-tree");
    await key("Escape", "Escape");
  });
  await test("empty tree Escape restores code immediately and after retries", async () => {
    await reset();
    const before = await cursor();
    await evaluate(
      "window.__savedTree=[...document.querySelector('#file-tree').childNodes]; document.querySelector('#file-tree').replaceChildren()",
    );
    try {
      await key("b", "KeyB", 3);
      await key("Escape", "Escape");
      await sleep(300);
      await key("j", "KeyJ");
      assert.notDeepEqual(await cursor(), before);
    } finally {
      await evaluate(
        "document.querySelector('#file-tree').replaceChildren(...window.__savedTree)",
      );
    }
  });
  for (const panel of ["B", "I", "R"])
    await test(`${panel} retains focus across delayed source and preview loading`, async () => {
      await reset();
      await evaluate(
        `(() => {const original=window.fetch; window.fetch=async(...args)=>{if(String(args[0]).includes('/file?')) await new Promise(r=>setTimeout(r,350)); return original(...args);}; window.__loading=window.__ts.openFile('b.js',10);})()`,
      );
      if (panel === "R") {
        await key("g", "KeyG");
        await key("r", "KeyR");
        await wait("!document.querySelector('#quickpick').hidden");
      } else await key(panel.toLowerCase(), "Key" + panel, 3);
      await evaluate("window.__loading");
      await sleep(800);
      assert.equal(
        await evaluate(
          panel === "B"
            ? "document.activeElement.id === 'file-tree'"
            : panel === "I"
              ? "Boolean(document.activeElement.closest('.insights'))"
              : "document.activeElement.id === 'quickpick'",
        ),
        true,
      );
      const before = await cursor();
      await key("j", "KeyJ");
      assert.deepEqual(await cursor(), before);
      await key("Escape", "Escape");
    });
  await test("rapid I → B keeps newest window", async () => {
    await reset();
    await evaluate(
      "document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'i',code:'KeyI',ctrlKey:true,altKey:true,bubbles:true})); document.querySelector('#explanation-content').dispatchEvent(new KeyboardEvent('keydown',{key:'b',code:'KeyB',ctrlKey:true,altKey:true,bubbles:true}));",
    );
    await sleep(200);
    assert.equal(await evaluate("document.activeElement.id"), "file-tree");
  });
  await test("tree Escape cancels delayed focus", async () => {
    await reset();
    await key("b", "KeyB", 3);
    await key("Escape", "Escape");
    await sleep(400);
    assert.equal(
      await evaluate("Boolean(document.activeElement.closest('#editor-host'))"),
      true,
    );
  });
  await test("tree j/k follows the row focused with Tab", async () => {
    await reset();
    await key("b", "KeyB", 3);
    await key("Tab", "Tab");
    await key("Tab", "Tab");
    await key("Tab", "Tab");
    const focused = await evaluate("document.activeElement.dataset.path");
    const next = await evaluate("document.activeElement.nextElementSibling.dataset.path");
    await key("j", "KeyJ");
    assert.equal(await evaluate("document.querySelector('#file-tree .key-focus')?.dataset.path"), next);
    await key("k", "KeyK");
    assert.equal(await evaluate("document.querySelector('#file-tree .key-focus')?.dataset.path"), focused);
  });
  await test("tree activation hands keyboard to code without delayed theft", async () => {
    await reset();
    await key("b", "KeyB", 3);
    await key("Enter", "Enter");
    await wait("Boolean(document.activeElement.closest('#editor-host'))");
    await sleep(350);
    assert.equal(await evaluate("Boolean(document.activeElement.closest('#editor-host'))"), true);
    const before = await cursor();
    await key("j", "KeyJ");
    assert.notDeepEqual(await cursor(), before);
  });
  await test("tree redraw preserves focused row and j/k selection", async () => {
    await reset();
    await key("b", "KeyB", 3);
    await key("Tab", "Tab");
    await key("Tab", "Tab");
    await key("Tab", "Tab");
    const focused = await evaluate("document.activeElement.dataset.path");
    await evaluate("import('/features/tree.js').then(m => m.renderTree())");
    assert.equal(await evaluate("document.querySelector('#file-tree .key-focus')?.dataset.path"), focused);
    assert.equal(await evaluate("Boolean(document.activeElement.closest('#file-tree'))"), true);
  });
  await test("tree input host rejects text, deletion, paste and drop", async () => {
    await reset();
    await key("b", "KeyB", 3);
    const html = await evaluate("document.querySelector('#file-tree').innerHTML");
    await send("Input.insertText", { text: "accidental text" });
    await key("Backspace", "Backspace");
    assert.equal(await evaluate("document.querySelector('#file-tree').innerHTML"), html);
    assert.equal(await evaluate(`['beforeinput','paste','drop'].every(type => {
      const event = new Event(type, {bubbles:true,cancelable:true});
      document.querySelector('#file-tree').dispatchEvent(event);
      return event.defaultPrevented;
    })`), true);
    assert.equal(await evaluate("document.querySelector('#file-tree').isContentEditable"), true);
  });
  await test("global basename reveals collapsed ancestors and selects exact file", async () => {
    await reset();
    await evaluate("import('/core/state.js').then(({state})=>{state.collapsed.add('src');state.collapsed.add('drivers');state.collapsed.add('drivers/usb');return import('/features/tree.js').then(m=>m.renderTree())})");
    await key('b', 'KeyB', 3);
    for (const letter of 'xhci.c') await key(letter, letter === '.' ? 'Period' : 'Key'+letter.toUpperCase());
    assert.equal(await evaluate("document.querySelector('#file-tree .key-focus')?.dataset.path"), 'drivers/usb/xhci.c');
    await key('Enter', 'Enter');
    await wait("window.__ts.snapshot().currentFile === 'drivers/usb/xhci.c'");
    await wait("Boolean(document.activeElement.closest('.cm-editor'))");
  });
  await test("search Enter exits input repeatedly and j/k navigate without changing text", async () => {
    await reset();
    const original = await evaluate('window.__ts.getValue()');
    for (const term of ['value10', 'value20', 'not_present_anywhere']) {
      await key('/', 'Slash');
      await wait("Boolean(document.querySelector('.cm-vim-panel input'))");
      await send('Input.insertText', {text:term});
      await key('Enter','Enter');
      await sleep(100);
      assert.equal(await evaluate("Boolean(document.activeElement.closest('.cm-vim-panel'))"), false);
      const before = await cursor();
      await key('j','KeyJ');
      assert.notDeepEqual(await cursor(),before);
      await key('k','KeyK');
      assert.deepEqual(await cursor(),before);
      assert.equal(await evaluate('window.__ts.getValue()'), original);
    }
  });
  await test("search Up recalls recent and older queries; Enter commits recalled query", async () => {
    await reset();
    await key('/','Slash');
    await wait("Boolean(document.querySelector('.cm-vim-panel input'))");
    await key('ArrowUp','ArrowUp');
    assert.equal(await evaluate("document.querySelector('.cm-vim-panel input').value"),'not_present_anywhere');
    await key('ArrowUp','ArrowUp');
    assert.equal(await evaluate("document.querySelector('.cm-vim-panel input').value"),'value20');
    await key('Enter','Enter');
    await sleep(100);
    assert.equal(await evaluate("Boolean(document.activeElement.closest('.cm-vim-panel'))"),false);
    assert.equal((await cursor()).line,22);
    const before = await cursor();
    await key('j','KeyJ');
    assert.notDeepEqual(await cursor(), before);
  });
  assert.equal(failures, 0, `${failures} keyboard regressions`);
  console.log("RESULT PASS keyboard scenarios=20 failures=0");
  if (process.env.RUN_EXISTING_BROWSER) {
    await evaluate("window.__ts.openFile('src/sample.c',10)");
    await sleep(1500);
    const browserCheck = spawn(
      process.execPath,
      ["scripts/browser-check.mjs"],
      {
        env: {
          ...process.env,
          CODE_READER_URL: base,
          CHROME_BIN: chromeBin,
        },
        stdio: "inherit",
      },
    );
    assert.equal(
      await new Promise((r) => browserCheck.once("exit", r)),
      0,
      "existing browser checks",
    );
  }
} finally {
  socket?.close();
  chrome?.kill();
  server.kill();
  await sleep(500);
  rmSync(sandbox, { recursive: true, force: true });
}
