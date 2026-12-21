import { invoke } from "@tauri-apps/api/core";
import { appDataDir, dirname, join } from "@tauri-apps/api/path";
import { exists, readDir, readTextFile, mkdir, readFile, writeFile, rename, remove, writeTextFile } from "@tauri-apps/plugin-fs";

import YAML from "yaml";

import { getExtensionFromName, getMimeTypeFromName } from "../mime";
import {
    commonArchiveBase,
    safeArchiveRelativePath,
} from "../archive-paths";
import { Chart, type ChartDataKPA, type ChartDataKPA2, type ChartDataRPE, type PhiraExtraJson } from "kipphi";
import { unzip } from "../uncompress";

export interface ChartMetadata {
    title: string;
    chart: string;
    music: string;
    illustration: string;
    type: "KPA1" | "KPA2" | "RPE";
    durationSecs: number;
}

export interface ChartHistoryEntry {
    time: number;
    summary: string;
    filename: string;
}

export enum _ReturnType {
    u8,
    blob,
    arrayBuffer,
    imageBmp
}

export type NonImageReturnType = _ReturnType.u8 | _ReturnType.blob | _ReturnType.arrayBuffer;

// 注：`Uint8Array<ArrayBuffer>` 是 TS 5.7+ 的泛型写法，这里两边都用 5.6，去掉类型参数
export type TypeMap<RT extends _ReturnType> = RT extends _ReturnType.u8 ? Uint8Array :
RT extends _ReturnType.blob ? Blob :
RT extends _ReturnType.arrayBuffer ? ArrayBuffer :
RT extends _ReturnType.imageBmp ? ImageBitmap :
null;

const returningFromU8 = async <RT extends _ReturnType>(u8Arr: Uint8Array, type: RT, mime: string): Promise<TypeMap<RT> > =>
    type === _ReturnType.u8 ? u8Arr as TypeMap<RT> :
    type === _ReturnType.blob ? new Blob([u8Arr], { type: mime }) as TypeMap<RT> :
    type === _ReturnType.arrayBuffer ? u8Arr.buffer as TypeMap<RT> :
    type === _ReturnType.imageBmp ? await createImageBitmap(new Blob([u8Arr], { type: mime })) as TypeMap<RT> :
    null;

type ChartHistory = ChartHistoryEntry[];


let APP_DATA_DIR: string;
let CHART_DIR: string;
let TRASH_DIR: string;
let RESPACK_DIR: string;
let DOWNLOAD_DIR: string;
let DATA_ROOT: string;

interface StoragePathsDto {
    dataRoot: string;
    chartDir: string;
    trashDir: string;
    respackDir: string;
    downloadDir: string;
}

/** 当前数据根目录及四个子目录：优先读取 Rust 侧配置，失败则回退默认 appdata 布局 */
async function resolveStoragePaths(appData: string): Promise<StoragePathsDto> {
    try {
        const paths = await invoke<StoragePathsDto>("storage_paths_get");

        if (paths?.chartDir) return paths;
    } catch (error) {
        console.warn("[fs] 读取数据目录失败，使用默认目录", error);
    }

    return {
        dataRoot: appData,
        chartDir: await join(appData, "charts"),
        trashDir: await join(appData, "trash"),
        respackDir: await join(appData, "respack"),
        downloadDir: await join(appData, "downloads")
    };
}

/**
 * 查询应用数据目录、谱面目录和谱面回收站目录。
 * @returns 
 */
export async function queryMeta() {
    if (typeof APP_DATA_DIR !== "string") {
        APP_DATA_DIR = await appDataDir();
    }

    if (typeof CHART_DIR !== "string") {
        const paths = await resolveStoragePaths(APP_DATA_DIR);

        DATA_ROOT = paths.dataRoot;
        CHART_DIR = paths.chartDir;
        TRASH_DIR = paths.trashDir;
        RESPACK_DIR = paths.respackDir;
        DOWNLOAD_DIR = paths.downloadDir;
    }

    return {
        APP_DATA_DIR, DATA_ROOT, CHART_DIR, TRASH_DIR, RESPACK_DIR, DOWNLOAD_DIR
    }
}

/** 让数据目录、列表缓存和 textures 扁平化缓存失效 */
function resetChartRootCache(): void {
    DATA_ROOT = undefined;
    CHART_DIR = undefined;
    TRASH_DIR = undefined;
    RESPACK_DIR = undefined;
    DOWNLOAD_DIR = undefined;
    chartsCache = null;
    flattenedCharts.clear();
}

/** 当前谱面根目录 */
export async function getChartRoot(): Promise<string> {
    return (await queryMeta()).CHART_DIR;
}

