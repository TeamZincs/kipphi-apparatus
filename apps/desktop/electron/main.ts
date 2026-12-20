import { app, BrowserWindow, ipcMain, shell, protocol, net, dialog } from "electron";
import * as path from "path";
import * as fs from "fs/promises";
import YAML from "yaml";
import JSZip from "jszip";
import { autoUpdater } from "electron-updater";
import { existsSync, readFileSync, writeFileSync, rmSync } from "fs";
import { spawn, spawnSync } from "node:child_process";

let mainWindow = null;
app.setName("com.zincs.kpa-electron");

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,        // 声明为标准 URI 协议
      secure: true,          // 启用安全上下文（类似 https）
      supportFetchAPI: true, // 允许 fetch 请求
      bypassCSP: false       // 除非必要，否则保持 false
    }
  }
]);


const createWindow = () => {
    mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            /*
     * 用 `__dirname` 而不是 `import.meta.dirname`。
     *
     * main 打包成 **CJS**（见 `vite.config.mts` 里的 `lib.formats`）——
     * `import.meta` 在 CJS 里没有，取出来是 undefined，于是
     * `path.join(undefined, ...)` 直接抛：
     *
     *   TypeError [ERR_INVALID_ARG_TYPE]: The "path" argument must be of type
     *   string. Received undefined
     *
     * 而这个 TypeError 是在 `createWindow()` 里抛的，外面没人 catch ——
     * 表现为窗口不出现 + 一堆 UnhandledPromiseRejectionWarning。
     */
    preload: path.join(__dirname, "../preload/preload.js"),
        },
        autoHideMenuBar: true,
    });

    if (app.isPackaged) {
        // 因为SvelteKit输出的link的href都是/开头，用file协议加载会加载错地方
        // ✅ 新标准：使用 protocol.handle + net.fetch

        protocol.handle('app', async (request) => {
            const url = new URL(request.url);
            /*
             * `url.pathname` 带前导 `/`，`path.join` 在 Windows 上能正常拼；
             * 但中文/空格路径要先解码，否则 existsSync 会假阴性。
             */
            const pathname = decodeURIComponent(url.pathname);
            const filePath = path.join(__dirname, "../../", pathname);

            /*
             * 只有**导航请求**才回退 index.html。
             *
             * 以前是所有找不到的路径都回退，于是 `/charts/assets/xxx.js`
             * 会拿到 index.html 的 `text/html`，浏览器报：
             *   script 需要正确的 mimetype，返回的是 text/html
             * 刷新 SPA 路由后必现。
             */
            const isFileRequest = path.extname(pathname) !== "";
            // Electron 44 能识别 ASAR 根目录，首页请求不能把目录交给 net.fetch。
            const target =
                pathname !== "/" && existsSync(filePath)
                    ? filePath
                    : isFileRequest
                        ? null
                        : path.join(__dirname, "../../index.html");

            if (!target) {
                return new Response("Not Found", {
                    status: 404,
                    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
                });
            }

            /*
             * 必须补 CORS 头。
             *
             * Vite 产出的 `<script type="module" crossorigin>` / `<link
             * rel="stylesheet" crossorigin>` 都带 `crossorigin`，而 `app://`
             * 是自定义协议 —— 没有 `Access-Control-Allow-Origin` 时这些资源
             * 会被按跨域规则拒掉，表现为**样式全丢（顶栏散架）+ 运行时插入的
             * 页面 CSS 也加载不到**。
             *
             * dev 走 `http://localhost:1420`，vite 自带 CORS，所以只在打包后
             * 出现，很难联想到是协议的事。
             */
            const response = await net.fetch(`file://${target}`);
            const headers = new Headers(response.headers);

            headers.set('Access-Control-Allow-Origin', '*');

            /*
             * `Content-Type` 也显式给一遍。
             *
             * `file://` 的类型推断不总是可靠，而 `<link rel="stylesheet">`
             * 拿到非 `text/css` 的响应会**静默忽略**（不报错、不应用）——
             * 表现就是样式全丢但网络面板里全是 200。
             */
            const CONTENT_TYPES: Record<string, string> = {
                '.css': 'text/css',
                '.js': 'text/javascript',
                '.mjs': 'text/javascript',
                '.html': 'text/html',
                '.json': 'application/json',
                '.svg': 'image/svg+xml',
                '.png': 'image/png',
                '.jpg': 'image/jpeg',
                '.ttf': 'font/ttf',
                '.woff2': 'font/woff2',
                '.wav': 'audio/wav',
                '.wasm': 'application/wasm'
            };

            const contentType = CONTENT_TYPES[path.extname(target).toLowerCase()];

            if (contentType) headers.set('Content-Type', contentType);

            return new Response(response.body, {
                status: response.status,
                statusText: response.statusText,
                headers
            });
        });

        // 创建窗口时加载
        console.log("App started.")
        mainWindow.loadURL('app://./').then(() => {
            console.log("first page loaded")
        });
    } else {
        /*
         * dev 地址由 `vite-plugin-electron` 注入；Electron 用 1430，
         * Tauri 仍然在 1420。不要再写死端口。
         */
        mainWindow.loadURL(
            process.env.VITE_DEV_SERVER_URL || "http://localhost:1430"
        );
    }
};

// ============== 目录路径 ==============
let APP_DATA_DIR: string;

