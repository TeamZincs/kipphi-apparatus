/**
 * 构建期注入的全局常量（见 `vite.config.mts` 的 `define`）。
 *
 * 和桌面端 `apps/desktop/src/routes/about/patch.ts` 是同一套 —— 类型直接复用
 * `apps/mobile/dependency.ts`，不在这里重复定义。
 */
import type { Dependency } from "../../../dependency";

declare global {
    var __APP_VERSION: string;
    var __KIPPHI_VERSION: string;
    var __PLAYER_VERSION: string;
    var __CANVAS_EDITOR_VERSION: string;
    var __DEPENDENCIES: Dependency[];
    /** SPDX id -> 原文。每种许可证只存了一份 */
    var __LICENSE_TEXTS: Record<string, string>;
}

export {}
