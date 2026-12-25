/**
 * `pnpm smoke`：构建冒烟脚本。
 *
 * 无浏览器依赖，只检查 dist 产物 + 内容快照的交叉一致性
 * （快照来源：CI 用 `content/snapshot.json`，本地 release 用 `.release/snapshot.json`）：
 * 1. 关键页面存在：5 个静态页 + 每个快照 slug 的 `posts/<slug>/index.html`；
 * 2. 文章页 HTML **直接含正文**：快照第一篇的第一个 `## ` 小节文本；
 *    每篇文章页含 `<title>`、`og:title`、`og:description`（= summary）、
 *    `article:published_time`；
 * 3. 结构性证明草稿不产生路由：`dist/posts/` 目录集合 === 快照 slug 集合，
 *    且 `dist/admin/` 不存在；
 * 4. 零第三方字体直连：`fonts.googleapis.com` / `fonts.gstatic.com` 不出现；
 * 5. 密钥零泄漏：`BUILD_EXPORT_TOKEN` 实际值不出现在任何 dist 文件里；
 * 6. 静态内容模式的运行时快照已进产物：`dist/content/snapshot.json` 存在
 *    （客户端水合后的翻页/搜索全靠它）。
 *
 * 任一断言失败：打印清晰差异清单并以非 0 退出。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ROOT, readEnvValue } from './lib/env.mjs';

const WEB_DIR = resolve(ROOT, 'apps/web');
const DIST = resolve(WEB_DIR, 'dist');
// 快照来源跟随构建参数：CI（`CONTENT_SNAPSHOT_FILE=content/snapshot.json`）读仓库里
// 提交的内容文件，本地 release 默认读 `.release/snapshot.json`——同一套断言两边通用。
const SNAPSHOT_PATH = process.env.CONTENT_SNAPSHOT_FILE
  ? resolve(ROOT, process.env.CONTENT_SNAPSHOT_FILE)
  : resolve(ROOT, '.release', 'snapshot.json');

const failures = [];
/** 断言计数（通过的断言数，用于汇总输出）。 */
let passed = 0;

function ok(message) {
  passed += 1;
  console.log(`  ✓ ${message}`);
}

function bad(message) {
  failures.push(message);
  console.error(`  ✗ ${message}`);
}

/** 断言函数：condition 为真记通过，否则记失败。 */
function assert(condition, message) {
  if (condition) {
    ok(message);
  } else {
    bad(message);
  }
}

/** HTML 实体转义（与 vue/server-renderer 输出对齐的最小集合）。 */
function escapeHtml(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** HTML 实体反转义（把产物里的文本还原成人可读的值再比对）。 */
function decodeHtml(text) {
  return text
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

/**
 * 取 `<title>` 的文本。
 *
 * @param html 页面 HTML。
 * @returns 解码后的标题；没有则 `null`。
 */
function titleText(html) {
  const match = /<title>([^<]*)<\/title>/.exec(html);
  return match === null ? null : decodeHtml(match[1]);
}

/**
 * 取某个 `<meta>` 的 content（按 `property` 或 `name` 匹配）。
 *
 * 必须精确取值再比对：只在整篇 HTML 里 `includes()` 会被正文里的同名文本蒙混过关
 * （第一次实跑就是靠这个假通过，掩盖了"所有文章页 head 都是同一篇"的 bug）。
 *
 * @param html 页面 HTML。
 * @param key `og:title` / `article:published_time` / `description` 之类。
 * @returns 解码后的 content；没有该标签则 `null`。
 */
function metaContent(html, key) {
  const pattern = new RegExp(`<meta[^>]*(?:property|name)="${key}"[^>]*content="([^"]*)"`);
  const match = pattern.exec(html);
  return match === null ? null : decodeHtml(match[1]);
}

/** 递归收集目录下所有文件（相对 DIST 的 posix 路径）。 */
function walkFiles(dir, baseDir = dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...walkFiles(full, baseDir));
    } else {
      files.push(full.slice(baseDir.length + 1).replaceAll('\\', '/'));
    }
  }
  return files;
}

// ---- 0. 前置条件 ----
console.log('[smoke] 检查前置条件...');
if (!existsSync(SNAPSHOT_PATH)) {
  console.error(`[smoke] FAIL: 快照不存在（${SNAPSHOT_PATH}）——本地先跑 \`pnpm release\`；CI 检查 CONTENT_SNAPSHOT_FILE 是否指向已提交的 content/snapshot.json。`);
  process.exit(1);
}
if (!existsSync(DIST)) {
  console.error('[smoke] FAIL: apps/web/dist 不存在——先跑 `pnpm release`。');
  process.exit(1);
}
/** @type {import('./types').any} 快照 JSON（形状由 release 脚本校验过）。 */
const snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'));
const posts = snapshot.posts;
if (snapshot?.version !== 1 || !Array.isArray(posts) || posts.length === 0) {
  console.error('[smoke] FAIL: 快照形状不合法或为空（version !== 1 / posts 非数组 / 0 篇）。');
  process.exit(1);
}
const allFiles = walkFiles(DIST);
console.log(`[smoke] dist 共 ${String(allFiles.length)} 个文件，快照 ${String(posts.length)} 篇已发布。`);