function simplifyWindowsPath(targetPath: string): string {
    if (process.platform === "win32" && targetPath.startsWith("\\\\?\\")) {
        const rest = targetPath.slice(4);
        if (/^[A-Za-z]:\\/.test(rest)) return rest;
        if (rest.startsWith("UNC\\")) return "\\\\" + rest.slice(4);
    }
    return targetPath;
}

interface StoragePaths {
    APP_DATA_DIR: string;
    DATA_ROOT: string;
    CHART_DIR: string;
    TRASH_DIR: string;
    RESPACK_DIR: string;
    DOWNLOAD_DIR: string;
}

function storagePathsFromBase(base: string): StoragePaths {
    return {
        APP_DATA_DIR: APP_DATA_DIR,
        DATA_ROOT: base,
        CHART_DIR: path.join(base, "charts"),
        TRASH_DIR: path.join(base, "trash"),
        RESPACK_DIR: path.join(base, "respack"),
        DOWNLOAD_DIR: path.join(base, "downloads"),
    };
}

let customDataRoot: string | null = null;
let legacyChartRoot: string | null = null;
let chartRootLoaded = false;

function chartRootConfigPath(): string {
    return path.join(app.getPath("userData"), "chart-root.json");
}

function loadChartRootConfig(): void {
    if (chartRootLoaded) return;
    chartRootLoaded = true;

    try {
        const raw = JSON.parse(readFileSync(chartRootConfigPath(), "utf-8"));

        if (typeof raw.dataRoot === "string" && raw.dataRoot.trim() && existsSync(raw.dataRoot)) {
            customDataRoot = simplifyWindowsPath(path.resolve(raw.dataRoot));
        } else if (typeof raw.chartRoot === "string" && raw.chartRoot.trim() && existsSync(raw.chartRoot)) {
            legacyChartRoot = simplifyWindowsPath(path.resolve(raw.chartRoot));
        }
    } catch {
        // 没有配置或配置损坏时使用默认目录
    }
}

function saveDataRootConfig(root: string | null): void {
    const file = chartRootConfigPath();

    try {
        if (root) {
            writeFileSync(file, JSON.stringify({ dataRoot: root }, null, 2), "utf-8");
        } else {
            rmSync(file, { force: true });
        }
    } catch (error) {
        console.error("[data-root] 保存数据目录配置失败:", error);
    }
}

function getAppDataDir(): StoragePaths {
    if (!APP_DATA_DIR) {
        APP_DATA_DIR = path.resolve(app.getPath("userData"));
    }

    loadChartRootConfig();

    if (customDataRoot && existsSync(customDataRoot)) {
        return storagePathsFromBase(customDataRoot);
    }

    if (legacyChartRoot && existsSync(legacyChartRoot)) {
        return {
            APP_DATA_DIR,
            DATA_ROOT: legacyChartRoot,
            CHART_DIR: legacyChartRoot,
            TRASH_DIR: path.join(APP_DATA_DIR, "trash"),
            RESPACK_DIR: path.join(APP_DATA_DIR, "respack"),
            DOWNLOAD_DIR: path.join(APP_DATA_DIR, "downloads"),
        };
    }

    return storagePathsFromBase(APP_DATA_DIR);
}

