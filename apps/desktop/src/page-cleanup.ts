/**
 * 页面级的清理回调注册表。
 *
 * grain 的路由会调用 `mount()` 返回的 `dispose`，但那个 `dispose` 只拆组件树 ——
 * 页面在 `<script>` 里自己持有的资源（播放器、`<audio>`、canvas 编辑器）它管不到，
 * 页面也没有卸载钩子可以挂。
 *
 * 所以用「谁接上谁负责收拾」：
 *
 * - 谱面页挂载时 `registerPageCleanup(teardown)`，顺手把**上一次**的清理跑掉
 * - 首页 `runPageCleanup()`，保证「从谱面退回首页」也会立刻释放
 *
 * 单独放一个模块（而不是塞在谱面页的 `store.ts`）是因为首页也要 import ——
 * 从首页去 import 谱面 store 会把 canvas / kipphi 那一大坨拖进首页 chunk。
 */

let cleanup: (() => void) | null = null;

/**
 * 注册当前页面的清理回调。
 *
 * **注册前会先跑掉上一个**：谱面页连开两张时，旧的那张没有别的时机可以收尾。
 */
export function registerPageCleanup(next: () => void): void {
    runPageCleanup();

    cleanup = next;
}

/** 跑掉挂着的清理回调（幂等：跑完就清空，重复调用什么也不做） */
export function runPageCleanup(): void {
    const pending = cleanup;

    cleanup = null;

    if (!pending) return;

    try {
        pending();
    } catch (error) {
        // 清理失败不该把导航带崩 —— 顶多是这一份资源多留一会儿
        console.error("[page-cleanup] 清理回调抛错", error);
    }
}
