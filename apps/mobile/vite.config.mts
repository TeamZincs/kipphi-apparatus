import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** 许可证原文的文件名，各包不统一 */
const LICENSE_FILENAMES = [
    'LICENSE',
    'LICENSE.md',
    'LICENSE.txt',
    'LICENSE-MIT',
    'license',
    'COPYING'
];

interface Dependency {
    name: string;
    version: string;
    license: string;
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

        dependencies.push({ name, version: meta.version ?? '0.0.0', license });

        if (!texts[license]) {
            for (const filename of LICENSE_FILENAMES) {
                const file = resolve(dir, filename);

                if (existsSync(file)) {
                    texts[license] = readFileSync(file).toString().trim();
                    break;
                }
            }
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