async function migrateDirectory(oldDir: string, newDir: string, excluded: string[] = []) {
    const result = {
        moved: 0,
        skipped: [] as string[],
        errors: [] as string[],
    };

    if (!oldDir || oldDir === newDir || !(await pathExists(oldDir))) return result;

    await ensureDir(newDir);

    let entries;
    try {
        entries = await fs.readdir(oldDir, { withFileTypes: true });
    } catch (error) {
        result.errors.push(`无法读取旧目录: ${error instanceof Error ? error.message : String(error)}`);
        return result;
    }

    for (const entry of entries) {
        if (excluded.includes(entry.name)) continue;

        const src = path.join(oldDir, entry.name);
        const dest = path.join(newDir, entry.name);

        if (await pathExists(dest)) {
            result.skipped.push(entry.name);
            continue;
        }

        try {
            try {
                await fs.rename(src, dest);
            } catch {
                // 跨盘（例如 C: → D:）rename 会失败，退回复制后删除
                await fs.cp(src, dest, { recursive: true });
                await fs.rm(src, { recursive: true, force: true });
            }
            result.moved += 1;
        } catch (error) {
            result.errors.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    return result;
}

async function migrateStorage(oldPaths: StoragePaths, newPaths: StoragePaths) {
    const result = {
        root: newPaths.DATA_ROOT,
        moved: 0,
        skipped: [] as string[],
        errors: [] as string[],
    };
    const categories: [string, keyof StoragePaths, keyof StoragePaths][] = [
        ["charts", "CHART_DIR", "CHART_DIR"],
        ["trash", "TRASH_DIR", "TRASH_DIR"],
        ["respack", "RESPACK_DIR", "RESPACK_DIR"],
        ["downloads", "DOWNLOAD_DIR", "DOWNLOAD_DIR"],
    ];

    for (const [label, oldKey, newKey] of categories) {
        const oldDir = oldPaths[oldKey];
        const newDir = newPaths[newKey];
        const excluded = label === "charts" && oldDir === newPaths.DATA_ROOT
            ? ["charts", "trash", "respack", "downloads"]
            : [];
        const part = await migrateDirectory(oldDir, newDir, excluded);

        result.moved += part.moved;
        result.skipped.push(...part.skipped.map((name) => `${label}/${name}`));
        result.errors.push(...part.errors.map((error) => `${label}/${error}`));
    }

    return result;
}

async function ensureStorageDirs(paths: StoragePaths): Promise<void> {
    await Promise.all([
        ensureDir(paths.CHART_DIR),
        ensureDir(paths.TRASH_DIR),
        ensureDir(paths.RESPACK_DIR),
        ensureDir(paths.DOWNLOAD_DIR),
    ]);
}

async function ensureDir(dirPath: string) {
    try {
        await fs.access(dirPath);
    } catch {
        await fs.mkdir(dirPath, { recursive: true });
    }
}

// ============== 工具函数 ==============
async function pathExists(p) {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
}

async function readDirEntries(dirPath) {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries.map(e => ({ name: e.name, isDirectory: e.isDirectory() }));
}

/** 去掉资源路径里所有 `textures/` 段（KPA 3 资源统一放谱面根目录） */
function stripTexturesSegments(name: string): string {
    return name
        .replace(/\\/g, "/")
        .split("/")
        .filter((segment) => {
            const lower = segment.toLowerCase();

            return segment !== "" && segment !== "." && segment !== ".." && lower !== "textures";
        })
        .join("/");
}

const flattenedCharts = new Set<string>();

/** 把老目录里的 `textures/` 内容下沉到谱面根目录；每个谱面只扫一次 */
async function ensureTexturesFlattened(chartId: string): Promise<void> {
    if (flattenedCharts.has(chartId)) return;

    const { CHART_DIR } = getAppDataDir();
    const chartDir = path.join(CHART_DIR, chartId);

    if (!await pathExists(chartDir)) {
        flattenedCharts.add(chartId);
        return;
    }

    const walk = async (dir: string): Promise<void> => {
        let entries;

        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }

        for (const entry of entries) {
            const abs = path.join(dir, entry.name);

            if (entry.isDirectory()) {
                await walk(abs);
                continue;
            }

            if (!entry.isFile()) continue;

            const rel = path.relative(chartDir, abs).replace(/\\/g, "/");
            const normalized = stripTexturesSegments(rel);

            if (!normalized || normalized === rel) continue;

            const dest = path.join(chartDir, ...normalized.split("/"));

            await ensureDir(path.dirname(dest));

            if (await pathExists(dest)) continue;

            try {
                await fs.rename(abs, dest);
            } catch (error) {
                console.warn(`[textures] 下沉重命名失败: ${rel}`, error);
            }
        }
    };

    try {
        await walk(chartDir);

        const cleanup = async (dir: string): Promise<void> => {
            let entries;

            try {
                entries = await fs.readdir(dir, { withFileTypes: true });
            } catch {
                return;
            }

            for (const entry of entries) {
                if (!entry.isDirectory()) continue;

                const abs = path.join(dir, entry.name);

                await cleanup(abs);

                if (entry.name.toLowerCase() === "textures") {
                    try {
                        if ((await fs.readdir(abs)).length === 0) await fs.rmdir(abs);
                    } catch {
                        // 删不掉就留着
                    }
                }
            }
        };

        await cleanup(chartDir);
    } finally {
        flattenedCharts.add(chartId);
    }
}





// ============== IPC 处理器 ==============

// 查询元目录
ipcMain.handle("fs:queryMeta", async () => {
    const { APP_DATA_DIR, DATA_ROOT, CHART_DIR, TRASH_DIR, RESPACK_DIR, DOWNLOAD_DIR } = getAppDataDir();
    return { APP_DATA_DIR, DATA_ROOT, CHART_DIR, TRASH_DIR, RESPACK_DIR, DOWNLOAD_DIR };
});

ipcMain.handle("fs:dataRootReset", async () => {
    const oldPaths = getAppDataDir();
    customDataRoot = null;
    legacyChartRoot = null;
    saveDataRootConfig(null);

    const defaultPaths = storagePathsFromBase(APP_DATA_DIR);
    await ensureStorageDirs(defaultPaths);

    const migration = await migrateStorage(oldPaths, defaultPaths);
    flattenedCharts.clear();
    return migration;
});

ipcMain.handle("fs:pickDataRoot", async () => {
    const result = await dialog.showOpenDialog({
        properties: ["openDirectory", "createDirectory"],
    });

    if (result.canceled || !result.filePaths[0]) return null;

    const target = simplifyWindowsPath(await fs.realpath(path.resolve(result.filePaths[0])));
    const stat = await fs.stat(target);

    if (!stat.isDirectory()) {
        throw new Error("选择的路径不是目录");
    }

    if (path.dirname(target) === target) {
        throw new Error("不能直接选择磁盘根目录，请选择一个子目录");
    }

    const configFile = chartRootConfigPath();
    const configDir = path.dirname(configFile);

    if (configDir === target || configDir.startsWith(target + path.sep)) {
        throw new Error("不能选择包含应用配置目录的路径");
    }

    const oldPaths = getAppDataDir();
    const oldBase = simplifyWindowsPath(
        await fs.realpath(oldPaths.DATA_ROOT).catch(() => path.resolve(oldPaths.DATA_ROOT))
    );

    if (oldBase !== target && target.startsWith(oldBase + path.sep)) {
        throw new Error("不能选择当前数据目录的子目录，否则无法迁移旧数据");
    }

    const newPaths = storagePathsFromBase(target);
    const migration = await migrateStorage(oldPaths, newPaths);
    await ensureStorageDirs(newPaths);

    customDataRoot = target;
    legacyChartRoot = null;
    saveDataRootConfig(target);
    flattenedCharts.clear();
    return migration;
});

// 查询谱面列表
ipcMain.handle("fs:queryCharts", async () => {
    const { CHART_DIR } = getAppDataDir();
    const charts = await readDirEntries(CHART_DIR);
    const result = [];
    
    for (const chart of charts) {
        if (chart.isDirectory) {
            try {
                const metadata = JSON.parse(await fs.readFile(path.join(CHART_DIR, chart.name, "metadata.json"), "utf-8"));
                const history = await queryChartHistory(chart.name);
                result.push({
                    chartPath: metadata.chart,
                    // 提前拼好，渲染进程不用再拼一次
                    dir: path.join(CHART_DIR, chart.name),
                    identifier: chart.name,
                    title: metadata.title,
                    illustration: metadata.illustration,  // 返回文件名，由前端加载
                    type: metadata.type,
                    lastModified: history?.[history.length - 1]?.time ?? 0,
                });
            } catch (e) {
                console.error(`Failed to read chart ${chart.name}:`, e);
            }
        }
    }
    result.sort((a, b) => b.lastModified - a.lastModified);
    return result;
});

// 查询谱面元数据
ipcMain.handle("fs:queryChartMeta", async (_, chartId) => {
    const { CHART_DIR } = getAppDataDir();
    const filePath = path.join(CHART_DIR, chartId, "metadata.json");
    return JSON.parse(await fs.readFile(filePath, "utf-8"));
});

// 查询谱面历史
async function queryChartHistory(chartId) {
    const { CHART_DIR } = getAppDataDir();
    const filePath = path.join(CHART_DIR, chartId, "history.json");
    if (!await pathExists(filePath)) return null;
    try {
        const history = JSON.parse(await fs.readFile(filePath, "utf-8"));
        return Array.isArray(history) ? history : null;
    } catch {
        return null;
    }
}

ipcMain.handle("fs:queryChartHistory", async (_, chartId) => {
    return queryChartHistory(chartId);
});

// 保存谱面元数据
ipcMain.handle("fs:saveChartMeta", async (_, chartId, metadata) => {
    const { CHART_DIR } = getAppDataDir();
    const filePath = path.join(CHART_DIR, chartId, "metadata.json");
    await fs.writeFile(filePath, JSON.stringify(metadata, null, 2), "utf-8");
});

/** 每次保存都新建一个带时间戳的文件名，历史里靠它区分版本 */
function historyFileName(date) {
    const dateStr = date.toISOString()
        .replace(/:/g, "-")
        .replace(/\./g, "_")
        .replace(/T/g, " ")
        .replace(/Z/g, "");
    return `chart.${dateStr}.kpa2.json`;
}

// 保存谱面（包含历史记录）
ipcMain.handle("fs:saveChart", async (_, chartId, chartData, summary, beutify = false) => {
    const { CHART_DIR } = getAppDataDir();
    const chartMeta = JSON.parse(await fs.readFile(path.join(CHART_DIR, chartId, "metadata.json"), "utf-8"));
    const chartStr = beutify ? JSON.stringify(chartData, null, 2) : JSON.stringify(chartData);

    const date = new Date();
    const chartPath = historyFileName(date);
    chartMeta.chart = chartPath;
    if (chartMeta.type !== "KPA2") chartMeta.type = "KPA2";

    // 保存历史记录
    const historyFile = path.join(CHART_DIR, chartId, "history.json");
    let history = await queryChartHistory(chartId) || [];
    history.push({
        summary,
        filename: chartPath,
        time: date.getTime(),
    });
    await fs.writeFile(historyFile, JSON.stringify(history, null, 2), "utf-8");

    // 保存元数据和谱面
    await fs.writeFile(path.join(CHART_DIR, chartId, "metadata.json"), JSON.stringify(chartMeta, null, 2), "utf-8");
    await fs.writeFile(path.join(CHART_DIR, chartId, chartPath), chartStr, "utf-8");
});

/**
 * 还原到某个历史版本。
 *
 * 和 Tauri 实现保持同一套语义：**复制**成新版本（原文件不动、历史链完整），
 * 并在 `history.json` 里留一条"还原到 xxx"的记录。
 */
ipcMain.handle("fs:restoreChartVersion", async (_, chartId, filename) => {
    const { CHART_DIR } = getAppDataDir();
    const dir = path.join(CHART_DIR, chartId);
    const source = path.join(dir, filename);

    if (!await pathExists(source)) {
        throw new Error(`版本文件不存在：${filename}`);
    }

    const content = await fs.readFile(source, "utf-8");
    const date = new Date();
    const chartPath = historyFileName(date);

    const chartMeta = JSON.parse(await fs.readFile(path.join(dir, "metadata.json"), "utf-8"));
    chartMeta.chart = chartPath;
    chartMeta.type = "KPA2";

    const history = await queryChartHistory(chartId) || [];
    history.push({
        summary: `还原到 ${filename}`,
        filename: chartPath,
        time: date.getTime(),
    });

    await fs.writeFile(path.join(dir, "history.json"), JSON.stringify(history, null, 2), "utf-8");
    await fs.writeFile(path.join(dir, "metadata.json"), JSON.stringify(chartMeta, null, 2), "utf-8");
    await fs.writeFile(path.join(dir, chartPath), content, "utf-8");
});

// 获取谱面数据（JSON）
ipcMain.handle("fs:getChartData", async (_, chartId) => {
    const { CHART_DIR } = getAppDataDir();
    const metadata = JSON.parse(await fs.readFile(path.join(CHART_DIR, chartId, "metadata.json"), "utf-8"));
    const chartData = JSON.parse(await fs.readFile(path.join(CHART_DIR, chartId, metadata.chart), "utf-8"));
    return { chartData, chartType: metadata.type, durationSecs: metadata.durationSecs };
});

// 获取谱面项目（返回 Uint8Array，由前端转换为 Blob）
ipcMain.handle("fs:getChartProjectData", async (_, chartId) => {
    await ensureTexturesFlattened(chartId);

    const { CHART_DIR } = getAppDataDir();
    const metadata = JSON.parse(await fs.readFile(path.join(CHART_DIR, chartId, "metadata.json"), "utf-8"));
    const chartData = JSON.parse(await fs.readFile(path.join(CHART_DIR, chartId, metadata.chart), "utf-8"));

    const musicData = await fs.readFile(path.join(CHART_DIR, chartId, metadata.music));
    const imageData = await fs.readFile(path.join(CHART_DIR, chartId, metadata.illustration));

    /*
     * RPE 的视频 / 特效在 `extra.json` 里，和谱面 JSON 分开。
     *
     * Tauri 的 `getChartProject()` 会读它并传给 `Chart.fromRPEJSON`；
     * Electron 这边漏了，导致 `chart.videos` / `chart.effects` 永远是空的
     * —— 表现就是“谱面能打开，但背景视频一帧都没有”。
     */
    const extraJsonPath = path.join(CHART_DIR, chartId, "extra.json");
    const extraJson = await pathExists(extraJsonPath)
        ? JSON.parse(await fs.readFile(extraJsonPath, "utf-8"))
        : null;

    return {
        chartData,
        chartType: metadata.type,
        durationSecs: metadata.durationSecs,
        extraJson,
        music: musicData,
        illustration: imageData,
    };
});

// 读取谱面文件
ipcMain.handle("fs:readChart", async (_, identifier, filename) => {
    const { CHART_DIR } = getAppDataDir();
    return JSON.parse(await fs.readFile(path.join(CHART_DIR, identifier, filename), "utf-8"));
});

// 读取谱面中的文件（返回 Uint8Array，由前端转换为 Blob）
ipcMain.handle("fs:readAFileInChart", async (_, identifier, filename) => {
    const { CHART_DIR } = getAppDataDir();
    return await fs.readFile(path.join(CHART_DIR, identifier, filename));
});

// 加载谱面中的图片文件（返回 Uint8Array，由前端转换为 Blob）
ipcMain.handle("fs:loadChartImage", async (_, chartId, filename) => {
    const { CHART_DIR } = getAppDataDir();
    const filePath = path.join(CHART_DIR, chartId, filename);
    return await fs.readFile(filePath);
});

// 保存文件到谱面
ipcMain.handle("fs:saveAFileToChart", async (_, identifier, filename, data) => {
    const { CHART_DIR } = getAppDataDir();
    await fs.writeFile(path.join(CHART_DIR, identifier, filename), new Uint8Array(data));
});

// 移入回收站
ipcMain.handle("fs:disposeChart", async (_, identifier) => {
    const { CHART_DIR, TRASH_DIR } = getAppDataDir();
    const source = path.join(CHART_DIR, identifier);
    const target = path.join(TRASH_DIR, identifier);
    await ensureDir(TRASH_DIR);

    try {
        await fs.rename(source, target);
    } catch (error) {
        // 自定义谱面目录可能位于另一个磁盘，跨卷 rename 失败时退回复制后删除
        try {
            await fs.cp(source, target, { recursive: true });
            await fs.rm(source, { recursive: true, force: true });
        } catch {
            throw error;
        }
    }
});

// 获取纹理列表
ipcMain.handle("fs:getTextures", async (_, identifier) => {
    await ensureTexturesFlattened(identifier);

    const { CHART_DIR } = getAppDataDir();
    const chartDir = path.join(CHART_DIR, identifier);
    if (!await pathExists(chartDir)) return [];

    const textures = await readDirEntries(chartDir);
    const names = textures
        .filter(t => !t.isDirectory)
        .map(t => t.name)
        .filter(n => /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(n));

    if (!names.includes("line.png")) names.push("line.png");
    return names;
});

ipcMain.handle("fs:getVideos", async (_, identifier) => {
    await ensureTexturesFlattened(identifier);

    const { CHART_DIR } = getAppDataDir();
    const chartDir = path.join(CHART_DIR, identifier);
    if (!await pathExists(chartDir)) return [];

    const textures = await readDirEntries(chartDir);
    const names = textures
        .filter(t => !t.isDirectory)
        .map(t => t.name)
        .filter(n => /\.(mp4|webm|mov|mkv)$/i.test(n));
    return names;
})

// 上传纹理
ipcMain.handle("fs:uploadTexture", async (_, identifier, name, data) => {
    await ensureTexturesFlattened(identifier);

    const { CHART_DIR } = getAppDataDir();
    const chartDir = path.join(CHART_DIR, identifier);
    await ensureDir(chartDir);

    const relative = stripTexturesSegments(name);
    if (!relative) return;

    const texturePath = path.join(chartDir, ...relative.split("/"));
    await ensureDir(path.dirname(texturePath));
    await fs.writeFile(texturePath, new Uint8Array(data));
});

// 获取纹理
// 获取纹理（返回 Uint8Array，由前端转换）
ipcMain.handle("fs:fetchTexture", async (_, identifier, name) => {
    await ensureTexturesFlattened(identifier);

    const { CHART_DIR } = getAppDataDir();
    const relative = stripTexturesSegments(name);
    if (!relative) return null;

    // KPA 3：直接在谱面根目录找
    const texturePath = path.join(CHART_DIR, identifier, ...relative.split("/"));
    if (!await pathExists(texturePath)) return null;

    return await fs.readFile(texturePath);
});

// ============== 视频 alpha 遮罩 ==============

/*
 * 和 Rust 侧（`src-tauri/src/lib.rs`）同一套逻辑，细节见那边注释。
 *
 * 为什么需要：浏览器里只有 `<video>` 能解出 VP8/VP9 的 alpha，WebCodecs 的
 * `VideoDecoder` 拿到的是 NV12、alpha 在进 JS 之前就没了。所以播放器要靠一条
 * 「亮度 = alpha」的灰度遮罩视频，把 alpha 从颜色流里还原出来。
 *
 * 自己在前端抓帧生成要把源完整播一遍（耗时 ≈ 视频时长），交给这里用 ffmpeg
 * 生成一次、缓存到磁盘，第二次打开就能秒开。
 */

/** EBML 容器头（WebM / MKV） */
const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/** `AlphaMode = 1`：`53 C0 81 01` */
const ALPHA_MODE = Buffer.from([0x53, 0xc0, 0x81, 0x01]);

/** 探测透明通道时读多少字节 */
const PROBE_BYTES = 1024 * 1024;

/** 算内容指纹时首尾各读多少字节 */
const HASH_CHUNK = 1024 * 1024;

let ffmpegOk: boolean | null = null;

/** 正在编码的输出路径（避免同一份被并发 spawn） */
const maskInFlight = new Set<string>();

function ffmpegAvailable(): boolean {
    if (ffmpegOk !== null) return ffmpegOk;

    try {
        const probe = spawnSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5000 });

        ffmpegOk = probe.status === 0;
    } catch {
        ffmpegOk = false;
    }

    return ffmpegOk;
}

