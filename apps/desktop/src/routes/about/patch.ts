import type { Dependency } from "../../../dependency";

declare global {
    var __APP_VERSION: string;
    var __KIPPHI_VERSION: string;
    var __PLAYER_VERSION: string;
    var __CANVAS_EDITOR_VERSION: string;
    var __DEPENDENCIES: Dependency[]
    /** SPDX id -> 原文。每种许可证只存了一份 */
    var __LICENSE_TEXTS: Record<string, string>
}

export {}