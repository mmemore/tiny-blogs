/**
 * 需要**渲染正文**的投影函数（契约 §4.1 `toPostSummary` / `toPostDetail`）。
 *
 * 单独成文件的原因很具体：这里 `import` 了 Markdown 渲染器，
 * 而渲染器（markdown-it + highlight.js）是整条前端链路上最重的依赖。
 * 前端入口只需要分页与曲目号（`content-view.ts`），不该被迫下载渲染器；
 * 真正需要 HTML 的只有 API 的读侧与构建期导出。
 *
 * 纪律与 `content-view.ts` 相同：派生规则只写一次，不在这里重复实现曲目号。
 */
import type { PostRecord } from './content';
import { toPostRef } from './content-view';
import type { PostDetail, PostRef, PostSummary } from './content-view';
import { estimateReadingMinutes, renderMarkdown } from './markdown';

/**
 * 记录 → 列表项，阅读时长由调用方传入（详情页已经渲染过一次，不必重复解析）。
 *
 * @param post 文章记录（必须已发布）。
 * @param readingMinutes 已算好的阅读时长。
 * @returns 列表项。
 */
function toSummaryWith(post: PostRecord, readingMinutes: number): PostSummary {
  return {
    slug: post.slug,
    title: post.title,
    summary: post.summary,
    publishedAt: post.publishedAt,
    updatedAt: post.updatedAt,
    readingMinutes,
    track: toPostRef(post).track,
    // 只暴露契约规定的两个字段，实体的其它列不泄漏到公开面。
    tags: (post.tags ?? []).map((tag) => ({ name: tag.name, slug: tag.slug })),
  };
}

/**
 * 记录 → 列表项（契约 §4.1 `toPostSummary`）。不含 `contentMd`，也不含 `html`。
 *
 * @param post 文章记录（必须已发布）。
 * @returns 列表项。
 */
export function toPostSummary(post: PostRecord): PostSummary {
  return toSummaryWith(post, estimateReadingMinutes(post.contentMd));
}

/**
 * 记录 → 详情（契约 §4.1 `toPostDetail`）。
 *
 * @param post 文章记录（必须已发布）。
 * @param prev 更早的一篇，没有传 `null`。
 * @param next 更晚的一篇，没有传 `null`。
 * @returns 详情：列表项字段 + `html` + `headings` + `prev` + `next`。
 */
export function toPostDetail(
  post: PostRecord,
  prev: PostRef | null = null,
  next: PostRef | null = null,
): PostDetail {
  const rendered = renderMarkdown(post.contentMd);
  return {
    // 正文只解析一次：HTML、目录、时长来自同一次渲染。
    ...toSummaryWith(post, rendered.readingMinutes),
    html: rendered.html,
    headings: rendered.headings,
    prev,
    next,
  };
}