/** 只读文件头 1MB：EBML 容器 + `AlphaMode = 1` 才算透明 */
async function looksTransparent(file: string): Promise<boolean> {
    const handle = await fs.open(file, "r");

    try {
        const buffer = Buffer.alloc(PROBE_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, PROBE_BYTES, 0);
        const head = buffer.subarray(0, bytesRead);

        return head.subarray(0, 4).equals(EBML_MAGIC) && head.includes(ALPHA_MODE);
    } finally {
        await handle.close();
    }
}

/**
 * 文件内容指纹：大小 + 首尾各 1MB（FNV-1a 64）。
 *
 * 和 Rust 侧同算法，但两端缓存目录不同，不需要互通。
 */
async function contentHash(file: string): Promise<string> {
    const handle = await fs.open(file, "r");

    try {
        const { size } = await handle.stat();

        let hash = 0xcbf29ce484222325n;

        const mix = (bytes: Buffer): void => {
            for (const byte of bytes) {
                hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
            }
        };

        const sizeBuffer = Buffer.alloc(8);
        sizeBuffer.writeBigUInt64LE(BigInt(size));
        mix(sizeBuffer);

        const head = Buffer.alloc(Math.min(HASH_CHUNK, size));
        const headRead = await handle.read(head, 0, head.length, 0);
        mix(head.subarray(0, headRead.bytesRead));

        if (size > HASH_CHUNK * 2) {
            const tail = Buffer.alloc(HASH_CHUNK);
            const tailRead = await handle.read(tail, 0, HASH_CHUNK, size - HASH_CHUNK);
            mix(tail.subarray(0, tailRead.bytesRead));
        }

        return hash.toString(16).padStart(16, "0");
    } finally {
        await handle.close();
    }
}

