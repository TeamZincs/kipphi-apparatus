import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Dependency } from './dependency';

import { defineConfig, type PluginOption } from 'vite';

import grain from '@graints/vite-plugin';

/** 这个配置所在的目录（apps/mobile） */
const CONFIG_DIR = dirname(fileURLToPath(import.meta.url));
/** 仓库根：静态资源（含默认 respack）与 node_modules 都在这一层 */
const REPO_ROOT = resolve(CONFIG_DIR, '../..');

/* ==================== 关于页用的构建期常量 ==================== */

/** 工作区内互相 link 的包，不算「第三方」 */
const INTERNAL_PACKAGES = new Set([
    'kipphi',
    'kipphi-player',
    '@kpa/canvas',
    '@kpa/shared',
    '@kpa/ui',
    '@graints/runtime'
]);

/**
 * 许可证文件名的前缀。
 *
 * **不能只试固定几个名字**：双许可的包会拆成 `LICENSE-MIT` +
 * `LICENSE-APACHE-2.0`，只认 `LICENSE` 的话两个都读不到。
 */
const LICENSE_FILE_PATTERN = /^(?:licen[cs]e|copying)(?:[.\-_][a-z0-9.\-_]+)?$/i;

/**
 * 名字像许可证、但**不是**正文的文件。
 *
 * `LICENSE.spdx` 是 SPDX 标签文档（一堆 `PackageLicenseDeclared: MIT` 的
 * 元数据），`@tauri-apps/plugin-fs` 这种包**只有**这个文件。
 */
const NOT_LICENSE_TEXT = /\.(?:spdx|json|xml|ya?ml)$/i;

/** 把 `MIT OR Apache-2.0` / `(MIT OR GPL-3.0-or-later)` 拆成单个 SPDX id */
function splitLicenseIds(license: string): string[] {
    return license
        .replace(/[()]/g, "")
        .split(/\s+(?:OR|AND)\s+|\//i)
        .map((part) => part.trim())
        .filter(Boolean);
}

/**
 * 从文件名判断它装的是哪个 SPDX。
 *
 * `LICENSE-MIT` → MIT、`LICENSE-APACHE-2.0` → Apache-2.0。去掉所有非字母
 * 数字再比 `includes`，分隔符是 `-` 还是 `.` 都行。
 */
function licenseIdOfFile(fileName: string, ids: string[]): string | null {
    const compact = fileName.toUpperCase().replace(/[^A-Z0-9]/g, "");

    for (const id of ids) {
        const key = id.toUpperCase().replace(/[^A-Z0-9]/g, "");

        if (key && compact.includes(key)) return id;
    }

    return null;
}

/** 读一个包所有的许可证文件（双许可的包有两份，各有各的 Copyright 行） */
function readPackageLicenseFiles(packageName: string): { name: string; text: string }[] {
    const dir = resolve(REPO_ROOT, 'node_modules', packageName);

    let entries: string[];

    try {
        entries = readdirSync(dir);
    } catch {
        return [];
    }

    return entries
        .filter((name) => LICENSE_FILE_PATTERN.test(name))
        // `LICENSE.spdx` 之类是元数据，不是正文
        .filter((name) => !NOT_LICENSE_TEXT.test(name))
        .map((name) => {
            try {
                return {
                    name,
                    text: readFileSync(resolve(dir, name)).toString().trim()
                };
            } catch {
                return { name, text: '' };
            }
        })
        .filter((file) => file.text.length > 0);
}

/**
 * 从许可证文本里挑出 Copyright 行。
 *
 * 同一个 SPDX 的正文一模一样，**只有 Copyright 行不同** ——
 * 所以原文只存一份，版权信息必须按包收集。
 *
 * 两个坑都得卡住：
 *
 * 1. **行首** —— MIT 正文里有「The above copyright notice ... shall be
 *    included」这种说明性句子
 * 2. **大写 C 且后面跟年份 / 人名** —— Apache-2.0 正文里有整行以
 *    `copyright notice that is included in ...` 开头的，只判行首会把条款
 *    正文当成声明
 */
function extractCopyright(text: string): string[] {
    const found = new Set<string>();

    const declaration = /^(?:\(c\)\s*)?Copyright\s+(?:\(c\)|\(C\)|©|\d{4}|[A-Z])/;

    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();

        if (!declaration.test(line)) continue;

        found.add(line);
    }

    return [...found];
}

