/**
 * 关于页要展示的第三方依赖信息（桌面端 `apps/desktop/dependency.ts` 的同款）。
 *
 * `license` 是 SPDX 标识（或 `MIT OR Apache-2.0` 这样的组合）。同一个 SPDX
 * 的许可证正文是一模一样的，所以原文只存一份（`__LICENSE_TEXTS`）；但
 * **每个包的 Copyright 行不同**，得按包收集。
 */
export interface Dependency {
    name: string;
    version: string;
    license: string;
    /** 这个包许可证文件里的 Copyright 声明（可能多条，已去重） */
    copyright: string[];
}