export interface DataRootChangeResult {
    root: string;
    moved: number;
    skipped: string[];
    errors: string[];
}

/**
 * 选择并应用自定义数据根目录（charts / trash / respack / downloads 都放在它下面）。
 *
 * 目录选择器、校验、迁移旧数据、动态授权和持久化全部在 Rust 侧完成，前端传不了任意路径。
 * 用户取消时返回 null。
 */
export async function pickDataRoot(): Promise<DataRootChangeResult | null> {
    const result = await invoke<DataRootChangeResult | null>("pick_data_root");

    if (!result) return null;

    resetChartRootCache();
    return result;
}

/** 恢复默认数据根目录，并把当前目录里的数据移回默认目录 */
export async function resetDataRoot(): Promise<DataRootChangeResult> {
    const result = await invoke<DataRootChangeResult>("data_root_reset");
    resetChartRootCache();
    return result;
}

/**
 * 谱面目录的绝对路径。
 *
 * 拼字符串而不是 `join(...)` —— `join` 是 tauri 的 IPC 调用（一次几百微秒），
 * 而这个函数在渲染贴图、视频、脚本时会被反复调用。`queryMeta()` 本身有缓存，
 * 所以这里实际上只有一次字符串拼接。
 */
export async function getPathOfChart(chartIdentifier: string) {
    const { CHART_DIR } = await queryMeta();
    return `${CHART_DIR}/${chartIdentifier}`;
}

export async function getTexturePathOf(chartIdentifier: string) {
    // KPA 3：贴图 / 视频直接放谱面根目录
    return await getPathOfChart(chartIdentifier);
}




/** 列表里的一项 */
export interface ChartInfo {
    chartPath: string;
    /** 谱面目录的绝对路径 —— 前端直接拿去「打开文件夹」，不用再拼 */
    dir: string;
    identifier: string;
    title: string;
    image: Blob;
    type: "KPA1" | "KPA2" | "RPE";
    lastModified: number;
}

/**
 * 谱面列表缓存。
 *
 * 每次刷新都要为每张谱面读 `metadata.json` + `history.json` + 插图 —— 谱面一多
 * 就是上百次 IPC。增删改之后调 `invalidateCharts()` 让它失效。
 */
let chartsCache: ChartInfo[] | null = null;

/** 增删改之后调一次，下次 `queryCharts()` 才会重新读盘 */
export function invalidateCharts(): void {
    chartsCache = null;
    flattenedCharts.clear();
}

/**
 * 去掉资源路径里所有 `textures/` 段。
 *
 * KPA 3 统一把贴图/视频放谱面根目录；老谱面和压缩包里的 `textures/xxx`
 * 都按根目录的 `xxx` 处理。`..`、`.` 和空段一并清掉，避免路径跳出谱面目录。
 */
