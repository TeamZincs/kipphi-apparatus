/**
 * **prod 专用**：Monaco 从 esm.sh 当场拉，不进构建产物。
 *
 * 业务代码统一 `import("monaco-runtime")`，由 `vite.config.mts` 按 mode 做 alias：
 *
 * ```
 * dev  → 'monaco-editor'                        （node_modules，免网络）
 * prod → 这个文件                               （运行时从 CDN 拉）
 * ```
 *
 * 这样改业务代码不用关心环境，而且**产物里不含 Monaco** —— 它有几个 MB，
 * 不是所有人都用用户脚本，没必要让所有用户下载。
 *
 * `/* @vite-ignore *\/` 是必须的：没有它 Rollup 会尝试解析这个 URL 并报错。
 *
 * 版本要和 `package.json` 的 `monaco-editor` 保持一致，否则 dev / prod 行为
 * 会有细微差别（比如默认的 TS 版本）。
 */
const BASE = "https://esm.sh/monaco-editor@0.55.1";

/**
 * Monaco 的命名空间。
 *
 * 用 `default` 是因为 `esm.sh` 的 `?bundle` 输出把整个包挂在 default 上；
 * dev 那边（node_modules 的 ESM 入口）是命名导出 —— 调用方用
 * `default ?? mod` 兼容两者（见 `loadMonaco`）。
 */
export default await import(/* @vite-ignore */ `${BASE}?bundle`);