/**
 * 解码 alpha 视频要用的解码器，按顺序试。
 *
 * **必须显式指定**。ffmpeg 的原生 VP9 解码器（`vp9 (native)`）**不输出 alpha
 * 平面**，`alphaextract` 会直接报：
 *
 *   [Parsed_alphaextract_0] Requested planes not available.
 *
 * `libvpx-vp9` 解 VP9、`libvpx` 解 VP8，各自只认自己那一档。
 */
const VPX_DECODERS = ["libvpx-vp9", "libvpx"];

/** 跑一次编码。`-c:v` 必须放在 `-i` **之前** —— 它是输入选项 */
async function runMaskEncode(source: string, target: string, decoder: string): Promise<boolean> {
    const ok = await new Promise<boolean>((resolve) => {
        const child = spawn(
            "ffmpeg",
            [
                "-y",
                "-c:v",
                decoder,
                "-i",
                source,
                "-vf",
                "alphaextract",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-crf",
                "18",
                target,
            ],
            { stdio: "ignore" }
        );

        child.on("close", (code) => resolve(code === 0));
        child.on("error", () => resolve(false));
    });

    return ok && (await pathExists(target));
}

function spawnMaskEncode(source: string, target: string): void {
    void (async () => {
        let encoded = false;

        for (const decoder of VPX_DECODERS) {
            // 上一次失败可能留下半个文件
            await fs.rm(target, { force: true });

            if (await runMaskEncode(source, target, decoder)) {
                encoded = true;
                break;
            }
        }

        maskInFlight.delete(target);

        // 全都失败：别留 0 字节文件冒充缓存
        if (!encoded) await fs.rm(target, { force: true });
    })();
}