// ---- 1. 关键页面存在 ----
console.log('[smoke] 1/7 关键页面存在');
const staticPages = ['index.html', 'posts/index.html', 'tags/index.html', 'archives/index.html', 'about/index.html'];
for (const page of staticPages) {
  assert(allFiles.includes(page), `存在 ${page}`);
}
for (const post of posts) {
  const page = `posts/${post.slug}/index.html`;
  assert(allFiles.includes(page), `存在 ${page}`);
}

// ---- 2. 文章页 HTML 直接含正文 + meta ----
console.log('[smoke] 2/7 文章页正文与 meta');
const readPostHtml = (slug) => readFileSync(join(DIST, 'posts', slug, 'index.html'), 'utf8');

// 正文特征串：快照第一篇的第一个 `## ` 小节标题文本
const firstPost = posts[0];
const firstHeading = /^##\s+(.+)$/m.exec(firstPost.contentMd);
if (firstHeading === null) {
  bad('快照第一篇 contentMd 中找不到 `## ` 小节，无法取正文特征串');
} else {
  const headingText = firstHeading[1].trim();
  const html = readPostHtml(firstPost.slug);
  const hit = html.includes(headingText) || html.includes(escapeHtml(headingText));
  assert(hit, `第一篇《${firstPost.title}》HTML 直接含正文小节「${headingText}」`);
}

for (const post of posts) {
  const html = readPostHtml(post.slug);
  const label = `posts/${post.slug}/`;
  const title = titleText(html);
  assert(title !== null && title.startsWith(post.title), `${label}<title> = 「${post.title}…」`);
  // `og:title` 与 `<title>` 同值（都带 ` · 站点名` 后缀）：社交卡片与标签页不该有两套标题。
  assert(metaContent(html, 'og:title') === title, `${label}og:title = <title>`);
  assert(metaContent(html, 'og:description') === post.summary, `${label}og:description = summary`);
  assert(
    post.publishedAt !== null && metaContent(html, 'article:published_time') === post.publishedAt,
    `${label}article:published_time = ${String(post.publishedAt)}`,
  );
  // 每页正文必须是**它自己**的内容：同一篇被复用会让下面这条直接红
  const ownHeading = /^##\s+(.+)$/m.exec(post.contentMd);
  if (ownHeading !== null) {
    const heading = ownHeading[1].trim();
    assert(
      html.includes(heading) || html.includes(escapeHtml(heading)),
      `${label}正文小节「${heading}」属于本篇`,
    );
  }
}

// ---- 3. 草稿不产生路由（结构证明） ----
console.log('[smoke] 3/7 草稿不产生路由');
assert(!existsSync(join(DIST, 'admin')), 'dist/admin/ 不存在（/admin 不参与预渲染）');
const postsDir = join(DIST, 'posts');
/** dist/posts 下的子目录集合（即生成的文章路由）。 */
const generatedSlugs = statSync(postsDir).isDirectory()
  ? readdirSync(postsDir).filter((entry) => statSync(join(postsDir, entry)).isDirectory()).sort()
  : [];
const expectedSlugs = posts.map((post) => post.slug).sort();
const extra = generatedSlugs.filter((slug) => !expectedSlugs.includes(slug));
const missing = expectedSlugs.filter((slug) => !generatedSlugs.includes(slug));
assert(
  extra.length === 0 && missing.length === 0,
  `dist/posts 目录集合 === 快照 slug 集合${extra.length > 0 ? `；多出: ${extra.join(', ')}` : ''}${missing.length > 0 ? `；缺失: ${missing.join(', ')}` : ''}`,
);

// ---- 4. 零第三方字体直连 ----
console.log('[smoke] 4/7 零第三方字体直连');
const fontHits = allFiles.filter((file) => {
  if (!/\.(html|js|css)$/.test(file)) {
    return false;
  }
  const content = readFileSync(join(DIST, file), 'utf8');
  return content.includes('fonts.googleapis.com') || content.includes('fonts.gstatic.com');
});
assert(fontHits.length === 0, `fonts.googleapis.com / fonts.gstatic.com 零命中${fontHits.length > 0 ? `（命中: ${fontHits.slice(0, 5).join(', ')}${fontHits.length > 5 ? ' 等' : ''}）` : ''}`);

