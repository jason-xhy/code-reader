# Code Reader 快捷键修复与回归（C）

## 基线、范围和结论

- 基线确认：工作区初始 HEAD 为 `fc0ffecde8d4b4753a94158e3880c94b5c772c1f`，分支 `jason-xhy/shortcuts-fix-c`；仅修改本工作区。未推送、未开 PR、未合并。
- 逐条对照 A 的 `defects.md` 标题编号（A 报告正文/raw 日志有 WB-06/07 等遗留编号）以及 B 的 B-01/02。页面按键、合成 `KeyboardEvent`、Chrome CDP IME 事件均只作为浏览器/模拟证据，不作为 macOS 系统键盘或原生输入法实测。
- 已修复 5 类产品行为、快捷键弹窗焦点恢复和帮助文案；针对所有目标增加了自动化断言。用户指定 Linux 大仓在独立数据目录、隔离 HOME、`GIT_OPTIONAL_LOCKS=0` 和 sandbox `deny file-write*` 约束下只读回归；仓库状态前后均为 `vhci-v5` / `8c6b5e8341b9ea301bd10c96f7b7f90f504eab5c`，工作区与暂存区 diff 均为空。

## 逐项处置

| 报告项 | 判定与修复 |
|---|---|
| A defects.md WB-01：原生对话框内 K/F 不可用 | 产品缺陷。全局动作先匹配再做顶层门禁；仅 `nav.hint`/`nav.sneak` 可在顶层弹层内启动。导航目标仍由 `topRoot()` 限定在当前 dialog，标签层挂入 dialog；其它全局动作（例如 B/P）仍让路，不改变背景。增加 K、F、对话框内目标归属及后台门禁回归。 |
| A WB-02：macOS 自动 ⌘+Option 变体未纳入改绑冲突 | 产品缺陷。冲突现在以每个绑定实际接受的修饰键集合比较，覆盖 macOS 隐式 Meta/Alt 变体、非数字 Shift 备用变体、数字精确 Shift 语义与 legacy；macOS 上搜索改绑为 `Meta+Alt+B` 会拒绝并报告代码树冲突。 |
| A WB-03（A 的 OBS/raw 曾称 WB-06）：Alt+. / Alt+R 越过模态与组词门禁 | 产品缺陷。冒泡路由现在检查 `defaultPrevented`、`isComposing`、229、`repeat` 与顶层弹层；`matchesAction()` 同样拒绝 composing/229/repeat。顶层策略也纳入自绘提问框，避免定义/引用/普通后台全局动作改动模态背后状态。新增引用/定义四类合成门禁断言并确认没有发出 LSP 请求。 |
| A WB-04：Quickpick 组词时 Arrow/Enter 选择或关闭候选 | 产品缺陷。Quickpick 对 `isComposing`/229 提前让路，不消费或阻止事件，组词期间不移动选择、不确认、不关闭。新增 ArrowDown/Enter × `isComposing`/229 回归；这些是页面事件模拟，不代表真实拼音候选窗行为。 |
| A WB-05（A 的 OBS/raw 曾称 WB-07）：Vim Ex 组词期间 Tab 补全 | 产品缺陷。Ex Tab handler 对 `isComposing`/229 提前返回；自动断言确认 `tr` 不变且事件未被阻止，普通非组词 Tab 仍能补成 `trail `。 |
| B B-01：快捷键 dialog Esc 后丢失入口焦点 | 产品缺陷。打开快捷键 dialog 时记录入口；如果入口来自打开后会隐藏的设置菜单，恢复目标改为常驻「设置」按钮；dialog close 的浏览器默认焦点算法完成后再显式恢复。新增菜单打开→快捷键 dialog→Esc→焦点断言。 |
| B B-02 / A 文案范围：P 的“任意窗口”与 modal 门禁不一致 | 产品文案。帮助与 README 改为 P 仅主窗口可用、模态弹层让路，并说明 K/F 可在当前顶层对话框内使用；e2e 加入文案断言。没有为了匹配错误文案而让搜索绕过 modal。 |
| A 报告里设置菜单 j/k 文案疑点 | 非缺陷。设置菜单实际注册的是方向键/Home/End，原报告已判定其文案/控件一致；未改行为。 |
| A 中函数历史仅一条提交、无头 j/k RTT 超阈值等 | fixture/计时条件，不改产品代码。历史行数不足时相关路径未被覆盖；CDP RTT 不等价桌面 UI 帧延迟。 |
| B/A 关于 Apple 拼音候选、ABC 组合键和系统拦截 | 需原生环境判断，未实测。没有切换输入源、抢用户前台或把合成事件冒充原生输入。 |

## 自动化与浏览器验证

- `npm ci --offline --no-audit --no-fund`：成功，隔离恢复 27 个依赖。
- `npm run build:vendor`：成功；更新实际发布使用的 `public/vendor/cm6/editor.bundle.js`。
- `npm run check`：通过，112 个 JS 文件语法检查。
- `npm run e2e`：通过，`checks=186 failures=0`（包含搜索帮助作用域文案断言）。
- `npm run test:keyboard`：通过，`scenarios=25 failures=0`；新增 modal K/F 作用域、后台门禁、Alt 路由 composing/229/repeat、macOS 别名冲突、快捷键弹窗焦点、Quickpick 候选与 Ex Tab 组词断言。
- 大仓 `npm run test:browser`：执行 97 checks，91 通过、6 未通过。通过项包含刷新恢复、树/面板/对话框键盘交互、搜索和导航等；剩余未通过为：K 标签几何探针的 `uiHits=0`；该套件的 CDP 合成 NORMAL-IME 测例进入 INSERT（与独立 `test:keyboard` 的同类模拟断言相反）；一次树 j 采样未移动；headless j/k 采样最高 1801ms 超过固定 120ms 门槛；Quickpick gg/G 采样末项/首项均停在索引 3；通配符测例因起始文件是 README 而跳过（`base=README`）。这些现象没有被算作原生 IME 结论；其中树/Quickpick/标签几何仍是现有浏览器套件残余风险，时间门槛和 README 前置条件属于测试/fixture 限制。具体交互已在下一项专用大仓回归重跑。
- 指定大仓专用 headless 回归（同一受限服务/独立数据目录）：打开只读仓库 `drivers/usb/host/xhci-ring.c`（4547 行），树焦点与 j 导航改变选中行，工作区搜索 `xhci-ring` 并 Enter 回到目标文件，dialog 内 K 的 6 个目标均在 dialog、F 的 2 个匹配均非编辑器内容，dialog 中 P 被门禁拦截；全部通过。该回归不执行保存/编辑，且服务进程受 sandbox 文件写入拒绝约束。

## 剩余风险与交付

- 尚未覆盖：Apple 简体拼音原生候选数字/空格/方向键/Enter/Esc 归属；ABC 下真实组合键；macOS/浏览器/扩展/桌面系统先行截键；Linux UKUI/fcitx 与 Windows 微软拼音。只使用了合成 `isComposing`/229 和 Chromium IME 接口模拟。
- `test:browser` 的 6 个残余失败如上；修复范围内的快捷键弹窗焦点恢复、modal K/F 与 P 门禁、Quickpick/Ex IME 门禁在专用 `test:keyboard` 及大仓定向回归中通过。
- 改动文件：`public/features/shortcuts.js`、`public/core/policies.js`、`public/core/keymap.js`、`public/features/keymap.js`、`web-src/editor.js`、生成的 `public/vendor/cm6/editor.bundle.js`、`public/index.html`、`README.md`、`scripts/keyboard-regression.mjs`、`scripts/e2e.mjs`。
