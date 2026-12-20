import { execFileSync, spawn } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    readFileSync,
    readdirSync,
    realpathSync,
    statSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Dependency } from './dependency';

import { defineConfig, type PluginOption } from 'vite';
import electron from 'vite-plugin-electron';

import grain from '@graints/vite-plugin';

const host = process.env.TAURI_DEV_HOST;

/** 这几个包是本地 link 的项目仓库，各自的 `node_modules` 里可能还压着一份陈旧的 kipphi */
// 画布编辑器已经吸进本仓库（`packages/canvas`），不再是外部 link 包
const LOCAL_KIPPHI_USERS = ['kipphi-player'];

/** 从 `from` 开始往上找 `node_modules/kipphi`，返回真实路径（找不到返回 null） */
const findKipphi = (from: string): string | null => {
    let dir = from;

    for (;;) {
        const candidate = join(dir, 'node_modules', 'kipphi');

        if (existsSync(candidate)) return realpathSync(candidate);

        const parent = dirname(dir);

        if (parent === dir) return null;

        dir = parent;
    }
};

const kipphiVersion = (dir: string): string => {
    try {
        return JSON.parse(readFileSync(join(dir, 'package.json')).toString()).version ?? '?';
    } catch {
        return '?';
    }
};

/**
 * 全项目只能有一份 `kipphi`。
 *
 * 本地 link 的包（`kipphi-player`）自己 `node_modules` 里
 * 如果压着一份旧版，打包器会拿到两份声明：rolldown 直接报
 * `MISSING_EXPORT: "VideoScale" is not exported by ...`（rollup 时代只是被容忍）。
 * 这种错误很难从报错信息看出是"链接不一致"，所以在 dev/build 开始前直接拦掉。
 */
const assertSingleKipphi = (root: string): void => {
    const ownPath = findKipphi(root);

    if (!ownPath) {
        throw new Error('[kipphi] 本项目没装 kipphi —— 先 bun install，再 bun link kipphi');
    }

    const problems: string[] = [];

    for (const name of LOCAL_KIPPHI_USERS) {
        const packageDir = join(root, 'node_modules', name);

        if (!existsSync(packageDir)) continue;

        const realDir = realpathSync(packageDir);
        const found = findKipphi(realDir);

        // 自己也找不到时会往上用到本项目这份，不用管
        if (!found || found === ownPath) continue;

        problems.push(`  ${name}: ${found}  (${kipphiVersion(found)})`);
    }

    if (problems.length === 0) return;

    throw new Error(
        [
            '[kipphi] 检测到多份 kipphi，拒绝启动：',
            `  本项目: ${ownPath}  (${kipphiVersion(ownPath)})`,
            ...problems,
            '',
            '打包器会因为"不是一个包"而报 MISSING_EXPORT（例如 VideoScale）。',
            '修复：在右边那几个目录里各跑一次 `bun link kipphi`。'
        ].join('\n')
    );
};

/**
 * 本地软链的编译器，dist 必须比源码「新」。
 *
 * `@graints/vite-plugin` 的入口是 `dist/vite-plugin/index.js`，而它把编译器
 * 整个 bundle 进去了。所以只改 `packages/compiler/**` 的源码、不重新构建，
 * dev 拿到的还是上一次 `bun run build` 的产物 —— **改了代码却完全不生效**。
 *
 * 更坑的是：编译不报错、单元测试也照过（测试直接 import 源码），只有运行时
 * 行为不对，看起来像"编译器有 bug"。
 *
 * 只对软链生效；发布版是 npm 装的普通目录，没有 git 可查，跳过。
 */
