/**
 * `<head>` 管理：标题、描述、OG / Twitter 卡片、canonical、RSS 发现与结构化数据。
 *
 * 纪律：meta 只能通过 `usePageMeta` 声明，**不允许**在 `onMounted` 里改 `document.title`。
 * 原因：预渲染器在 Node 里渲染时不会执行 `onMounted`，那样产出的 HTML head 就是空的，
 * 而线上水合后又变成另一套 title —— 搜索引擎与用户看到的内容会不一致。
 * `unhead` 在预渲染时会把这些声明写进 HTML，水合时复用同一份状态。
 */
import { useHead, useSeoMeta } from '@unhead/vue';
import { SITE } from '../site';

/** 一页的 meta 声明。 */
export interface PageMeta {
  /** 完整标题（已含站点名后缀）。 */
  readonly title: string;
  /** 描述；文章页取 `summary`。 */
  readonly description: string;
  /** 站点内路径（不含部署子路径），用于 `og:url`、canonical 与结构化数据。 */
  readonly path?: string;
  /** OpenGraph 类型。 */
  readonly type?: 'website' | 'article';
  /** 文章首次发布时间（ISO）。 */
  readonly publishedTime?: string;
  /** 文章更新时间（ISO）。 */
  readonly modifiedTime?: string;
  /** 文章标签名（结构化数据的 `keywords`）。 */
  readonly tags?: readonly string[];
  /** 是否禁止收录（404 页用）。 */
  readonly noindex?: boolean;
}

/**
 * 把站内路径补成**绝对地址**：`站点域名 + 部署子路径 + 路径`。
 *
 * 三段缺一不可。项目站点部署在 `/<repo>/` 下，只拼域名会得到
 * `https://host/posts/x`（404），只拼 base 又会缺域名（抓取方无法共享）。
 *
 * @param path 以 `/` 开头的站内路径；`/` 表示首页。
 * @returns 绝对 URL；未配置 `VITE_SITE_URL` 时退化为带 base 的站内路径。
 */
export function absoluteUrl(path: string): string {
  const origin = (import.meta.env.VITE_SITE_URL ?? '').trim().replace(/\/+$/, '');
  /** 部署子路径，形如 `/tiny-blogs/`；根路径部署时就是 `/`。 */
  const base = import.meta.env.BASE_URL;
  const relative = `${base}${path.replace(/^\/+/, '')}`;
  return origin === '' ? relative : `${origin}${relative}`;
}

/**
 * 序列化成可安全嵌入 `<script>` 的 JSON。
 *
 * `JSON.stringify` 不会转义 `<`，正文里一旦出现 `</script>` 就会提前闭合标签。
 * 把三个危险字符写成 Unicode 转义，字符串内容不变但不再构成标签。
 *
 * @param value 要序列化的对象。
 * @returns 可放进 `application/ld+json` 脚本的字符串。
 */
function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026');
}

/**
 * 声明当前页的 head。
 *
 * @param input 返回当前页 meta 的取值函数（unhead 会跟随响应式变化）。
 */
export function usePageMeta(input: () => PageMeta): void {
  const url = (): string => absoluteUrl(input().path ?? '/');
  /**
   * 是否配置了站点对外地址。没配时构建期不会生成订阅源与站点地图（见
   * `build/site-files.ts`），页面也就不能声明一个指向 404 的订阅链接。
   */
  const hasSiteUrl = (import.meta.env.VITE_SITE_URL ?? '').trim() !== '';

  useSeoMeta({
    title: () => input().title,
    description: () => input().description,
    ogTitle: () => input().title,
    ogDescription: () => input().description,
    ogType: () => input().type ?? 'website',
    ogUrl: url,
    ogSiteName: SITE.name,
    ogLocale: 'zh_CN',
    ogImage: () => absoluteUrl(SITE.meta.ogImage),
    twitterCard: 'summary_large_image',
    twitterTitle: () => input().title,
    twitterDescription: () => input().description,
    articlePublishedTime: () => input().publishedTime,
    articleModifiedTime: () => input().modifiedTime,
  });

  useHead(() => {
    const current = input();
    const isArticle = current.type === 'article';

    /**
     * 结构化数据：站点级永远是 `WebSite`，文章页额外给一条 `BlogPosting`。
     * 用 `@graph` 而不是两个独立 script，抓取方拿到的是一张完整的图。
     */
    const graph: Record<string, unknown>[] = [
      {
        '@type': 'WebSite',
        '@id': `${absoluteUrl('/')}#website`,
        name: SITE.name,
        description: SITE.meta.description,
        url: absoluteUrl('/'),
        inLanguage: 'zh-CN',
      },
    ];
    if (isArticle) {
      graph.push({
        '@type': 'BlogPosting',
        '@id': `${url()}#article`,
        headline: current.title,
        description: current.description,
        url: url(),
        mainEntityOfPage: url(),
        image: absoluteUrl(SITE.meta.ogImage),
        datePublished: current.publishedTime,
        dateModified: current.modifiedTime ?? current.publishedTime,
        author: { '@type': 'Organization', name: SITE.meta.author },
        publisher: { '@type': 'Organization', name: SITE.name },
        inLanguage: 'zh-CN',
        ...(current.tags === undefined || current.tags.length === 0
          ? {}
          : { keywords: current.tags.join(', ') }),
      });
    }
    const jsonLd = serializeJsonLd({ '@context': 'https://schema.org', '@graph': graph });

    return {
      // 预渲染器默认写 `lang="en"`；站点是中文的，这一行必须显式覆盖。
      htmlAttrs: { lang: 'zh-CN' },
      link: [
        // 404 页不设 canonical：它不该被当成某个"正式页面"的副本。
        ...(current.noindex === true ? [] : [{ rel: 'canonical', href: url() }]),
        ...(hasSiteUrl
          ? [
              {
                rel: 'alternate',
                type: 'application/rss+xml',
                title: `${SITE.name} · RSS`,
                href: absoluteUrl('/rss.xml'),
              },
            ]
          : []),
      ],
      meta: current.noindex === true ? [{ name: 'robots', content: 'noindex' }] : [],
      script: [{ type: 'application/ld+json', textContent: jsonLd }],
    };
  });
}

/**
 * 拼出带站点名的完整标题。
 *
 * @param page 页面标题；不传则只用站点标题。
 * @returns 如 `用 vite-ssg 给博客做预渲染 · tiny-blogs`。
 */
export function pageTitle(page?: string): string {
  return page === undefined || page === '' ? SITE.meta.title : `${page} · ${SITE.name}`;
}