export function stripTexturesSegments(name: string): string {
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

async function ensureTexturesFlattened(chartId: string): Promise<void> {
    if (flattenedCharts.has(chartId)) return;

    const { CHART_DIR } = await queryMeta();
    const chartDir = `${CHART_DIR}/${chartId}`;

    if (!await exists(chartDir)) {
        flattenedCharts.add(chartId);
        return;
    }

    const walk = async (relDir: string): Promise<void> => {
        const abs = relDir ? `${chartDir}/${relDir}` : chartDir;
        let entries;

        try {
            entries = await readDir(abs);
        } catch {
            return;
        }

        for (const entry of entries) {
            const rel = relDir ? `${relDir}/${entry.name}` : entry.name;

            if (entry.isDirectory) {
                await walk(rel);
                continue;
            }

            if (!entry.isFile) continue;

            const normalized = stripTexturesSegments(rel);

            if (!normalized || normalized === rel) continue;

            const dest = `${chartDir}/${normalized}`;
            const slash = normalized.lastIndexOf("/");

            if (slash > 0) {
                await mkdir(`${chartDir}/${normalized.slice(0, slash)}`, { recursive: true });
            }

            if (await exists(dest)) continue;

            try {
                await rename(`${chartDir}/${rel}`, dest);
            } catch (error) {
                console.warn(`[textures] 下沉重命名失败: ${rel}`, error);
            }
        }
    };

    try {
        await walk("");

        // 只删已经空掉的 textures 目录；有重命名失败的文件就留着，不丢数据
        const cleanup = async (relDir: string): Promise<void> => {
            const abs = relDir ? `${chartDir}/${relDir}` : chartDir;
            let entries;

            try {
                entries = await readDir(abs);
            } catch {
                return;
            }

            for (const entry of entries) {
                if (!entry.isDirectory) continue;

                const rel = relDir ? `${relDir}/${entry.name}` : entry.name;

                await cleanup(rel);

                if (entry.name.toLowerCase() === "textures") {
                    try {
                        if ((await readDir(`${chartDir}/${rel}`)).length === 0) {
                            await remove(`${chartDir}/${rel}`, { recursive: true });
                        }
                    } catch {
                        // 删不掉就留着，不影响查找
                    }
                }
            }
        };

        await cleanup("");
    } finally {
        flattenedCharts.add(chartId);
    }
}

export async function queryCharts(
    options: { refresh?: boolean } = {},
): Promise<ChartInfo[]> {
    if (!options.refresh && chartsCache) return chartsCache;

    const {APP_DATA_DIR, CHART_DIR} = await queryMeta();

    /*
     * 目录在就不碰。
     *
     * 原来无条件 `exists` 两次 —— 正常路径（目录一直在）白花两个 IPC。
     */
    if (!await exists(CHART_DIR)) {
        await mkdir(CHART_DIR, { recursive: true });
    }

    const charts = await readDir(CHART_DIR);
    const chartInfos: ChartInfo[] = [];
    for (const chart of charts) {
        if (!chart.isDirectory) continue;

        const name = chart.name;

        try {
            const metadata = await readTextFile(`${CHART_DIR}/${name}/metadata.json`);
            const history = await queryChartHistory(name);
            const metadataJson = JSON.parse(metadata) as ChartMetadata;
            chartInfos.push({
                chartPath: metadataJson.chart,
                // 提前拼好，前端不用再调一次 `getPathOfChart`
                dir: `${CHART_DIR}/${name}`,
                identifier: name,
                title: metadataJson.title,
                image: new Blob(
                    [await readFile(`${CHART_DIR}/${name}/${metadataJson.illustration}`)],
                { type: `image/${getExtensionFromName(metadataJson.illustration)}`}),
                type: metadataJson.type,
                lastModified: history?.[history.length - 1]?.time ?? 0
            });
        } catch (error) {
            // 自定义谱面根目录里可能有普通文件夹（或缺少 metadata 的目录），跳过即可
            console.warn(`[charts] 跳过无法识别的目录: ${name}`, error);
        }
    }
    chartInfos.sort((a, b) => b.lastModified - a.lastModified);

    chartsCache = chartInfos;

    return chartInfos;
}

export async function queryChartMeta(chartId: string) {
    const CHART_DIR = (await queryMeta()).CHART_DIR
    const filePath = await join(CHART_DIR, chartId, "metadata.json");
    const metadata = JSON.parse(await readTextFile(filePath)) as ChartMetadata;
    return metadata;
}

export async function queryChartHistory(chartId: string): Promise<ChartHistory> {
    const CHART_DIR = (await queryMeta()).CHART_DIR;
    const filePath = await join(CHART_DIR, chartId, "history.json");
    if (!await exists(filePath)) {
        return null;
    }
    const fileContent = await readTextFile(filePath);
    try {
        const history = JSON.parse(fileContent) as ChartHistory;
        if (!Array.isArray(history)) {
            return null;
        }
        return history;
    } catch (e) {
        if (e instanceof SyntaxError) {
            console.error("History file is not a valid JSON:", fileContent)
            return null;
        }
        throw e;
    }
}

export async function saveChartMeta(chartId: string, metadata: ChartMetadata) {
    const CHART_DIR = (await queryMeta()).CHART_DIR;
    const filePath = await join(CHART_DIR, chartId, "metadata.json");
    await writeTextFile(filePath, JSON.stringify(metadata, null, 2));
}

async function saveChartHistoryEntry(chartId: string, entry: ChartHistoryEntry) {
    const CHART_DIR = (await queryMeta()).CHART_DIR;
    const filePath = await join(CHART_DIR, chartId, "history.json");
    let history = await queryChartHistory(chartId);
    if (history) {
        history.push(entry);
    } else {
        history = [entry];
    }

    await writeTextFile(filePath, JSON.stringify(history, null, 2));
}

/** 每次保存都新建一个带时间戳的文件名，历史里靠它区分版本 */
function historyFilename(date: Date): string {
    const dateStr = date.toISOString()
        .replace(/\:/g, "-")
        .replace(/\./g, "_")
        .replace(/T/g, " ")
        .replace(/Z/g, "");
    return `chart.${dateStr}.kpa2.json`;
}

export async function saveChart(chartId: string, chart: Chart, summary: string, beutify = false) {
    const chartMeta = await queryChartMeta(chartId);
    const CHART_DIRECTORY = CHART_DIR || (await queryMeta()).CHART_DIR;
    const chartStr = beutify ? JSON.stringify(chart.dumpKPA(), null, 2) : JSON.stringify(chart.dumpKPA());

    const date = new Date();
    const chartPath = historyFilename(date);
    chartMeta.chart = chartPath;

    if (chartMeta.type !== "KPA2") {
        chartMeta.type = "KPA2";
    }

    await saveChartHistoryEntry(chartId, {
        summary,
        filename: chartPath,
        time: date.getTime()
    });
    
    await saveChartMeta(chartId, chartMeta);
    const filePath = await join(CHART_DIRECTORY, chartId, chartPath);
    console.log("Chart saved to", filePath);
    await writeTextFile(filePath, chartStr);
}

/**
 * 把历史里的某个版本还原成当前版本。
 *
 * 做法是**复制**成一个新版本，而不是把 `metadata.chart` 指回去：
 *   · 原文件一份不动，历史链完整；
 *   · 「还原」本身也会在 `history.json` 里留一条，事后能看出来做过什么。
 *
 * @param chartId 谱面 ID（目录名）
 * @param filename 历史条目里的 `filename`，即那次保存产生的文件名
 */
export async function restoreChartVersion(
    chartId: string,
    filename: string
): Promise<void> {
    const chartDir = (await queryMeta()).CHART_DIR;
    const dir = await join(chartDir, chartId);
    const source = await join(dir, filename);

    if (!await exists(source)) {
        throw new Error(`版本文件不存在：${filename}`);
    }

    const content = await readTextFile(source);
    const date = new Date();
    const chartPath = historyFilename(date);

    const chartMeta = await queryChartMeta(chartId);
    chartMeta.chart = chartPath;
    chartMeta.type = "KPA2";

    await saveChartHistoryEntry(chartId, {
        summary: `还原到 ${filename}`,
        filename: chartPath,
        time: date.getTime()
    });

    await saveChartMeta(chartId, chartMeta);
    await writeTextFile(await join(dir, chartPath), content);
}

interface ChartStruct<RT extends NonImageReturnType = _ReturnType.blob> {
    chart: Chart;
    music: TypeMap<RT>;
    illustration: TypeMap<RT>;
}

/**
 * 获取谱面项目（谱面对象，音乐和背景资源）。
 * @param chartId 
 * @param returning 使用此参数指定返回的音乐背景资源类型
 * @returns 
 */
export async function getChartProject<RT extends NonImageReturnType = _ReturnType.blob>(chartId: string, returning?: RT): Promise<ChartStruct<RT>> {
    await ensureTexturesFlattened(chartId);

    const metadata = await queryChartMeta(chartId);
    const chartPath = await join(CHART_DIR, chartId, metadata.chart);
    const extraJsonPath = await join(CHART_DIR, chartId, "extra.json");
    const chartType = metadata.type;
    const musicPath = metadata.music;
    const illustrationPath = metadata.illustration;
    const chartData = JSON.parse(await readTextFile(chartPath)) as ChartDataRPE | ChartDataKPA | ChartDataKPA2;
    const extraJson = await exists(extraJsonPath) ? JSON.parse(await readTextFile(extraJsonPath)) as PhiraExtraJson : null;
    const chart = chartType === "RPE"
        ? Chart.fromRPEJSON(chartData as ChartDataRPE, metadata.durationSecs, extraJson)
        : Chart.fromKPAJSON(chartData as ChartDataKPA | ChartDataKPA2);
    const music = await readAFileInChart(
        chartId,
        musicPath,
        getMimeTypeFromName(musicPath),
        returning
    );
    const illustration = await readAFileInChart(
        chartId,
        illustrationPath,
        getMimeTypeFromName(illustrationPath),
        returning
    );
    return {
        chart,
        music,
        illustration,
    }
}

export async function getChart(chartId: string): Promise<Chart> {
    const metadata = await queryChartMeta(chartId);
    const chartPath = await join(CHART_DIR, chartId, metadata.chart);
    const chartType = metadata.type;
    
    const chartData = JSON.parse(await readTextFile(chartPath)) as ChartDataRPE | ChartDataKPA | ChartDataKPA2;
    const chart = chartType === "RPE"
        ? Chart.fromRPEJSON(chartData as ChartDataRPE, metadata.durationSecs)
        : Chart.fromKPAJSON(chartData as ChartDataKPA | ChartDataKPA2);
    return chart;
}

export async function readAFileInChart<RT extends _ReturnType = _ReturnType.blob>(identifier: string, filename: string, mimeType: string, returning?: RT) {
    returning = returning || _ReturnType.blob as RT;
    const CHART_DIRECTORY = CHART_DIR || (await queryMeta()).CHART_DIR;
    return returningFromU8(
        await readFile(await join(CHART_DIRECTORY, identifier, filename)),
        returning,
        mimeType
    );
}

export async function readChart(identifier: string, filename: string) {
    const CHART_DIRECTORY = CHART_DIR || (await queryMeta()).CHART_DIR;
    return JSON.parse(await readTextFile(await join(CHART_DIRECTORY, identifier, filename))) as ChartDataRPE | ChartDataKPA | ChartDataKPA2;
}

export async function saveAFileToChart(identifier: string, filename: string, blob: Blob) {
    const CHART_DIRECTORY = CHART_DIR || (await queryMeta()).CHART_DIR;
    const filePath = await join(CHART_DIRECTORY, identifier, filename);
    await writeFile(filePath, new Uint8Array(await blob.arrayBuffer()));
}



export function parseInfoTxt(infoTxt: string) {
    const lines = infoTxt.split("\n");
    const info: Record<string, string>= {};
    for (const line of lines) {
        // 第一行是#
        if (line.startsWith("#")) {
            continue;
        }
        if (line.trim() === "") {
            continue;
        }
        const [key, value] = line.split(":");
        if (!key || !value) {
            console.log(`Invalid line: '${line}'d`);
            continue;
        }
        info[key.trim()] = value.trim();
    }
    return info;
}

/**
 * 解析未解码的原始字节序列。
 * 
 * 先尝试UTF-8解码，如果失败，则尝试GBK解码。
 * 
 * 如果GBK解码失败，则抛出错误。
 * @param raw 
 * @returns 
 */
export function parseRawInfoTxt(raw: Uint8Array | ArrayBuffer) {
    let infoTxt: string;
    try {
        infoTxt = new TextDecoder("utf-8", {fatal: true}).decode(raw);
    } catch (error) {
        // https://developer.mozilla.org/zh-CN/docs/Web/API/TextDecoder/fatal
        if (!(error instanceof TypeError)) {
            throw error;
        }
        infoTxt = new TextDecoder("gbk", {fatal: true}).decode(raw);
    }
    return parseInfoTxt(infoTxt);
}


async function copyDirectory(src: string, dest: string): Promise<void> {
    await mkdir(dest, { recursive: true });

    const entries = await readDir(src);

    for (const entry of entries) {
        const from = `${src}/${entry.name}`;
        const to = `${dest}/${entry.name}`;

        if (entry.isDirectory) {
            await copyDirectory(from, to);
        } else if (entry.isFile) {
            await writeFile(to, await readFile(from));
        }
    }
}

/**
 * 将一张谱面移入回收站。
 * @param identifier 
 */
export async function disposeChart(identifier: string) {
    const CHART_DIRECTORY = CHART_DIR || (await queryMeta()).CHART_DIR;
    const TRASH_DIRECTORY = TRASH_DIR || (await queryMeta()).TRASH_DIR;
    if (!await exists(TRASH_DIRECTORY)) {
        await mkdir(TRASH_DIRECTORY, { recursive: true });
    }
    const chartPath = await join(CHART_DIRECTORY, identifier);
    const trashPath = await join(TRASH_DIRECTORY, identifier);

    try {
        await rename(chartPath, trashPath);
    } catch (error) {
        /*
         * 自定义谱面根目录可能和 appdata 不在同一个分区，rename 会报跨卷错误。
         * 退回到递归复制再删除源目录。
         */
        try {
            await copyDirectory(chartPath, trashPath);
            await remove(chartPath, { recursive: true });
        } catch {
            throw error;
        }
    }
}

export async function getTextures(identifier: string): Promise<string[]> {
    await ensureTexturesFlattened(identifier);

    const CHART_DIRECTORY = CHART_DIR || (await queryMeta()).CHART_DIR;
    const chartDir = await join(CHART_DIRECTORY, identifier);
    if (!await exists(chartDir)) {
        return [];
    }
    const textures = await readDir(chartDir);

    const names = textures
        .filter(texture => texture.isFile)
        .map(file => file.name)
        .filter(name => name.match(/\.(png|jpg|jpeg|gif|webp|svg)$/i));
    if (!names.includes("line.png")) {
        names.push("line.png");
    }
    return names;
}

export async function getVideos(identifier: string): Promise<string[]> {
    await ensureTexturesFlattened(identifier);

    const CHART_DIRECTORY = CHART_DIR || (await queryMeta()).CHART_DIR;
    const chartDir = await join(CHART_DIRECTORY, identifier);
    if (!await exists(chartDir)) {
        return [];
    }
    const textures = await readDir(chartDir);

    const names = textures
        .filter(texture => texture.isFile)
        .map(file => file.name)
        .filter(name => name.match(/\.(mp4|webm|mov|mkv)$/i));
    return names;
}

export async function uploadTexture(identifier: string, texture: File) {
    await ensureTexturesFlattened(identifier);

    const CHART_DIRECTORY = CHART_DIR || (await queryMeta()).CHART_DIR;
    const chartDir = await join(CHART_DIRECTORY, identifier);
    if (!await exists(chartDir)) {
        await mkdir(chartDir, { recursive: true });
    }
    const relative = stripTexturesSegments(texture.name);
    if (!relative) return;

    const texturePath = await join(chartDir, relative);
    const parentDir = await dirname(texturePath);
    if (parentDir && !await exists(parentDir)) {
        await mkdir(parentDir, { recursive: true });
    }
    await writeFile(texturePath, new Uint8Array(await texture.arrayBuffer()));
}

export async function fetchTexture<RT extends _ReturnType = _ReturnType.imageBmp>(identifier: string, name: string, returning?: RT): Promise<TypeMap<RT> | null> {
    returning = returning ?? _ReturnType.imageBmp as RT;
    await ensureTexturesFlattened(identifier);

    const CHART_DIRECTORY = CHART_DIR || (await queryMeta()).CHART_DIR;
    const thisChartDir = await join(CHART_DIRECTORY, identifier);
    const relative = stripTexturesSegments(name);
    if (!relative) return null;

    {
        const texturePath = await join(thisChartDir, relative);
        if (await exists(texturePath)) {
            return await returningFromU8(await readFile(texturePath), returning, getMimeTypeFromName(relative));
        }
    }
    return null
}

/**
 * 取视频的 alpha 遮罩（可能还没生成）。
 *
 * 浏览器里只有 `<video>` 能解出 VP8/VP9 的 alpha，WebCodecs 的 `VideoDecoder`
 * 拿到的是 NV12。所以播放器要靠一条「亮度 = alpha」的灰度遮罩视频还原。
 * 遮罩由后端用 ffmpeg 生成一次、缓存在 `<cache>/file-masks/<hash>.mp4`。
 *
 * @returns 遮罩字节；`null` 表示没有可用遮罩（ffmpeg 不在 PATH / 源不是透明
 *   视频 / 还没生成好）。**第一次调用没拿到时，后端已经在编了**，下次进来就有。
 */
export async function fetchVideoMask(
    chartDir: string,
    name: string,
): Promise<Uint8Array | null> {
    try {
        // Rust 侧只回路径：二进制走 IPC 会被序列化成数组，几十 MB 很慢
        const path = await invoke<string | null>("video_mask_path", { chartDir, name });

        if (!path) return null;

        return await readFile(path);
    } catch (error) {
        /*
         * 权限不足 / 文件损坏都会走到这里。**不要静默** —— 之前没日志，
         * 表现为"遮罩明明生成了但前端读不到"，完全无从下手。
         *
         * 最常见的原因是 `capabilities` 没授权对应的根：缓存写在
         * `app_cache_dir()`（`%LOCALAPPDATA%`），而 `fs:allow-appdata-*`
         * 只管 `%APPDATA%`。
         */
        console.warn("[video-mask] 读取失败", error);

        return null;
    }
}

export interface RespackEntry {
    pathname: string;
    shortPathname: string;
    name: string;
}

export async function queryRespackList() {
    const RESPACK_DIRECTORY = RESPACK_DIR || (await queryMeta()).RESPACK_DIR;
    if (!await exists(RESPACK_DIRECTORY)) {
        await mkdir(RESPACK_DIRECTORY);
    }
    const respacks = await readDir(RESPACK_DIRECTORY);
    const filtered: RespackEntry[] = [];
    for (const entry of respacks) {
        if (!entry.isDirectory) {
            continue;
        }
        const metaPath = await join(RESPACK_DIRECTORY, entry.name, "info.yml")
        if (await exists(metaPath)) {
            const ymlContent = await readTextFile(metaPath);
            try {
                const respackMetadata = YAML.parse(ymlContent);
                if (respackMetadata.name) {
                    filtered.push({
                        pathname: await join(RESPACK_DIRECTORY, entry.name),
                        name: respackMetadata.name,
                        shortPathname: entry.name
                    });
                }
            } catch (e) {
                console.error(e);
            }
        }
    }
    return filtered;
}

export async function getFileInRespack(respackName: string, filename: string) {
    if (respackName === "Default") {
        return await (await fetch("/default/" + filename)).blob();
    }
    const RESPACK_DIRECTORY = RESPACK_DIR || (await queryMeta()).RESPACK_DIR;
    const respackPath = await join(RESPACK_DIRECTORY, respackName);
    if (!await exists(respackPath)) {
        throw new Error("资源包不存在")
    }
    const resPath =  await join(respackPath, filename);
    if (!await exists(resPath)) {
        return null;
    }
    return new Blob([await readFile(resPath)])
}

export async function uploadRespack(respackName: string, zipFile: Blob) {
    if (
        !respackName ||
        respackName === "." ||
        respackName === ".." ||
        /[\\/]/.test(respackName)
    ) {
        throw new Error("Invalid resource pack name.");
    }

    const RESPACK_DIRECTORY = RESPACK_DIR || (await queryMeta()).RESPACK_DIR;
    const respackPath = await join(RESPACK_DIRECTORY, respackName);
    const unzipped = await unzip(zipFile);
    if (!unzipped.success) {
        throw new Error("Decompression failed.");
    }
    if (await exists(respackPath)) {
        throw new Error("Occupied.");
    }

    // 兼容「外面多包一层文件夹」的 zip，同时挡掉 zip-slip 路径。
    const base = commonArchiveBase(unzipped.files, "info.yml");
    const files: Array<{ relative: string; buffer: ArrayBuffer }> = [];

    for (const entry of unzipped.files) {
        const relative = safeArchiveRelativePath(entry.name, base);

        if (relative) {
            files.push({ relative, buffer: entry.buffer });
        }
    }

    const infoFile = files.find((file) => file.relative === "info.yml");

    if (!infoFile) {
        throw new Error("Invalid resource pack: missing info.yml");
    }

    let info: { name?: string } | null = null;

    try {
        info = YAML.parse(new TextDecoder().decode(infoFile.buffer)) as {
            name?: string;
        } | null;
    } catch {
        throw new Error("Invalid resource pack: invalid info.yml");
    }

    if (!info?.name) {
        throw new Error("Invalid resource pack: missing name in info.yml");
    }

    await mkdir(respackPath, { recursive: true });

    for (const file of files) {
        const target = await join(respackPath, ...file.relative.split("/"));

        await mkdir(await dirname(target), { recursive: true });
        await writeFile(target, new Uint8Array(file.buffer));
    }
}

export async function downloadFile(filename: string, file: Uint8Array, opens: boolean = false) {
    const downloadDirectory = DOWNLOAD_DIR || (await queryMeta()).DOWNLOAD_DIR;
    if (!await exists(downloadDirectory)) {
        await mkdir(downloadDirectory);
    }
    await writeFile(await join(downloadDirectory, filename), file);
    if (opens) openPath(downloadDirectory);
}

// ============== 谱面创建/导入函数 ==============

/**
 * 检查谱面目录是否存在
 */
export async function checkChartDirExists(chartId: string): Promise<boolean> {
    const { CHART_DIR } = await queryMeta();
    return await exists(await join(CHART_DIR, chartId));
}

/**
 * 创建谱面目录
 */
export async function createChartDir(chartId: string): Promise<void> {
    const { CHART_DIR } = await queryMeta();
    const chartDir = await join(CHART_DIR, chartId);
    if (!await exists(chartDir)) {
        await mkdir(chartDir, { recursive: true });
    }
}

/**
 * 保存文本文件到谱面目录
 */
export async function saveTextFile(chartId: string, filename: string, content: string): Promise<void> {
    const { CHART_DIR } = await queryMeta();
    const filePath = await join(CHART_DIR, chartId, filename);
    await writeTextFile(filePath, content);
}

/**
 * 保存二进制文件到谱面目录
 */
export async function saveBinaryFile(chartId: string, filename: string, data: Uint8Array | ArrayBuffer): Promise<void> {
    const { CHART_DIR } = await queryMeta();
    const filePath = await join(CHART_DIR, chartId, filename);
    await writeFile(filePath, data instanceof ArrayBuffer ? new Uint8Array(data) : data);
}

/**
 * 创建嵌套目录（用于解压存档时创建子目录）
 */
export async function createNestedDir(chartId: string, subPath: string): Promise<void> {
    const { CHART_DIR } = await queryMeta();
    const dirPath = await join(CHART_DIR, chartId, subPath);
    if (!await exists(dirPath)) {
        await mkdir(dirPath, { recursive: true });
    }
}

// ============== 谱面导入函数 ==============

export interface ImportChartParams {
    /** 谱面ID */
    id: string;
    /** 谱面内容 (JSON字符串) */
    chartContent: string;
    /** 谱面类型 */
    chartType: "RPE" | "KPA1" | "KPA2";
    /** 标题 */
    title: string;
    /** 音乐数据 */
    musicData: ArrayBuffer;
    /** 音乐扩展名 */
    musicExtension: string;
    /** 插图数据 */
    illustrationData: ArrayBuffer;
    /** 插图扩展名 */
    illustrationExtension: string;
    /** 音乐时长(秒) */
    durationSecs: number;
    /** 额外文件(可选) */
    extraFiles?: { name: string; data: ArrayBuffer }[];
}

/**
 * 导入谱面 - 一次性完成所有文件操作
 * @returns 成功返回谱面ID，失败抛出错误
 */
export async function importChart(params: ImportChartParams): Promise<string> {
    return saveChartProject({
        id: params.id,
        chartContent: params.chartContent,
        chartType: params.chartType,
        title: params.title,
        musicData: params.musicData,
        musicExtension: params.musicExtension,
        illustrationData: params.illustrationData,
        illustrationExtension: params.illustrationExtension,
        durationSecs: params.durationSecs,
        extraFiles: params.extraFiles,
    });
}

/**
 * 创建/保存谱面项目 - 一次性完成所有文件操作
 */
export interface SaveChartProjectParams {
    /** 谱面ID */
    id: string;
    /** 谱面内容 (JSON字符串) */
    chartContent: string;
    /** 谱面类型 */
    chartType: "RPE" | "KPA1" | "KPA2";
    /** 标题 */
    title: string;
    /** 音乐数据 */
    musicData: ArrayBuffer;
    /** 音乐扩展名 */
    musicExtension: string;
    /** 插图数据 */
    illustrationData: ArrayBuffer;
    /** 插图扩展名 */
    illustrationExtension: string;
    /** 音乐时长(秒) */
    durationSecs: number;
    /** 额外文件(可选) */
    extraFiles?: { name: string; data: ArrayBuffer }[];
}

/**
 * 保存谱面项目 - 一次性完成所有文件操作
 */
export async function saveChartProject(params: SaveChartProjectParams): Promise<string> {
    const { CHART_DIR } = await queryMeta();
    const chartDir = await join(CHART_DIR, params.id);

    // 创建目录
    if (!await exists(chartDir)) {
        await mkdir(chartDir, { recursive: true });
    }

    // 保存 metadata.json
    const metadata: ChartMetadata = {
        title: params.title,
        chart: `chart.${params.chartType === 'RPE' ? 'rpe' : 'kpa'}.json`,
        music: `music.${params.musicExtension}`,
        illustration: `illustration.${params.illustrationExtension}`,
        type: params.chartType,
        durationSecs: params.durationSecs,
    };
    await writeTextFile(
        await join(chartDir, "metadata.json"),
        JSON.stringify(metadata, null, 4)
    );

    // 保存谱面
    await writeTextFile(
        await join(chartDir, metadata.chart),
        params.chartContent
    );

    // 保存音乐
    await writeFile(
        await join(chartDir, metadata.music),
        new Uint8Array(params.musicData)
    );

    // 保存插图
    await writeFile(
        await join(chartDir, metadata.illustration),
        new Uint8Array(params.illustrationData)
    );

    // 保存额外文件
    if (params.extraFiles) {
        for (const file of params.extraFiles) {
            /*
             * KPA 3：资源直接放根目录。压缩包里可能带 `textures/...`，
             * 去掉所有 textures 段后再落盘；其它嵌套目录保持原相对路径。
             */
            const relative = stripTexturesSegments(file.name);
            if (!relative) continue;

            const filePath = await join(chartDir, relative);
            // 确保父目录存在（`dirname` 同时兼容 Windows 反斜杠）
            const parentDir = await dirname(filePath);
            if (parentDir && !await exists(parentDir)) {
                await mkdir(parentDir, { recursive: true });
            }
            await writeFile(filePath, new Uint8Array(file.data));
        }
    }

    return params.id;
}

// ============== 谱面图片加载函数 ==============

/**
 * 从谱面目录加载图片文件
 * @param chartId 谱面ID
 * @param filename 图片文件名
 * @param returning 返回类型
 */
export async function loadChartImage<RT extends _ReturnType = _ReturnType.blob>(
    chartId: string,
    filename: string,
    returning?: RT
): Promise<TypeMap<RT> | null> {
    const rt = (returning || _ReturnType.blob) as RT;
    const { CHART_DIR } = await queryMeta();
    const filePath = await join(CHART_DIR, chartId, filename);

    if (!(await exists(filePath))) {
        return null;
    }

    const u8Arr = await readFile(filePath);
    const ext = filename.split(".").pop()?.toLowerCase() ?? "";
    const mimeType = ext === "jpg" ? "image/jpeg" : getMimeTypeFromName(filename);
    return await returningFromU8(u8Arr, rt, mimeType);
}

export function openPath(path: string) {
    void invoke("open_path", { path }).catch((error) => {
        console.warn("[open_path] 打开路径失败", error);
    });
}