const assertCompilerFresh = (root: string): void => {
    const link = join(root, 'node_modules', '@graints', 'vite-plugin');

    if (!existsSync(link)) return;
    if (!lstatSync(link).isSymbolicLink()) return;

    const pluginDir = realpathSync(link);
    const repo = resolve(pluginDir, '..', '..');

    /**
     * 两个包里 `.ts` 源码的最新修改时间。
     *
     * **不用 git 提交时间**：正常的开发顺序是「改代码 → 构建 → 提交」，
     * 构建时刻必然早于提交时刻 —— 拿提交时间当基准，只要构建完随手提交一次
     * 就会误报「dist 比源码旧」，而 dist 里其实已经是最新代码。
     *
     * 文件 mtime 才对应"这份产物是从什么状态编出来的"。
     *
     * 排除项：
     *   · `dist` —— 里面的 `.d.ts` 也是 `.ts` 结尾，会被算进来
     *   · `tests` —— 改测试不该要求重建产物
     */
    const sourceMtime = ((): number => {
        let latest = 0;

        const walk = (dir: string): void => {
            let entries;

            try {
                entries = readdirSync(dir, { withFileTypes: true });
            } catch {
                return;
            }

            for (const entry of entries) {
                const full = join(dir, entry.name);

                if (entry.isDirectory()) {
                    if (entry.name === 'node_modules') continue;
                    if (entry.name === 'dist') continue;
                    if (entry.name === 'tests') continue;

                    walk(full);
                    continue;
                }

                if (!entry.name.endsWith('.ts')) continue;
                // 声明文件是产物，不是源码
                if (entry.name.endsWith('.d.ts')) continue;

                latest = Math.max(latest, statSync(full).mtimeMs);
            }
        };

        walk(join(repo, 'packages', 'compiler'));
        walk(join(repo, 'packages', 'vite-plugin'));

        return latest;
    })();

    if (sourceMtime === 0) return;

    const artifacts = [
        join(pluginDir, 'dist', 'vite-plugin', 'index.js'),
        join(pluginDir, 'dist', 'compiler', 'index.js')
    ];

    const stale = artifacts.filter(
        (file) => !existsSync(file) || statSync(file).mtimeMs < sourceMtime
    );

    if (stale.length === 0) return;

    throw new Error(
        [
            '[grain] 编译器 dist 比源码提交旧，dev 会跑在旧版本上（改了代码却不生效）：',
            ...stale.map(
                (file) =>
                    `  ${file.replace(repo, '<grain>')}  ${existsSync(file) ? statSync(file).mtime.toLocaleString() : '缺失'}`
            ),
            `  源码最后修改: ${new Date(sourceMtime).toLocaleString()}`,
            '',
            '修复：',
            `  cd ${repo}`,
            '  bun run packages:build                    # 构建一次（runtime + vite-plugin）',
            `  # 或者边改边构建：cd ${join(repo, 'packages', 'vite-plugin')} && bun run build:watch`,
            '',
            '顺带一提：单元测试直接 import 源码，所以它不会替你发现这个问题。'
        ].join('\n')
    );
};

const noFrontend = process.argv.includes('--no-frontend');
/*
 * 用 Vite 的 `--mode electron` 判断，不要靠 `-- --electron`。
 *
 * `--` 后面的参数会被 Vite 当成「透传给脚本的参数」，`process.argv` 里可能
 * 有也可能没有，取决于 bun / npm / vite 的版本。之前 `bun run build:electron`
 * 打出来 `isElectronBuild: false` 就是这么来的。
 *
 * 这里在配置顶层，拿不到 `defineConfig(({ mode }) => ...)` 的参数，所以直接
 * 读 `--mode` 后面的值。
 */
const modeArgIndex = process.argv.indexOf('--mode');
const isElectron =
    process.argv.includes('--electron') ||
    (modeArgIndex >= 0 && process.argv[modeArgIndex + 1] === 'electron');

/** 这个配置所在的目录（=`apps/desktop`）；monorepo 下不能再用 cwd 相对路径 */
const CONFIG_DIR = dirname(fileURLToPath(import.meta.url));
/** 仓库根：node_modules / static 都在这一层（bun workspaces 会提升到根） */
const REPO_ROOT = resolve(CONFIG_DIR, '../..');

/** 对应 app 的 package.json 版本：关于页和画布水印共用 */
const APP_VERSION: string = JSON.parse(
    readFileSync(resolve(CONFIG_DIR, 'package.json')).toString()
).version;

const getNPMPackageVersion = (packageName: string, stringified = true) => {
    const jsonContent = readFileSync(
        resolve(REPO_ROOT, 'node_modules', packageName, 'package.json')
    ).toString();
    const version = JSON.parse(jsonContent).version;
    console.log(version);
    return stringified ? JSON.stringify(version) : version;
};

/**
 * 工作区内互相 link 的包，不算「第三方」依赖。
 *
 * 它们没有 `license` 字段（或者标成 UNKNOWN），列进关于页只是噪音。
 */
