/**
 * **dev 专用**：Monaco 的 TypeScript worker，从 `node_modules` 拿。
 *
 * Vite 的 `?worker` 后缀会把它单独打成一个 chunk 并 export 一个构造器，
 * 用法和 `new Worker(url)` 一样，但走的全是本地文件、不需要网络。
 *
 * prod 的对应实现见 `monaco-ts-worker-cdn.ts`（由 `vite.config.mts` 的
 * `monaco-ts-worker` alias 按 mode 切换）。
 */
import TsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";

export default TsWorker;