// ---- 5. 密钥零泄漏 ----
console.log('[smoke] 5/7 密钥零泄漏');
const buildToken = readEnvValue('BUILD_EXPORT_TOKEN');
if (buildToken === '') {
  // CI 环境本来就不注入任何 secret（读不到是正常的）；本地读不到才是异常，
  // 说明发布链路配置缺失，泄漏检查失去了前提。
  if (process.env.CI === 'true') {
    ok('CI 环境未注入 BUILD_EXPORT_TOKEN，跳过泄漏检查（CI 本无任何 secret）');
  } else {
    bad('BUILD_EXPORT_TOKEN 读不到（.env 或环境）——无法做泄漏检查');
  }
} else {
  const tokenHits = allFiles.filter((file) => readFileSync(join(DIST, file), 'utf8').includes(buildToken));
  assert(tokenHits.length === 0, `BUILD_EXPORT_TOKEN 实际值在 dist 中零命中${tokenHits.length > 0 ? `（泄漏于: ${tokenHits.slice(0, 5).join(', ')}）` : ''}`);
}

// ---- 6. 静态内容模式的运行时快照 ----
console.log('[smoke] 6/7 静态内容模式的运行时快照');
assert(
  existsSync(join(DIST, 'content', 'snapshot.json')),
  'dist/content/snapshot.json 存在（客户端水合后的取数依赖它）',
);

// ---- 7. 可发现性、head 正确性与首屏预算 ----
// 这一节防的是"页面能打开、但搜索引擎与阅读器拿不到"的退化：
// lang 被预渲染器改回 en、canonical / og:url 丢了部署子路径、
// 后台 chunk 被当成首屏资源预加载、站点级文件缺失。
console.log('[smoke] 7/7 可发现性、head 与首屏预算');
const htmlPages = allFiles.filter((file) => file.endsWith('.html'));
const siteBase = readEnvValue('VITE_SITE_BASE') || '/';
const siteUrl = (readEnvValue('VITE_SITE_URL') || '').replace(/\/+$/, '');
/** 站点根 + 部署子路径，形如 `https://host/tiny-blogs/`；未配置域名时只校验路径部分。 */
const siteRoot = `${siteUrl}${siteBase}`;

const readHtml = (file) => readFileSync(join(DIST, file), 'utf8');

// 7.1 每页 lang 都是 zh-CN（预渲染器默认 en，必须被页面声明覆盖）
const wrongLang = htmlPages.filter((file) => !/<html[^>]*lang="zh-CN"/.test(readHtml(file)));
assert(wrongLang.length === 0, `所有页面 <html lang="zh-CN">${wrongLang.length > 0 ? `（异常: ${wrongLang.slice(0, 3).join(', ')}）` : ''}`);

// 7.2 每页都有 canonical，且拼接了站点域名 + 部署子路径
const badCanonical = htmlPages.filter((file) => {
  const match = /<link rel="canonical" href="([^"]+)"/.exec(readHtml(file));
  if (match === null) {
    return true;
  }
  const href = match[1];
  return siteUrl === '' ? !href.startsWith(siteBase) : !href.startsWith(siteRoot);
});
assert(badCanonical.length === 0, `canonical 存在且含部署子路径${badCanonical.length > 0 ? `（异常: ${badCanonical.slice(0, 3).join(', ')}）` : ''}`);

// 7.3 结构化数据：每页有 WebSite，文章页有 BlogPosting
const postPages = posts.map((post) => `posts/${post.slug}/index.html`);
const missingWebsiteLd = htmlPages.filter((file) => !readHtml(file).includes('"@type":"WebSite"'));
const missingArticleLd = postPages.filter((file) => !readHtml(file).includes('"@type":"BlogPosting"'));
assert(missingWebsiteLd.length === 0, '所有页面含 WebSite 结构化数据');
assert(missingArticleLd.length === 0, '文章页含 BlogPosting 结构化数据');

