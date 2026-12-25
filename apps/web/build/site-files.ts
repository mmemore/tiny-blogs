/**
 * 构建期生成站点级文件：`rss.xml`、`sitemap.xml`、`robots.txt`。
 *
 * 为什么在构建期而不是运行时：线上是纯静态托管（ADR-0004），没有可以应答
 * `/rss.xml` 的进程；而这三份文件的内容全部来自同一份 `ContentSnapshot`，
 * 构建期生成与页面预渲染天然同源，不会出现"页面更新了、订阅源还是旧的"。
 *
 * 数据来源与预渲染一致：`contentSnapshotPlugin` 读哪个快照，这里就读哪个。
 */
import type { ContentSnapshot } from '@tiny-blogs/shared';

/** 生成所需的最小上下文。 */
export interface SiteFilesContext {
  /** 内容快照（与预渲染同一份）。 */
  readonly snapshot: ContentSnapshot;
  /** 站点对外地址（`VITE_SITE_URL`），已去掉尾部斜杠；空串表示未配置。 */
  readonly origin: string;
  /** 部署子路径，形如 `/tiny-blogs/`（`BASE_URL`）。 */
  readonly base: string;
}

/**
 * 拼接绝对 URL：域名 + 部署子路径 + 站内路径。
 *
 * @param context 站点上下文。
 * @param path 以 `/` 开头的站内路径。
 * @returns 绝对 URL。
 */
function absolute(context: SiteFilesContext, path: string): string {
  return `${context.origin}${context.base}${path.replace(/^\/+/, '')}`;
}

/**
 * XML 文本转义（属性值与文本节点共用）。
 *
 * @param value 原始文本。
 * @returns 可嵌入 XML 的文本。
 */
function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * 把 HTML 包进 CDATA；内容里若有 `]]>` 必须拆开，否则会提前结束 CDATA。
 *
 * @param html 正文 HTML。
 * @returns 可放进 `<content:encoded>` 的字符串。
 */
function cdata(html: string): string {
  return `<![CDATA[${html.replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
}

/**
 * 按发布时间倒序排列的文章（快照本身已排序，这里再排一次以免上游变动）。
 *
 * @param context 站点上下文。
 * @returns 已发布文章列表。
 */
function publishedPosts(context: SiteFilesContext) {
  return [...context.snapshot.posts]
    .filter((post) => post.publishedAt !== null)
    .sort((left, right) => String(right.publishedAt).localeCompare(String(left.publishedAt)));
}

/**
 * 生成 RSS 2.0 订阅源（含全文，便于阅读器离线阅读）。
 *
 * @param context 站点上下文。
 * @returns `rss.xml` 内容。
 */
export function buildRss(context: SiteFilesContext): string {
  const { site } = context.snapshot;
  const posts = publishedPosts(context);
  const lastBuildDate = new Date(context.snapshot.generatedAt).toUTCString();

  const items = posts
    .map((post) => {
      const url = absolute(context, `/posts/${post.slug}`);
      const categories = post.tags
        .map((tag) => `      <category>${escapeXml(tag.name)}</category>`)
        .join('\n');
      return [
        '    <item>',
        `      <title>${escapeXml(post.title)}</title>`,
        `      <link>${escapeXml(url)}</link>`,
        `      <guid isPermaLink="true">${escapeXml(url)}</guid>`,
        `      <pubDate>${new Date(String(post.publishedAt)).toUTCString()}</pubDate>`,
        `      <description>${escapeXml(post.summary)}</description>`,
        categories,
        `      <content:encoded>${cdata(post.html)}</content:encoded>`,
        '    </item>',
      ]
        .filter((line) => line !== '')
        .join('\n');
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>${escapeXml(site.title)}</title>
    <link>${escapeXml(absolute(context, '/'))}</link>
    <description>${escapeXml(site.description)}</description>
    <language>zh-CN</language>
    <lastBuildDate>${lastBuildDate}</lastBuildDate>
    <atom:link href="${escapeXml(absolute(context, '/rss.xml'))}" rel="self" type="application/rss+xml"/>
${items}
  </channel>
</rss>
`;
}

/**
 * 生成 sitemap.xml。
 *
 * 只列真实存在的页面：首页、文章列表/标签总览/归档/关于、每篇已发布文章、每个标签页。
 * 后台页面永远不出现（它不该被索引，线上也打不开）。
 *
 * @param context 站点上下文。
 * @returns `sitemap.xml` 内容。
 */
export function buildSitemap(context: SiteFilesContext): string {
  const posts = publishedPosts(context);
  const newestPost = posts[0]?.updatedAt ?? context.snapshot.generatedAt;

  const entries: Array<{ path: string; lastmod: string }> = [
    { path: '/', lastmod: newestPost },
    { path: '/posts', lastmod: newestPost },
    { path: '/tags', lastmod: newestPost },
    { path: '/archives', lastmod: newestPost },
    { path: '/about', lastmod: context.snapshot.generatedAt },
    ...posts.map((post) => ({ path: `/posts/${post.slug}`, lastmod: post.updatedAt })),
    ...context.snapshot.tags.map((tag) => ({ path: `/tags/${tag.slug}`, lastmod: newestPost })),
  ];

  const urls = entries
    .map(
      (entry) => `  <url>
    <loc>${escapeXml(absolute(context, entry.path))}</loc>
    <lastmod>${new Date(entry.lastmod).toISOString()}</lastmod>
  </url>`,
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

/**
 * 生成 robots.txt：放行全站、屏蔽后台、声明 sitemap。
 *
 * 注意路径也要带部署子路径——项目站点上 `/admin` 并不存在，真正的后台前缀是
 * `/<repo>/admin`。
 *
 * @param context 站点上下文。
 * @returns `robots.txt` 内容。
 */
export function buildRobots(context: SiteFilesContext): string {
  return `User-agent: *
Allow: /
Disallow: ${context.base}admin

Sitemap: ${absolute(context, '/sitemap.xml')}
`;
}