/**
 * 取（或安排生成）某个视频的 alpha 遮罩。
 *
 * 返回遮罩文件的**字节**（Buffer → 渲染进程拿到 Uint8Array），没有就返回 null。
 * null 的三种情况：ffmpeg 不在 PATH、源不是透明视频、缓存还没生成好（已排队）。
 */
ipcMain.handle("video:fetchMask", async (_, chartDir: string, name: string) => {
    if (!ffmpegAvailable()) return null;

    // KPA 3：去掉 `textures/` 段，直接在谱面根目录找
    const relative = stripTexturesSegments(name);
    if (!relative) return null;

    await ensureTexturesFlattened(path.basename(chartDir));

    const source = path.join(chartDir, ...relative.split("/"));

    if (!await pathExists(source)) return null;

    if (!source) return null;
    if (!(await looksTransparent(source))) return null;

    const hash = await contentHash(source);
    const dir = path.join(app.getPath("cache"), "file-masks");

    await ensureDir(dir);

    const target = path.join(dir, `${hash}.mp4`);

    // 0 字节的是上次失败留下的残骸，不算缓存
    if (await pathExists(target)) {
        const { size } = await fs.stat(target);

        if (size > 0) return await fs.readFile(target);

        await fs.rm(target, { force: true });
    }

    if (!maskInFlight.has(target)) {
        maskInFlight.add(target);
        spawnMaskEncode(source, target);
    }

    return null;
});