// 7.4 RSS 发现链接 + 站点级文件（两者都以配置了 VITE_SITE_URL 为前提，未配置时整组跳过）
if (siteUrl === '') {
  console.log('[smoke] 7/4 VITE_SITE_URL 未配置，跳过 RSS / sitemap 断言');
} else {
  const missingFeedLink = htmlPages.filter((file) => !readHtml(file).includes('application/rss+xml'));
  assert(missingFeedLink.length === 0, `所有页面声明 RSS 发现链接${missingFeedLink.length > 0 ? `（异常: ${missingFeedLink.slice(0, 3).join(', ')}）` : ''}`);
  for (const file of ['rss.xml', 'sitemap.xml', 'robots.txt']) {
    assert(allFiles.includes(file), `存在 ${file}`);
  }
  const rss = readHtml('rss.xml');
  const rssItems = (rss.match(/<item>/g) ?? []).length;
  assert(rssItems === posts.length, `rss.xml 条目数 = 已发布文章数（${String(posts.length)}）`);
  const sitemap = readHtml('sitemap.xml');
  const locs = sitemap.match(/<loc>/g) ?? [];
  const expected = 5 + posts.length + snapshot.tags.length;
  assert(locs.length === expected, `sitemap.xml 收录页数 = ${String(expected)}（实际 ${String(locs.length)}）`);
  const strayLocs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((match) => match[1])
    .filter((loc) => !loc.startsWith(siteRoot));
  assert(strayLocs.length === 0, `sitemap.xml 的地址都以站点根开头${strayLocs.length > 0 ? `（异常: ${strayLocs.slice(0, 2).join(', ')}）` : ''}`);
}

// 7.5 首屏静态依赖闭包：从每页的入口脚本出发，沿"静态 import"一路跟到底。
// 这才是浏览器打开页面时**必须**执行的代码——预加载标签只是其中一部分，
// 只认标签或只认文件名（`admin-*.js`）的断言换个分包方式就会失效。
/** 把产物里的地址换算成 DIST 内的相对路径。 */
const toDistPath = (href) => href.replace(new RegExp(`^${siteBase}`), '');
/** 列出一个 chunk 的静态 import（动态 import 不算，那是用到时才加载的）。 */
const staticImports = (relative) =>
  [...readHtml(relative).matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)].map(
    (match) => `assets/${match[1]}`,
  );
const firstScreenChunks = new Set();
for (const file of htmlPages) {
  const queue = [...readHtml(file).matchAll(/<script[^>]*src="([^"]+\.js)"/g)].map((match) =>
    toDistPath(match[1]),
  );
  while (queue.length > 0) {
    const relative = queue.pop();
    if (firstScreenChunks.has(relative)) {
      continue;
    }
    firstScreenChunks.add(relative);
    queue.push(...staticImports(relative));
  }
}
assert(firstScreenChunks.size > 0, `首屏脚本闭包非空（${String(firstScreenChunks.size)} 个文件）`);
assert([...firstScreenChunks].every((file) => allFiles.includes(file)), '首屏脚本闭包里的文件都存在');
// 后台组件库的组件名；只看行为（代码是否进入闭包），不看 chunk 叫什么名字。
const adminCodeInFirstScreen = [...firstScreenChunks].filter((file) =>
  readHtml(file).includes('n-config-provider'),
);
assert(
  adminCodeInFirstScreen.length === 0,
  `首屏脚本闭包不含后台组件库${adminCodeInFirstScreen.length > 0 ? `（命中: ${adminCodeInFirstScreen.join(', ')}）` : ''}`,
);

// 7.6 首屏 JS 预算：上述闭包 + 预加载 chunk 的原始体积（未 gzip）。
// 当前实际约 310 KB（gzip 约 116 KB）：Vue 运行时 + 路由 + 状态 + head 管理 + 首屏视图。
// 预算留出约 15% 余量给依赖升级；后台组件库一旦混入首屏会直接多出 400 KB 以上，必然触发。
const JS_BUDGET_BYTES = 360 * 1024;
const preloadScripts = new Set(
  [...readHtml('index.html').matchAll(/<link rel="modulepreload"[^>]*href="([^"]+\.js)"/g)].map((match) =>
    toDistPath(match[1]),
  ),
);
let entryBytes = 0;
for (const relative of [...firstScreenChunks, ...preloadScripts]) {
  if (allFiles.includes(relative)) {
    entryBytes += statSync(join(DIST, relative)).size;
  }
}
// 量不到任何文件说明路径换算坏了（例如部署子路径被改写），这时"0 KB ≤ 预算"是假通过。
assert(entryBytes > 0, `首屏 JS 预算确实量到了文件（实际 ${String(Math.round(entryBytes / 1024))} KB）`);
assert(
  entryBytes <= JS_BUDGET_BYTES,
  `首屏 JS ≤ ${String(JS_BUDGET_BYTES / 1024)} KB（实际 ${String(Math.round(entryBytes / 1024))} KB）`,
);

// ---- 汇总 ----
if (failures.length > 0) {
  console.error('');
  console.error(`[smoke] FAIL：${String(failures.length)} 项断言未通过 / 共 ${String(passed + failures.length)} 项：`);
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}
console.log('');
console.log(`[smoke] PASS：${String(passed)} 项断言全部通过。`);