const INTERNAL_PACKAGES = new Set([
    'kipphi',
    'kipphi-player',
    '@kpa/canvas',
    '@kpa/shared',
    '@kpa/ui',
    '@graints/runtime'
]);

/**
 * 许可证正文目录（仓库根）。
 *
 * 由 `scripts/collect-licenses.mts` 生成，文件名固定成 `<SPDX>.txt` —— 不再
 * 依赖各包自己的命名（`LICENSE-MIT` / `LICENSE.markdown` / 只有 `LICENSE.spdx`
 * 的），也不用在构建期扫 node_modules。
 *
 * 加依赖之后重跑那个脚本；上游没发正文的（比如 jszip 的 GPL）自己补一个
 * `<SPDX>.txt` 进去就行。
 */
const LICENSE_DIR = resolve(REPO_ROOT, 'THIRD_PARTY');

/**
 * SPDX id -> 许可证正文。
 *
 * 一次读全部 —— 目录里就那么几个文件，比按需读简单。**每种只存一份**：
 * MIT 只出现一次，几十个包引用它时共用同一段文字。
 */
const licenseTexts: Record<string, string> = (() => {
    const texts: Record<string, string> = {};

    if (!existsSync(LICENSE_DIR)) return texts;

    for (const name of readdirSync(LICENSE_DIR)) {
        if (!name.endsWith('.txt')) continue;

        texts[name.slice(0, -('.txt'.length))] = readFileSync(
            resolve(LICENSE_DIR, name)
        )
            .toString()
            .trim();
    }

    return texts;
})();

const getNPMPackageLicense = (packageName: string) => {
    const jsonContent = readFileSync(
        resolve(REPO_ROOT, 'node_modules', packageName, 'package.json')
    ).toString();
    const license = JSON.parse(jsonContent).license;

    // 老包会写成 `{ type: "MIT", url: "..." }`
    if (license && typeof license === 'object') {
        return license.type ?? 'UNKNOWN';
    }

    return license ?? 'UNKNOWN';
};

/**
 * 许可证文件名的前缀。
 *
 * **不能只试固定几个名字**：双许可的包会拆成 `LICENSE-MIT` +
 * `LICENSE-APACHE-2.0`，只认 `LICENSE` 的话两个都读不到。还有 `licence`
 * （英式拼写）和 `COPYING`（GPL 系常用）。
 */
const LICENSE_FILE_PATTERN = /^(?:licen[cs]e|copying)(?:[.\-_][a-z0-9.\-_]+)?$/i;

/**
 * 名字像许可证、但**不是**正文的文件。
 *
 * `LICENSE.spdx` 是 SPDX 标签文档（一堆 `PackageLicenseDeclared: MIT` 的
 * 元数据），`@tauri-apps/plugin-fs` 这种包**只有**这个文件 —— 当成正文展示
 * 就成了截图里那堆键值对。
 */
const NOT_LICENSE_TEXT = /\.(?:spdx|json|xml|ya?ml)$/i;

/**
 * 读一个包所有的许可证文件。
 *
 * 返回全部而不是第一个 —— 双许可的包正文是两份，各有各的 Copyright 行。
 */