/**
 * 收集第三方依赖和它们的许可证原文。
 *
 * **每种许可证只存一份**：二十几个包都标 MIT 的话，没必要把同一段文字存
 * 二十几遍。
 */
function collectLicenses() {
    const pkg = JSON.parse(
        readFileSync(resolve(CONFIG_DIR, 'package.json')).toString()
    );
    const dependencies: Dependency[] = [];
    const texts: Record<string, string> = {};

    for (const name of Object.keys(pkg.dependencies ?? {})) {
        if (INTERNAL_PACKAGES.has(name)) continue;

        const dir = resolve(REPO_ROOT, 'node_modules', name);

        let meta: { version?: string; license?: unknown };

        try {
            meta = JSON.parse(readFileSync(resolve(dir, 'package.json')).toString());
        } catch {
            // 装不上的包列出来也是错的，跳过
            continue;
        }

        const raw = meta.license;
        // 老包会写成 `{ type: "MIT", url: "..." }`
        const license =
            raw && typeof raw === 'object'
                ? ((raw as { type?: string }).type ?? 'UNKNOWN')
                : ((raw as string) ?? 'UNKNOWN');

        const files = readPackageLicenseFiles(name);

        dependencies.push({
            name,
            version: meta.version ?? '0.0.0',
            license,
            /*
             * 即使这个许可证的原文已经存过，**Copyright 也要照收** ——
             * 同一个 MIT，每个包写的版权人 / 年份都不一样。
             */
            copyright: [...new Set(files.flatMap((file) => extractCopyright(file.text)))]
        });

        /*
         * 正文**按 SPDX 分别存**：`MIT OR Apache-2.0` 是两个许可证、两块正文。
         * 文件名里带对应 id 的优先。
         */
        const ids = splitLicenseIds(license);

        for (const id of ids) {
            if (texts[id]) continue;

            const matched = files.find(
                (file) => licenseIdOfFile(file.name, [id]) === id
            );
            const text =
                matched?.text ?? (ids.length === 1 ? files[0]?.text : undefined);

            if (text) texts[id] = text;
        }
    }

    return { dependencies, texts };
}

const { dependencies, texts } = collectLicenses();

const APP_VERSION: string = JSON.parse(
    readFileSync(resolve(CONFIG_DIR, 'package.json')).toString()
).version;

export default defineConfig(() => ({
    plugins: [grain() as unknown as PluginOption],
    // 关于页用的构建期常量（桌面端同款）
    define: {
        __APP_VERSION: JSON.stringify(APP_VERSION),
        __DEPENDENCIES: JSON.stringify(dependencies),
        __LICENSE_TEXTS: JSON.stringify(texts)
    },
    // lucide 是仓库根新装的依赖，只在 packages/canvas 里用到；显式列进来，
    // 免得它被"首次加载时才发现"，那一刻模块图是旧的会报误导性的缺导出
    optimizeDeps: {
        include: ['lucide']
    },
    // 与桌面端共用仓库根的 static（默认 respack 在 static/default 里）
    publicDir: resolve(REPO_ROOT, 'static'),
    build: {
        outDir: 'build',
        emptyOutDir: true,
        minify: false,
        sourcemap: false,
        cssMinify: false,
        target: 'es2022'
    },
    clearScreen: false,
    server: {
        // 桌面端占 1420，移动端让开
        port: 1422,
        strictPort: true,
        host: true
    }
}));