// 查询资源包列表
ipcMain.handle("fs:queryRespackList", async () => {
    const { RESPACK_DIR } = getAppDataDir();
    const respacks = await readDirEntries(RESPACK_DIR);
    const result = [];
    
    for (const entry of respacks) {
        if (entry.isDirectory) {
            const metaPath = path.join(RESPACK_DIR, entry.name, "info.yml");
            if (await pathExists(metaPath)) {
                try {
                    const yml = YAML.parse(await fs.readFile(metaPath, "utf-8"));
                    if (yml.name) {
                        result.push({
                            pathname: path.join(RESPACK_DIR, entry.name),
                            name: yml.name,
                            shortPathname: entry.name,
                        });
                    }
                } catch (e) {
                    console.error(e);
                }
            }
        }
    }
    return result;
});

// 获取资源包文件（返回 Uint8Array，由前端转换为 Blob）
ipcMain.handle("fs:getFileInRespack", async (_, respackName, filename) => {
    const { RESPACK_DIR } = getAppDataDir();
    if (respackName === "Default") return null; // 由前端处理
    const filePath = path.join(RESPACK_DIR, respackName, filename);
    if (!await pathExists(filePath)) return null;
    return await fs.readFile(filePath);
});

// 上传资源包
ipcMain.handle("fs:uploadRespack", async (_, respackName, data) => {
    const { RESPACK_DIR } = getAppDataDir();
    const respackPath = path.join(RESPACK_DIR, respackName);
    if (await pathExists(respackPath)) throw new Error("Occupied.");
    
    const zip = await JSZip.loadAsync(data);
    await fs.mkdir(respackPath, { recursive: true });
    
    for (const [name, file] of Object.entries(zip.files)) {
        if (!file.dir) {
            const filePath = path.join(respackPath, name);
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await fs.writeFile(filePath, await file.async("nodebuffer"));
        }
    }
});

// 下载文件
ipcMain.handle("fs:downloadFile", async (_, filename, data, opens = false) => {
    const { DOWNLOAD_DIR } = getAppDataDir();
    await ensureDir(DOWNLOAD_DIR);
    const filePath = path.join(DOWNLOAD_DIR, filename);
    await fs.writeFile(filePath, data);
    if (opens) shell.showItemInFolder(filePath);
});

// 检查谱面目录是否存在
ipcMain.handle("fs:checkChartDirExists", async (_, chartId) => {
    const { CHART_DIR } = getAppDataDir();
    return await pathExists(path.join(CHART_DIR, chartId));
});

// 创建谱面目录
ipcMain.handle("fs:createChartDir", async (_, chartId) => {
    const { CHART_DIR } = getAppDataDir();
    const chartDir = path.join(CHART_DIR, chartId);
    await ensureDir(chartDir);
});

// 保存文本文件到谱面目录
ipcMain.handle("fs:saveTextFile", async (_, chartId, filename, content) => {
    const { CHART_DIR } = getAppDataDir();
    const filePath = path.join(CHART_DIR, chartId, filename);
    await fs.writeFile(filePath, content, "utf-8");
});

// 保存二进制文件到谱面目录
ipcMain.handle("fs:saveBinaryFile", async (_, chartId, filename, data) => {
    const { CHART_DIR } = getAppDataDir();
    const filePath = path.join(CHART_DIR, chartId, filename);
    await fs.writeFile(filePath, new Uint8Array(data));
});

// 创建嵌套目录
ipcMain.handle("fs:createNestedDir", async (_, chartId, subPath) => {
    const { CHART_DIR } = getAppDataDir();
    const dirPath = path.join(CHART_DIR, chartId, subPath);
    await ensureDir(dirPath);
});