const readPackageLicenseFiles = (
    packageName: string
): { name: string; text: string }[] => {
    const dir = resolve(REPO_ROOT, 'node_modules', packageName);

    let entries: string[];

    try {
        entries = readdirSync(dir);
    } catch {
        // 包没装（workspace link 或 peer dep）：当作没附带原文。
        // 注意只吞 `readdirSync`，`readFileSync` 用 try 兜在 map 里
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
};

/**
 * 从许可证文本里挑出 Copyright 行。
 *
 * 同一个 SPDX（比如 MIT）的正文是一模一样的，**只有 Copyright 行不同** ——
 * 所以原文可以只存一份，但版权信息必须按包收集，哪怕这个许可证已经出现过。
 *
 * 两个坑都得卡住：
 *
 * 1. **行首** —— MIT 正文里有「The above copyright notice ... shall be
 *    included」这种说明性句子
 * 2. **大写 C 且后面跟年份 / 人名** —— Apache-2.0 正文里有整行以
 *    `copyright notice that is included in ...` 开头的（换行断在那儿），
 *    只判行首会把这类条款正文当成声明
 */
const extractCopyright = (text: string): string[] => {
    const found = new Set<string>();

    // `Copyright (c) 2020 X` / `Copyright 2019 Google LLC` / `(c) Copyright 2018`
    const declaration = /^(?:\(c\)\s*)?Copyright\s+(?:\(c\)|\(C\)|©|\d{4}|[A-Z])/;

    /*
     * 只看开头几行。
     *
     * 许可证正文里也有版权行，典型的是 GPL 的
     * `Copyright (C) 2007 Free Software Foundation, Inc.` —— 那是**许可证
     * 本身**的版权，不是这个包的。整篇扫会把它们一起收进 `copyright`，
     * 关于页就会把 FSF 列成 jszip 的版权人。
     *
     * 包自己的声明基本都在文件头部（`jszip` 的合并文件里是第 7 行）。
     */
    for (const raw of text.split(/\r?\n/).slice(0, 10)) {
        const line = raw.trim();

        if (!declaration.test(line)) continue;

        found.add(line);
    }

    return [...found];
};

const getDependencies = () => {
    const jsonContent = readFileSync(resolve(CONFIG_DIR, 'package.json')).toString();
    const dependencyVersions = JSON.parse(jsonContent).dependencies;
    /** @type {import("./dependency").Dependency[]} */
    const dependencies: Dependency[] = [];
    for (const name in dependencyVersions) {
        // 工作区内互相 link 的包不算「第三方」
        if (INTERNAL_PACKAGES.has(name)) {
            continue;
        }
        const license = getNPMPackageLicense(name);
        const files = readPackageLicenseFiles(name);

        dependencies.push({
            name,
            version: getNPMPackageVersion(name, false),
            license,
            /*
             * 即使这个许可证的原文已经存过，**Copyright 也要照收** ——
             * 同一个 MIT，每个包写的版权人 / 年份都不一样。
             */
            copyright: [...new Set(files.flatMap((file) => extractCopyright(file.text)))]
        });

    }
    return JSON.stringify(dependencies);
};

// compute at top level so defineConfig stays sync
const __playerVersion = getNPMPackageVersion('kipphi-player');
const __canvasEditorVersion = getNPMPackageVersion('@kpa/canvas');
const __kipphiVersion = getNPMPackageVersion('kipphi');
const __dependencies = getDependencies();

// 必须在上面的 `getDependencies()` 之后读 —— 原文是它顺路收集的
const __licenseTexts = JSON.stringify(licenseTexts);

// 从仓库根往下找（cwd 可能被 bun workspace 改过）
assertSingleKipphi(REPO_ROOT);

// 编译器是本地软链时，dist 太旧就等于没改（改了源码但不重新构建）
assertCompilerFresh(REPO_ROOT);

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
    /*
     * Monaco 的来源按构建目标分流：
     *
     * - **dev** → 本地 `node_modules`（免网络，改完立刻生效）
     * - **prod** → `src/monaco-cdn.ts`，运行时从 esm.sh 拉
     *
     * 业务代码统一 `import("monaco-runtime")`，不写任何 mode 判断。
     * 这样 prod 产物里**不含 Monaco**（那个 shim 里的 import 带 `@vite-ignore`）。
     */
    const isDev = mode === 'development';

    const plugins: PluginOption[] = [];

    if (!noFrontend) {
        // grain 的 d.ts 是对着它自己仓库里的 vite 8 生成的，跟本项目的 vite 6
        // 的 `Plugin` 类型不是同一份声明，这里按 PluginOption 收一下
        plugins.push(grain() as unknown as PluginOption);
    }
    if (isElectron) {
        /*
         * `vite-plugin-electron` 默认自己起 Electron，但不会带调试端口。
         * 用 onstart 接管，带上 remote-debugging-port，方便 MCP/CDP 调试。
         * main / preload 两个构建都会回调，用 flag 保证只启动一次。
         */
        let electronStarted = false;
        const startMark = Date.now();
        const mainEntry = resolve(CONFIG_DIR, 'dist-electron/main/main.cjs');
        const startElectron: NonNullable<
            import('vite-plugin-electron').ElectronOptions['onstart']
        > = async () => {
            if (electronStarted) return;

            /*
             * `emptyOutDir: true` 会先删掉 main.cjs，而插件的 closeBundle
             * 计数在 watch 重建时不会重置；冷启动/重建时可能在这个空窗里
             * 拉起 Electron，报 “Cannot find module .../main.cjs”。
             * 等文件真的写回来再启动。
             */
            const deadline = Date.now() + 8000;
            let lastSize = -1;
            let stable = 0;

            while (Date.now() < deadline) {
                if (existsSync(mainEntry)) {
                    const stat = statSync(mainEntry);
                    const size = stat.size;
                    const head = readFileSync(mainEntry, 'utf8').slice(0, 40);

                    /*
                     * 必须是**本次启动之后**写出来的文件。
                     * 上一次构建的 main.cjs 还在时，只看“文件存在”会提前放行，
                     * 随后 emptyOutDir 把它删掉，Electron 直接崩。
                     */
                    const fresh = stat.mtimeMs >= startMark - 1000;

                    // 文件写完（大小稳定）并且已经是 CJS，才允许启动
                    if (
                        fresh &&
                        size === lastSize &&
                        !head.trimStart().startsWith('import ')
                    ) {
                        if (++stable >= 2) break;
                    } else {
                        stable = 0;
                    }

                    lastSize = size;
                }

                await new Promise((resolve) => setTimeout(resolve, 100));
            }

            if (!existsSync(mainEntry) || stable < 2) {
                console.error('[electron] main.cjs 没有就绪，取消启动:', mainEntry);
                return;
            }

            electronStarted = true;

            /*
             * 不走插件的 `startup()`：它会先 taskkill 上一次的 Electron PID，
             * PID 已经退出时会直接抛错，把 Vite 进程带崩。这里自己 spawn。
             */
            const electronPath = (await import('electron')).default as unknown as string;
            const child = spawn(
                electronPath,
                ['.', '--no-sandbox', '--remote-debugging-port=9225'],
                { cwd: CONFIG_DIR, stdio: 'inherit' }
            );

            child.once('exit', (code) => {
                if (code) console.error('[electron] exited with code', code);
            });

            process.once('exit', () => child.kill());
        };

        plugins.push(
            electron([
                {
                    entry: './electron/main.ts',
                    onstart: startElectron,
                    vite: {
                        build: {
                            outDir: 'dist-electron/main',
                            // 插件自己的 entry 构建 + 下面的 `lib` 会各跑一次，
                            // 不清空就会同时留下 `main.js`（旧格式）和 `main.cjs`
                            emptyOutDir: true,

                            /*
                             * main 必须是 **CJS**。
                             *
                             * `package.json` 有 `"type": "module"`，不指定格式时
                             * vite 输出 ESM；而 `yaml` 打进产物后的 CJS interop
                             * 会留下一个 `require` 兜底 shim：
                             *
                             *   ((e) => typeof require < "u" ? require : ...)("process")
                             *
                             * ESM 里没有 `require`，于是运行时直接崩：
                             *
                             *   Calling `require` for "process" in an environment
                             *   that doesn't expose the `require` function
                             *
                             * 不能把 yaml 外部化：`build.files` 只收 `build/` 和
                             * `dist-electron/`，asar 里没有 node_modules。
                             *
                             * 用 `lib.formats` 而不是 `rollupOptions.output.format`：
                             * 后者被插件覆盖（rolldown 下不生效）。
                             */
                            lib: {
                                entry: './electron/main.ts',
                                formats: ['cjs'],
                                /*
                                 * `.cjs` 后缀不能省：`package.json` 有
                                 * `"type": "module"`，`.js` 仍然会被 Node 按 ESM
                                 * 解析 —— 里面全是 `require`，一加载就报
                                 * "require is not defined"。
                                 */
                                fileName: () => 'main.cjs'
                            }
                        }
                    }
                },
                {
                    entry: './electron/preload.ts',
                    onstart: startElectron,
                    vite: {
                        build: {
                            outDir: 'dist-electron/preload',
                            emptyOutDir: true,
                            /*
                             * preload 也必须是 CJS。
                             *
                             * 原来写的是 `esbuild: { format: 'cjs' }` —— 那个
                             * 只影响压缩阶段，不决定模块格式，rolldown 照样
                             * 输出 ESM。而 electron 把 preload 当 CommonJS 加载
                             * （文件名是 `.js`），于是：
                             *
                             *   Unable to load preload script: .../preload.js
                             *   SyntaxError: Cannot use import statement outside a module
                             *
                             * preload 挂了 `window.kpa` 就不存在，页面里所有
                             * `Electron API not available` —— 表现为 create 页
                             * 拿不到数据、整页空白。
                             */
                            lib: {
                                entry: './electron/preload.ts',
                                formats: ['cjs'],
                                fileName: () => 'preload.js'
                            }
                        }
                    }
                }
            ])
        );
    }

    return {
        plugins,
        /*
         * 必须是绝对根路径。
         *
         * 默认的 `./assets/...` 在 `app://./charts/Nap` 刷新时会解析成
         * `app://./charts/assets/...`，文件不存在，协议层回退 index.html，
         * 于是 `<script>` 拿到 `text/html`（"script 需要正确的 mimetype"）。
         */
        base: '/',
        // lucide 是在仓库根新装的依赖，且只在 `packages/canvas` 里被用到。
        // 不显式列进来的话，它是在"编辑器首次被加载"时才被 Vite 发现并预打包的；
        // 那一刻模块图是旧的，会报出很误导的错误（比如 index.ts 缺某个导出）。
        optimizeDeps: {
            include: ['lucide', 'monaco-editor']
        },
        resolve: {
            alias: {
                /*
                 * `monaco-runtime` 是个**逻辑名**，不是真包。
                 *
                 * dev 时解析到 node_modules 里的 `monaco-editor`；prod 时解析到
                 * 那个去 CDN 拉的 shim —— 于是产物里不带 Monaco，只有一行 URL。
                 */
                'monaco-runtime': isDev
                    ? 'monaco-editor'
                    : resolve(__dirname, 'src/monaco-cdn.ts'),

                /*
                 * Monaco 的 TypeScript worker 同理按 mode 分流。
                 *
                 * dev 那边用 Vite 的 `?worker` 打包本地文件；prod 那边不能用
                 * `?worker`（那是构建期后缀，挂在外链 URL 上不生效），改成
                 * `extends Worker` 直接指向 esm.sh。
                 */
                'monaco-ts-worker': resolve(
                    __dirname,
                    isDev
                        ? 'src/monaco-ts-worker.ts'
                        : 'src/monaco-ts-worker-cdn.ts'
                )
            }
        },
        // 静态目录在仓库根（桌面/移动端共用），不在 apps/desktop 里
        publicDir: resolve(REPO_ROOT, 'static'),
        // Tauri 期望的构建产物目录
        build: {
            outDir: 'build',
            emptyOutDir: true,
            minify: false,
            sourcemap: false,
            cssMinify: false,
            target: 'es2022'
        },
        // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
        //
        // 1. prevent Vite from obscuring rust errors
        clearScreen: false,
        // 2. tauri expects a fixed port, fail if that port is not available
        server: {
            /*
             * Electron dev 用独立端口，避免和 Tauri 的 1420 抢。
             * 主进程通过 `VITE_DEV_SERVER_URL` 拿到实际地址。
             */
            port: isElectron ? 1430 : 1420,
            strictPort: true,
            host: host || false,
            hmr: host ? { protocol: 'ws', host, port: 1421 } : undefined,
            watch: {
                // 3. tell Vite to ignore watching `src-tauri`
                ignored: ['**/src-tauri/**'],
                /*
                 * 文件写入不是原子的：agent/编辑器保存 `.grain` 时会先截断再写。
                 * 等文件大小稳定后再触发变更，避免监听在中途读到空内容并把
                 * 空编译结果缓存住（之后 F5 一直 304 都是空的）。
                 */
                awaitWriteFinish: {
                    stabilityThreshold: 120,
                    pollInterval: 30
                }
            }
        },
        define: {
            __APP_VERSION: JSON.stringify(APP_VERSION),
            __PLAYER_VERSION: __playerVersion,
            __CANVAS_EDITOR_VERSION: __canvasEditorVersion,
            __KIPPHI_VERSION: __kipphiVersion,
            __DEPENDENCIES: __dependencies,
            __LICENSE_TEXTS: __licenseTexts,
            'import.meta.env.VITE_BACKEND': isElectron ? "'electron'" : "'tauri'"
        }
    };
});
