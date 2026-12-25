import { fileURLToPath, URL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import vue from '@vitejs/plugin-vue';
import type { ViteSSGOptions } from 'vite-ssg';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, loadEnv, type Plugin, type ResolvedConfig } from 'vite';
import type { ContentSnapshot } from '@tiny-blogs/shared';
import { buildRobots, buildRss, buildSitemap } from './build/site-files';

/**
 * vite-ssg 的选项挂在 vite 配置的顶层（`build()` 里 `config.ssgOptions` 读取）。
 * vite 本身没有这个字段，这里做一次模块扩展让类型完整。
 */
declare module 'vite' {
  interface UserConfig {
    /** 预渲染选项；仅 `vite-ssg build` 读取，普通 SPA 构建忽略。 */
    ssgOptions?: ViteSSGOptions;
  }
}

/**
 * 仓库根目录：`.env` 与 `pnpm-workspace.yaml` 都在这里，
 * 前端也从根目录读环境变量（`envDir`），保证只有一份配置清单。
 */
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

/**
 * 从 `VITE_API_BASE` 解析出 dev 代理目标。
 *
 * 开发期的浏览器请求走同源 `/api`，由 Vite 代理转发到 API，
 * 因此不需要给 API 开 CORS；生产用反向代理保持同源（见 ADR-0005）。
 *
 * @param apiBase `VITE_API_BASE`，形如 `http://127.0.0.1:3000/api`。
 * @returns 代理目标 origin 与需要代理的路径前缀。
 */
function resolveApiProxy(apiBase: string): { origin: string; path: string } {
  try {
    const parsed = new URL(apiBase);
    const path = parsed.pathname === '' ? '/' : parsed.pathname.replace(/\/$/, '');
    return { origin: parsed.origin, path };
  } catch {
    // 配置成相对路径时没有代理目标，退回本机默认端口（仍然只有一处默认值）。
    return { origin: 'http://127.0.0.1:3000', path: '/api' };
  }
}

/** 快照虚拟模块 id。 */
const SNAPSHOT_VIRTUAL_ID = 'virtual:content-snapshot';
const SNAPSHOT_RESOLVED_ID = `\0${SNAPSHOT_VIRTUAL_ID}`;

/**
 * 静态内容模式插件（发布链路的 Pages 部署形态，ADR-0004）。
 *
 * `VITE_STATIC_CONTENT=1` 时启用。该模式解决的是"静态托管上没有 API"：
 * - SSR（预渲染）构建：把 `CONTENT_SNAPSHOT_FILE` 指向的快照 JSON **内联**为虚拟模块，
 *   页面取数直接走快照查询，构建期不需要任何 API 进程；
 * - 客户端构建：虚拟模块导出 `null`，运行时按需 fetch 站点上的 `content/snapshot.json`
 *   （由本插件在构建收尾时拷进产物），水合后的翻页/搜索/标签筛选据此本地求值；
 * - 非静态模式（`pnpm dev` 与 API 模式构建）：虚拟模块导出 `null`，取数走 HTTP（见
 *   `api/content.ts` 的分流），行为与 ADR-0005 的同源代理完全一致。
 *
 * 为什么要用虚拟模块而不是直接读文件：客户端 bundle 里绝不允许出现 `node:fs`
 * 的任何字节——通过 `configResolved` 区分 SSR/客户端两次构建，为同一个虚拟 id
 * 输出不同的内容，分支在编译期就确定，运行时没有"猜环境"的逻辑。
 *
 * @param staticMode 是否启用静态内容模式。
 * @param snapshotFile 快照 JSON 路径（静态模式必需）。
 * @returns vite 插件。
 */
function contentSnapshotPlugin(staticMode: boolean, snapshotFile: string | undefined): Plugin {
  /** 当前构建是否是 SSR 侧（`configResolved` 每次构建都会回调一次）。 */
  let isSsrBuild = false;
  let resolved: ResolvedConfig | undefined;

  return {
    name: 'tiny-blogs:content-snapshot',
    configResolved(config) {
      resolved = config;
      // 客户端/SPA 构建 `build.ssr` 为 false，SSR 构建为入口文件路径。
      isSsrBuild = typeof config.build.ssr === 'string';
    },
    resolveId(id) {
      if (id === SNAPSHOT_VIRTUAL_ID) {
        return SNAPSHOT_RESOLVED_ID;
      }
      return undefined;
    },
    load(id) {
      if (id !== SNAPSHOT_RESOLVED_ID) {
        return undefined;
      }
      if (staticMode && isSsrBuild) {
        const raw = snapshotFile === undefined ? undefined : readFileSync(resolve(snapshotFile), 'utf8');
        const snapshot = JSON.parse(raw ?? '');
        return `export default ${JSON.stringify(snapshot)};`;
      }
      return 'export default null;';
    },
    closeBundle() {
      // 只在客户端构建收尾时拷贝部署所需的静态资源（SSR 产物会被丢弃）。
      if (!staticMode || isSsrBuild || resolved === undefined || snapshotFile === undefined) {
        return;
      }
      const outDir = resolve(resolved.root ?? '.', resolved.build.outDir);
      if (existsSync(snapshotFile)) {
        cpSync(resolve(snapshotFile), resolve(outDir, 'content', 'snapshot.json'));
      }
      // 与快照同源的已发布图片（内容哈希命名，重复拷贝幂等）。
      const uploadsDir = resolve(repoRoot, 'content/uploads');
      if (existsSync(uploadsDir)) {
        cpSync(uploadsDir, resolve(outDir, 'uploads'), { recursive: true });
      }
    },
  };
}

