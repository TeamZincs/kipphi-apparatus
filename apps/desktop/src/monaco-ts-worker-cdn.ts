/**
 * **prod 专用**：Monaco 的 TypeScript worker，从 esm.sh 拉。
 *
 * esm.sh 的 `?worker` 本身就是一个**薄封装**，返回的是：
 *
 * ```js
 * export default function workerFactory(injectOrOptions) {
 *     const blob = new Blob(['import * as $module from "https://esm.sh/.../ts.worker.mjs";', inject]...);
 *     return new Worker(URL.createObjectURL(blob), { type: "module", name })
 * }
 * ```
 *
 * 所以不需要自己 `extends Worker` 或拼 URL —— 它会用 Blob 注入一层转发，
 * worker 内部的相对 import 由 esm.sh 那个 `.mjs` 自己解析，比手拼路径可靠。
 *
 * 唯一要注意的是**别让 Vite 处理这个说明符**：
 *
 * - 写成静态 `import x from "https://..."`，Rollup 判定 external 会保留外链，
 *   但 Vite 的 `?worker` 插件可能先一步尝试按本地路径读文件而报错
 * - 加 `@vite-ignore` 的**动态** import 就完全绕开了插件链，运行时由浏览器直接
 *   `import()` 这个 URL
 *
 * 工厂函数用 `new` 调用时，返回的 Worker 对象会替换 `this`，所以调用方统一写
 * `new TsWorker()` 就行（dev 那边 Vite `?worker` 的默认导出是真 class，也是 `new`）。
 */
export default (
    await import(
        /* @vite-ignore */
        "https://esm.sh/monaco-editor@0.55.1/esm/vs/language/typescript/ts.worker?worker"
    )
).default as unknown as new () => Worker;
