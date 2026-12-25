<script setup lang="ts">
/**
 * 阅读进度条：只出现在文章页，贴在视口顶部的一条 3px 日晒橘。
 *
 * 为什么不用 IntersectionObserver：进度是"滚动位置 / 可滚距离"的连续函数，
 * 观察标题节点只能得到离散的段落位置；而这条线要的是连续反馈。
 *
 * 性能纪律：
 * - 滚动事件里只安排一帧（`requestAnimationFrame`），不在事件回调里读布局；
 * - 只写 `transform: scaleX()`，不写 `width`，避免每帧触发布局；
 * - 监听是 `passive`，不阻塞滚动。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';

/** 当前进度，0–1。 */
const progress = ref(0);

/** 已排队但还没执行的那一帧（0 表示没有排队）。 */
let frame = 0;

/** 按当前滚动位置重算进度。 */
function measure(): void {
  const scrollable = document.documentElement.scrollHeight - window.innerHeight;
  progress.value = scrollable <= 0 ? 0 : Math.min(1, Math.max(0, window.scrollY / scrollable));
}

/** 一帧内只算一次，连续滚动不会排队成几十次重算。 */
function schedule(): void {
  if (frame !== 0) {
    return;
  }
  frame = window.requestAnimationFrame(() => {
    frame = 0;
    measure();
  });
}

onMounted(() => {
  measure();
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule, { passive: true });
});

onBeforeUnmount(() => {
  window.removeEventListener('scroll', schedule);
  window.removeEventListener('resize', schedule);
  if (frame !== 0) {
    window.cancelAnimationFrame(frame);
  }
});
</script>

<template>
  <div
    class="reading-progress"
    role="progressbar"
    aria-label="阅读进度"
    aria-valuemin="0"
    aria-valuemax="100"
    :aria-valuenow="Math.round(progress * 100)"
  >
    <i :style="{ transform: `scaleX(${progress})` }" />
  </div>
</template>