/**
 * 站点级文件插件：构建收尾写出 `rss.xml` / `sitemap.xml` / `robots.txt`。
 *
 * 只在**有快照**时工作（静态内容模式）。数据与预渲染同源，因此 CI 与本地
 * `pnpm release` 的产出一致；普通 SPA 构建（`pnpm build`）没有快照，跳过。
 *
 * 只挂客户端构建：SSR 构建只是中间步骤，产物会被丢弃。
 *
 * @param snapshotFile 快照 JSON 路径。
 * @param origin 站点对外地址（`VITE_SITE_URL`，可为空）。
 * @returns vite 插件。
 */
function siteFilesPlugin(snapshotFile: string | undefined, origin: string): Plugin {
  let isSsrBuild = true;
  let outDir = '';
  let base = '/';

  return {
    name: 'tiny-blogs:site-files',
    apply: 'build',
    configResolved(config) {
      isSsrBuild = typeof config.build.ssr === 'string';
      outDir = resolve(config.root ?? '.', config.build.outDir);
      base = config.base.endsWith('/') ? config.base : `${config.base}/`;
    },
    closeBundle() {
      if (isSsrBuild || snapshotFile === undefined || !existsSync(snapshotFile)) {
        return;
      }
      if (origin === '') {
        // 没有对外地址就写不出合法的绝对链接；宁可缺文件，也不要产出指向 localhost 的 sitemap。
        this.warn('VITE_SITE_URL 未配置，跳过 rss.xml / sitemap.xml 生成');
        return;
      }

      const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8')) as ContentSnapshot;
      const context = { snapshot, origin: origin.replace(/\/+$/, ''), base };
      writeFileSync(resolve(outDir, 'rss.xml'), buildRss(context), 'utf8');
      writeFileSync(resolve(outDir, 'sitemap.xml'), buildSitemap(context), 'utf8');
      writeFileSync(resolve(outDir, 'robots.txt'), buildRobots(context), 'utf8');
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, repoRoot, '');
  const siteBase = env.VITE_SITE_BASE ?? '/';
  if (!siteBase.startsWith('/') || siteBase.includes('\\') || siteBase.includes('://')) {
    throw new Error(`VITE_SITE_BASE 必须是形如 "/" 或 "/<repo>/" 的站点子路径，实际收到："${siteBase}"。`);
  }
  // Git Bash（Windows）会把命令行里以 `/` 开头的值改写成本机的真实路径
  // （`/repo/` → `/C:/Program Files/Git/repo/`）。改写结果语法上仍是合法子路径，
  // 唯一可靠的特征是：它指向本机一个确实存在的目录。放行的话，产出的每个资源地址与
  // canonical 都会指向不存在的位置，所以宁可构建失败。
  if (existsSync(siteBase.replace(/\/+$/, ''))) {
    throw new Error(
      `VITE_SITE_BASE="${siteBase}" 指向本机的一个现有目录，像是被 shell 改写过的值。` +
        '请把它写进 .env（形如 VITE_SITE_BASE=/<repo>/），不要在命令行直接传值。',
    );
  }
  const apiBase = env.VITE_API_BASE ?? 'http://127.0.0.1:3000/api';
  const proxy = resolveApiProxy(apiBase);
  const staticMode = env.VITE_STATIC_CONTENT === '1';
  const snapshotFile =
    staticMode && env.CONTENT_SNAPSHOT_FILE !== undefined && env.CONTENT_SNAPSHOT_FILE !== ''
      ? resolve(repoRoot, env.CONTENT_SNAPSHOT_FILE)
      : undefined;

  /**
   * 静态内容模式下，预渲染路由清单直接来自快照文件。
   *
   * 快照本来就是路由的唯一数据源（见 `prerender-routes.ts` 的纪律），这里在配置期
   * 把 slug 展开成 `PRERENDER_*` 环境变量，CI（workflow 只设 `CONTENT_SNAPSHOT_FILE`）
   * 与本地 `release.mjs` 走同一条路径——`??=` 保证 release.mjs 显式传入的清单优先。
   */
  if (snapshotFile !== undefined && existsSync(snapshotFile)) {
    const snapshot: { posts?: Array<{ slug: string }>; tags?: Array<{ slug: string }> } = JSON.parse(
      readFileSync(snapshotFile, 'utf8'),
    );
    process.env.PRERENDER_POST_SLUGS ??= (snapshot.posts ?? []).map((post) => post.slug).join(',');
    process.env.PRERENDER_TAG_SLUGS ??= (snapshot.tags ?? []).map((tag) => tag.slug).join(',');
  }

  return {
    envDir: repoRoot,
    /**
     * 静态托管子路径（GitHub Pages 项目站点形如 `/<repo>/`）。
     * 根路径部署（`<user>.github.io` 仓库或自托管）保持默认 `/`，两者都不用改代码。
     */
    base: siteBase,
    /**
     * 预渲染选项。只在 `vite-ssg build`（即 `pnpm release`）时生效；
     * 普通 `pnpm build` 仍然是 SPA，`ssgOptions` 被完全忽略。
     */
    ssgOptions: {
      // `nested`：`/posts/<slug>` 落成 `dist/posts/<slug>/index.html`，
      // 静态托管无需 rewrite 规则，URL 与目录一一对应（冒烟脚本也按这个布局断言）。
      dirStyle: 'nested',
      // 不在这里对产出的 HTML 做"删预加载标签"之类的修补：首屏到底要执行哪些代码，
      // 由分包决定（见下方 `rollupOptions.output` 的说明），由 `scripts/smoke.mjs` 的
      // 首屏闭包断言把关。在渲染结果上打补丁只会让 HTML 看起来很轻，浏览器照样下载。
    },
    // Tailwind v4 走 Vite 插件而不是 PostCSS：`styles/tokens.css` 里的 `@import 'tailwindcss'`
    // 与 `@theme` 由它在构建期展开，令牌因此只有一份来源。
    plugins: [
      vue(),
      tailwindcss(),
      contentSnapshotPlugin(staticMode, snapshotFile),
      siteFilesPlugin(snapshotFile, env.VITE_SITE_URL ?? ''),
    ],
    ssr: {
      /**
       * 共享包必须打进 SSR 产物，不能 external。
       *
       * 它的 `import` 条件是 ESM（`dist/esm`），而 ESM 产物里的相对引用不带 `.js` 后缀
       * （交给打包器解析）。若让 Node 直接 external 加载，会在运行时按 Node ESM 规则解析失败。
       * 打进来同时也让预渲染侧享受同一套 tree-shaking。
       */
      noExternal: ['@tiny-blogs/shared'],
    },
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        [proxy.path]: {
          target: proxy.origin,
          changeOrigin: true,
        },
        /**
         * `/uploads/**` 也要代理到 API。
         *
         * 上传接口返回的是**站内相对路径**（`/uploads/2026/11/ab12cd34.png`），
         * 而静态服务挂在 API 进程上、且故意不在 `/api` 前缀下（图片 URL 不该带 API 版本语义）。
         * 不代理这一条，开发时后台上传成功、预览图全是 404。
         * 生产由反向代理把这两个前缀一起转给 API（见 ADR-0005）。
         */
        '/uploads': {
          target: proxy.origin,
          changeOrigin: true,
        },
      },
    },
    build: {
      // `pnpm release` 的原子替换要求先构建到 `dist-next`，成功后再整体改名 `dist`。
      // 平时不设置该变量，走默认 `dist`（见 scripts/release.mjs）。
      outDir: process.env.RELEASE_OUT_DIR ?? 'dist',
      emptyOutDir: true,
      sourcemap: mode !== 'production',
      commonjsOptions: {
        // 第三方依赖里的 CJS 仍要转换；共享包现在出 ESM 产物（`exports.import`），
        // 不再需要这里的特批。
        include: [/node_modules/],
      },
      rollupOptions: {
        /**
         * 共享包按"无副作用"参与 tree-shaking。
         *
         * 它是以 workspace symlink 的形式被引用的，Rollup 不会自动把
         * `package.json` 的 `sideEffects: false` 用到这种路径上；不显式声明，
         * 入口里 `import { clampPaging }` 就会把整个 barrel（包括只被 API 用到的
         * Markdown 渲染器）留在 chunk 里——这正是 400 KB 首屏负担的来源。
         */
        treeshake: {
          moduleSideEffects(id: string): boolean {
            return !id.replaceAll('\\', '/').includes('/packages/shared/');
          },
        },
        output: {
          /**
           * 这里**故意不写 `manualChunks`**，尤其不要把 `naive-ui` 手工切成 `admin` 块。
           *
           * 实测教训：手工切块之后，前后台共用的模块（Vue 运行时）会被 Rollup 一并放进
           * `admin` 块，入口 chunk 反过来 `import` 它——结果是**每个公开页面首屏都要下载
           * 整个后台组件库**（约 500 KB），删掉 HTML 里的预加载标签也无济于事。
           *
           * 不手工切，Rollup 会按"哪些懒加载路由依赖它"自动归组：naive-ui 只被 `/admin`
           * 子树的全部路由依赖，自然落成一个它们共享的块；Vue 被入口依赖，留在入口。
           *
           * 共享契约包同理不再单独成块：它有 ESM 产物，Rollup 能按导出做 tree-shaking，
           * 页面用到的几个纯函数会被内联进各自的 chunk，markdown-it / highlight.js
           * 只跟着真正调用渲染器的关于页走。
           *
           * 回归由 `scripts/smoke.mjs` 的首屏预算断言兜底（入口脚本及其预加载之和 ≤ 260 KB）。
           */
        },
      },
    },
  };
});
