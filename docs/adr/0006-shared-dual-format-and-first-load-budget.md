# ADR-0006: 共享包双产物与首屏预算

## Status

Accepted（2026-12-11）

## Context

`packages/shared` 原先只出 CommonJS 单产物（ADR-0005）。这在 API 侧是最省事的选择，
但在浏览器侧有一个被长期容忍的代价：CJS 无法按导出 tree-shake，而 barrel 里
`export *` 了 Markdown 渲染器，于是**任何**一次 `import`（哪怕只用一个分页常量）
都会把 markdown-it 与 highlight.js 拖进产物。

上线后的实测数据（文章页，构建产物）：

- `contract` chunk 271 KB，随首屏一起下载；
- 页面还预加载了 `admin` chunk（naive-ui + 后台页面）506 KB——读者根本用不到。
  后来查明它并非"多余的预加载"：Vue 运行时被卷进了这个块，入口脚本静态依赖它，
  所以就算删掉预加载标签，浏览器照样会下载；
- 首屏 JS 合计 972 KB。

这不是"少写几行代码"能解决的问题，而是产物格式与引用边界的问题。

## Decision

1. 共享包**双产物**：`dist/` 保持 CJS（API 侧），`dist/esm/` 出 ESM（浏览器侧），
   由 `package.json` 的 `exports` 条件分流。ESM 目录用一个 `{"type":"module"}` 标记文件
   声明格式，不改后缀、不动根配置。
2. 把**需要渲染正文**的投影函数（`toPostSummary` / `toPostDetail`）拆到
   `content-projections.ts`，`content-view.ts` 只留类型、常量、曲目号与分页，
   对渲染器只保留 `import type`。
3. Vite 侧显式声明共享包 `moduleSideEffects: false`——workspace symlink 不会自动继承
   `package.json` 的 `sideEffects`，不显式声明就仍然整包保留。
4. 删除 `contract` 手工分块规则：tree-shaking 之后没有"整包必须在一起"的理由；
   渲染器改为跟着真正调用它的懒加载页面（关于页、后台编辑器）走。
5. **不手工分包**（`manualChunks` 留空）。原先把 naive-ui 手工切成 `admin` 块的规则被移除：
   实测发现手工切块会把前后台共用的 Vue 运行时一并卷进 `admin` 块，入口 chunk 反过来
   静态 `import` 它——于是每个公开页面首屏都得下载整个后台组件库，**删掉 HTML 里的预加载标签
   也无济于事**。交给 Rollup 自动归组后，naive-ui 只被 `/admin` 子树的全部懒加载路由依赖，
   自然落成它们共享的块；Vue 留在入口。
6. 冒烟脚本按**行为**而不是文件名断言：从每页入口出发沿静态 import 求闭包，闭包内不得出现
   后台组件库代码，且闭包加预加载的体积不超过预算。只认 `admin-*.js` 这种名字的断言，
   换一种分包方式就会失效。

## Consequences

- 文章页首屏 JS 从 972 KB 降到 310 KB（gzip 约 116 KB）：只剩 Vue 运行时、路由、状态、
  head 管理与首屏视图；后台组件库与 Markdown 渲染器都不在其中。
- 共享包多一份构建产物（`dist/esm`），`build` 脚本多一步；两份产物由同一次 `tsc` 源出，
  类型只有一份声明。
- 渲染器（约 262 KB）只在关于页与后台编辑器加载；正文页仍然**不在浏览器解析 Markdown**。
- 预算（360 KB，留约 15% 余量）被冒烟脚本钉住：以后谁再往入口里塞重依赖，`pnpm smoke` 会直接失败，
  而不是等线上慢慢变胖。
