/**
 * 构建期注入的全局常量（见 `vite.config.mts` 的 `define`）。
 *
 * 和桌面端 `apps/desktop/src/routes/about/patch.ts` 是同一套 —— 那边的依赖
 * 清单由它自己的 vite 配置收集，这边由移动端的配置收集。
 */

export interface Dependency {
    name: string;
    version: string;
    license: string;
}

declare global {
    var __APP_VERSION: string;
    var __DEPENDENCIES: Dependency[];
    /** SPDX id -> 原文。每种许可证只存了一份 */
    var __LICENSE_TEXTS: Record<string, string>;
}

export {}