// 保存谱面项目
async function handleSaveChartProject(params) {
    const { CHART_DIR } = getAppDataDir();
    const chartDir = path.join(CHART_DIR, params.id);

    // 创建目录
    await ensureDir(chartDir);

    // 构建 metadata
    const metadata = {
        title: params.title,
        chart: `chart.${params.chartType === 'RPE' ? 'rpe' : 'kpa'}.json`,
        music: `music.${params.musicExtension}`,
        illustration: `illustration.${params.illustrationExtension}`,
        type: params.chartType,
        durationSecs: params.durationSecs,
    };

    // 保存 metadata.json
    await fs.writeFile(
        path.join(chartDir, "metadata.json"),
        JSON.stringify(metadata, null, 4),
        "utf-8"
    );

    // 保存谱面
    await fs.writeFile(
        path.join(chartDir, metadata.chart),
        params.chartContent,
        "utf-8"
    );

    // 保存音乐
    await fs.writeFile(
        path.join(chartDir, metadata.music),
        new Uint8Array(params.musicData)
    );

    // 保存插图
    await fs.writeFile(
        path.join(chartDir, metadata.illustration),
        new Uint8Array(params.illustrationData)
    );

    // 保存额外文件
    if (params.extraFiles) {
        for (const file of params.extraFiles) {
            // KPA 3：去掉 `textures/` 段，其它嵌套目录保持原相对路径
            const relative = stripTexturesSegments(file.name);
            if (!relative) continue;

            const filePath = path.join(chartDir, ...relative.split("/"));
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await fs.writeFile(filePath, new Uint8Array(file.data));
        }
    }

    return params.id;
}

// 导入谱面 (使用 saveChartProject)
ipcMain.handle("fs:importChart", async (_, params) => handleSaveChartProject(params));

// 保存谱面项目
ipcMain.handle("fs:saveChartProject", async (_, params) => handleSaveChartProject(params));

// 打开路径（用系统默认应用），只允许应用管理的目录
ipcMain.handle("shell:openPath", async (_, filePath) => {
    const target = simplifyWindowsPath(await fs.realpath(path.resolve(String(filePath ?? ""))));
    const { CHART_DIR, TRASH_DIR, RESPACK_DIR, DOWNLOAD_DIR } = getAppDataDir();
    const roots = await Promise.all(
        [CHART_DIR, TRASH_DIR, RESPACK_DIR, DOWNLOAD_DIR].map(async (root) => {
            try {
                return simplifyWindowsPath(await fs.realpath(root));
            } catch {
                return simplifyWindowsPath(path.resolve(root));
            }
        })
    );
    const allowed = roots.some(
        (root) => target === root || target.startsWith(root + path.sep)
    );

    if (!allowed) {
        throw new Error("路径不在允许打开的目录范围内");
    }

    return shell.openPath(target);
});

// ============== 启动 ==============
const startupPaths = getAppDataDir();
Promise.all([
    ensureDir(startupPaths.APP_DATA_DIR),
    ensureDir(startupPaths.DATA_ROOT),
    ensureStorageDirs(startupPaths),
    app.whenReady()
]).then(() => {
    createWindow();
});

app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ============== 增量更新 ==============

// 配置 autoUpdater 日志
autoUpdater.logger = console;

// 禁用自动下载，让用户手动触发
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;

// 更新状态
let updateAvailable = false;
let updateDownloaded = false;
let updateInfo = null;

// 监听更新事件
autoUpdater.on("checking-for-update", () => {
    mainWindow?.webContents.send("updater:checking");
});

autoUpdater.on("update-available", (info) => {
    updateAvailable = true;
    updateInfo = info;
    // 计算总下载大小和是否为增量更新
    const files = info.files || [];
    const totalSize = files.reduce((sum: number, f: any) => sum + (f.size || 0), 0);
    const hasIncremental = files.some((f: any) => f.isIncremental);
    mainWindow?.webContents.send("updater:available", {
        ...info,
        totalSize,
        isIncremental: hasIncremental,
    });
});

autoUpdater.on("update-not-available", (info) => {
    updateAvailable = false;
    mainWindow?.webContents.send("updater:not-available", info);
});

autoUpdater.on("download-progress", (progress) => {
    mainWindow?.webContents.send("updater:progress", progress);
});

autoUpdater.on("update-downloaded", (info) => {
    updateDownloaded = true;
    mainWindow?.webContents.send("updater:downloaded", info);
});

autoUpdater.on("error", (err) => {
    mainWindow?.webContents.send("updater:error", err.message);
});

// IPC: 检查更新
ipcMain.handle("updater:check", async () => {
    if (!app.isPackaged) {
        // 开发环境不检查更新
        return { checking: false, reason: "development" };
    }
    try {
        const result = await autoUpdater.checkForUpdates();
        return { checking: true, updateInfo: result?.updateInfo };
    } catch (error) {
        return { checking: false, error: error.message };
    }
});

// IPC: 下载更新
ipcMain.handle("updater:download", async () => {
    if (!updateAvailable) {
        return { success: false, error: "No update available" };
    }
    try {
        await autoUpdater.downloadUpdate();
        return { success: true };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

// IPC: 安装更新并重启
ipcMain.handle("updater:install", () => {
    if (!updateDownloaded) {
        return { success: false, error: "Update not downloaded" };
    }
    autoUpdater.quitAndInstall(false, true);
    return { success: true };
});

// IPC: 获取更新状态
ipcMain.handle("updater:status", () => {
    return {
        updateAvailable,
        updateDownloaded,
        updateInfo
    };
});

// // 应用启动后自动检查更新
// app.whenReady().then(() => {
//     // 延迟几秒检查，避免影响启动
//     setTimeout(() => {
//         if (app.isPackaged) {
//             autoUpdater.checkForUpdates().catch(console.error);
//         }
//     }, 3000);
// });
