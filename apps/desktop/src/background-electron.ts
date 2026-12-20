/**
 * Electron IPC 客户端
 * 通过 preload.js 暴露的 API 调用后端进程
 */

import { Chart, type ChartDataKPA, type ChartDataKPA2, type ChartDataRPE, type PhiraExtraJson } from "kipphi";
import { getMimeTypeFromName } from "#/util";
import { _ReturnType, type TypeMap } from "./background-tauri";

// 运行时检测 Electron 环境
const isElectron = typeof window !== "undefined" && "electronAPI" in window;

// 类型定义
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

type ChartHistory = ChartHistoryEntry[];



export type NonImageReturnType = _ReturnType.u8 | _ReturnType.blob | _ReturnType.arrayBuffer;


async function returningFromU8<RT extends _ReturnType>(u8Arr: Uint8Array, type: RT, mime: string): Promise<TypeMap<RT>> {
    switch (type) {
        case _ReturnType.u8:
            return u8Arr as TypeMap<RT>;
        case _ReturnType.blob:
            return new Blob([u8Arr], { type: mime }) as TypeMap<RT>;
        case _ReturnType.arrayBuffer:
            return u8Arr.buffer.slice(u8Arr.byteOffset, u8Arr.byteOffset + u8Arr.byteLength) as TypeMap<RT>;
        case _ReturnType.imageBmp:
            return await createImageBitmap(new Blob([u8Arr], { type: mime })) as TypeMap<RT>;
        default:
            return null as TypeMap<RT>;
    }
}

export interface RespackEntry {
    pathname: string;
    shortPathname: string;
    name: string;
}

export interface ChartStruct<RT extends NonImageReturnType = _ReturnType.blob> {
    chart: Chart;
    music: TypeMap<RT>;
    illustration: TypeMap<RT>;
}

// ============== IPC 客户端 ==============

async function ipcCall<T>(channel: string, ...args: any[]): Promise<T> {
    if (!isElectron) {
        throw new Error("Electron API not available");
    }
    return window.electronAPI.fs[channel](...args);
}

// ============== 导出函数 ==============

/**
 * 目录信息缓存。
 *
 * `queryMeta` 是 IPC 调用，而 `getPathOfChart` / `getTexturePathOf` 这些会在渲染
 * 贴图、视频时被反复调用 —— 每次都发一条 IPC 太浪费。tauri 侧早就这么缓存了，
 * 这里对齐。
 */
let metaPromise: ReturnType<typeof import("./background-tauri.ts").queryMeta> | null = null;

export async function queryMeta(): ReturnType<typeof import("./background-tauri.ts").queryMeta> {
    metaPromise ??= ipcCall("queryMeta");

    return metaPromise;
}

export async function getChartRoot(): Promise<string> {
    return ipcCall<string>("chartRootGet");
}

export async function pickChartRoot(): Promise<string | null> {
    return ipcCall<string | null>("pickChartRoot");
}

export async function setChartRoot(targetPath: string): Promise<string> {
    const root = await ipcCall<string>("chartRootSet", targetPath);
    metaPromise = null;
    chartsCache = null;
    return root;
}

export async function resetChartRoot(): Promise<string> {
    const root = await ipcCall<string>("chartRootReset");
    metaPromise = null;
    chartsCache = null;
    return root;
}

export async function getPathOfChart(chartIdentifier: string) {
    const { CHART_DIR } = await queryMeta();
    return `${CHART_DIR}/${chartIdentifier}`;
}

export async function getTexturePathOf(chartIdentifier: string) {
    // KPA 3：资源直接放谱面根目录
    return await getPathOfChart(chartIdentifier);
}

/** 列表里的一项 */
export interface ChartInfo {
    chartPath: string;
    dir: string;
    identifier: string;
    title: string;
    illustration: string;
    image: Blob;
    type: "KPA1" | "KPA2" | "RPE";
    lastModified: number;
}

/**
 * 谱面列表缓存。
 *
 * 每次刷新都要发一条 IPC、由主进程读 N 张谱面的 metadata / history / 插图。
 * 增删改之后调 `invalidateCharts()` 让它失效。
 */
let chartsCache: ChartInfo[] | null = null;

/** 增删改之后调一次，下次 `queryCharts()` 才会重新读盘 */
export function invalidateCharts(): void {
    chartsCache = null;
}

export async function queryCharts(
    options: { refresh?: boolean } = {}
): Promise<ChartInfo[]> {
    if (!options.refresh && chartsCache) return chartsCache;

    const charts = await ipcCall<{
        chartPath: string,
        dir: string,
        identifier: string,
        title: string,
        illustration: string,
        type: "KPA1" | "KPA2" | "RPE",
        lastModified: number
    }[]>("queryCharts");

    // 加载插图并返回 Blob
    const result = await Promise.all(charts.map(async (chart) => {
        const blob = await readAFileInChart(
            chart.identifier,
            chart.illustration,
            getMimeTypeFromName(chart.illustration)
        );
        return {
            ...chart,
            image: blob,
        };
    }));

    chartsCache = result;

    return result;
}

export async function queryChartMeta(chartId: string): Promise<ChartMetadata> {
    return ipcCall<ChartMetadata>("queryChartMeta", chartId);
}

export async function queryChartHistory(chartId: string): Promise<ChartHistory> {
    return ipcCall<ChartHistory>("queryChartHistory", chartId);
}

export async function saveChartMeta(chartId: string, metadata: ChartMetadata): Promise<void> {
    return ipcCall<void>("saveChartMeta", chartId, metadata);
}

export async function saveChart(chartId: string, chart: Chart, summary: string, beutify = false): Promise<void> {
    return ipcCall<void>("saveChart", chartId, chart.dumpKPA(), summary, beutify);
}

/** 还原到某个历史版本（复制成新版本，历史链不断；语义与 Tauri 实现一致） */
export async function restoreChartVersion(chartId: string, filename: string): Promise<void> {
    return ipcCall<void>("restoreChartVersion", chartId, filename);
}

export async function getChartProject<RT extends NonImageReturnType = _ReturnType.blob>(
    chartId: string,
    returning?: RT
): Promise<ChartStruct<RT>> {
    const data = await ipcCall<{
        chartData: ChartDataRPE | ChartDataKPA | ChartDataKPA2;
        chartType: "KPA1" | "KPA2" | "RPE";
        durationSecs: number;
        /** RPE 的视频 / 特效；Tauri 那边一直有，Electron 以前漏了 */
        extraJson?: PhiraExtraJson | null;
        music: Uint8Array;
        illustration: Uint8Array;
    }>("getChartProjectData", chartId);

    const chart = data.chartType === "RPE"
        ? Chart.fromRPEJSON(
            data.chartData as ChartDataRPE,
            data.durationSecs,
            data.extraJson ?? undefined,
        )
        : Chart.fromKPAJSON(data.chartData as ChartDataKPA | ChartDataKPA2);

    const musicMimeType = getMimeTypeFromName("music");
    const illustrationMimeType = getMimeTypeFromName("illustration");

    return {
        chart,
        music: await returningFromU8(data.music, returning || _ReturnType.blob, musicMimeType),
        illustration: await returningFromU8(data.illustration, returning || _ReturnType.blob, illustrationMimeType),
    };
}

export async function getChart(chartId: string): Promise<Chart> {
    const data = await ipcCall<{
        chartData: ChartDataRPE | ChartDataKPA | ChartDataKPA2;
        chartType: "KPA1" | "KPA2" | "RPE";
        durationSecs: number;
    }>("getChartData", chartId);

    return data.chartType === "RPE"
        ? Chart.fromRPEJSON(data.chartData as ChartDataRPE, data.durationSecs)
        : Chart.fromKPAJSON(data.chartData as ChartDataKPA | ChartDataKPA2);
}

export async function readAFileInChart<RT extends _ReturnType = _ReturnType.blob>(
    identifier: string,
    filename: string,
    mimeType: string,
    returning?: RT
) {
    const rt = (returning || _ReturnType.blob) as RT;
    const u8 = await ipcCall<Uint8Array>("readAFileInChart", identifier, filename);
    return returningFromU8(u8, rt, mimeType);
}

export async function readChart(identifier: string, filename: string): Promise<ChartDataRPE | ChartDataKPA | ChartDataKPA2> {
    return ipcCall<ChartDataRPE | ChartDataKPA | ChartDataKPA2>("readChart", identifier, filename);
}

export async function saveAFileToChart(identifier: string, filename: string, blob: Blob): Promise<void> {
    return ipcCall<void>("saveAFileToChart", identifier, filename, await blob.arrayBuffer());
}

export async function loadChartImage<RT extends _ReturnType = _ReturnType.blob>(
    chartId: string,
    filename: string,
    returning?: RT
): Promise<TypeMap<RT> | null> {
    const rt = (returning || _ReturnType.blob) as RT;
    const u8 = await ipcCall<Uint8Array | null>("loadChartImage", chartId, filename);
    if (!u8) return null;
    const ext = filename.split(".").pop()?.toLowerCase() ?? "";
    const mimeType = ext === "jpg" ? "image/jpeg" : getMimeTypeFromName(filename);
    return returningFromU8(u8, rt, mimeType);
}

export function parseInfoTxt(infoTxt: string) {
    const lines = infoTxt.split("\n");
    const info: Record<string, string> = {};
    for (const line of lines) {
        if (line.startsWith("#")) continue;
        if (line.trim() === "") continue;
        const [key, value] = line.split(":");
        if (!key || !value) {
            console.log(`Invalid line: '${line}'d`);
            continue;
        }
        info[key.trim()] = value.trim();
    }
    return info;
}

export function parseRawInfoTxt(raw: Uint8Array | ArrayBuffer) {
    let infoTxt: string;
    try {
        infoTxt = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        infoTxt = new TextDecoder("gbk", { fatal: true }).decode(raw);
    }
    return parseInfoTxt(infoTxt);
}

export async function disposeChart(identifier: string): Promise<void> {
    return ipcCall<void>("disposeChart", identifier);
}

export async function getTextures(identifier: string): Promise<string[]> {
    return ipcCall<string[]>("getTextures", identifier);
}

export async function getVideos(identifier: string): Promise<string[]> {
    return ipcCall<string[]>("getVideos", identifier);
}

export async function uploadTexture(identifier: string, texture: File): Promise<void> {
    return ipcCall<void>("uploadTexture", identifier, texture.name, await texture.arrayBuffer());
}

export async function fetchTexture<RT extends _ReturnType = _ReturnType.imageBmp>(
    identifier: string,
    name: string,
    returning?: RT
): Promise<TypeMap<RT> | null> {
    const rt = (returning || _ReturnType.imageBmp) as RT;
    const u8 = await ipcCall<Uint8Array | null>("fetchTexture", identifier, name);
    if (!u8) return null;
    return returningFromU8(u8, rt, getMimeTypeFromName(name));
}

/**
 * 取视频的 alpha 遮罩（可能是 `null` —— 后端还没生成好）。
 *
 * 细节见 `electron/main.ts` 的 `video:fetchMask`：ffmpeg 不在 PATH、源不是
 * 透明视频、或者缓存还在生成，都会返回 null。**没拿到时后端已经排上队了**，
 * 下次打开就有。
 */
export async function fetchVideoMask(
    chartDir: string,
    name: string
): Promise<Uint8Array | null> {
    try {
        const data = await ipcCall<Uint8Array | null>("fetchVideoMask", chartDir, name);

        return data ? new Uint8Array(data) : null;
    } catch (error) {
        // 静默吞掉会让"没读到"完全无从下手
        console.warn("[video-mask] 读取失败", error);

        return null;
    }
}

export async function queryRespackList(): Promise<RespackEntry[]> {
    return ipcCall<RespackEntry[]>("queryRespackList");
}

export async function getFileInRespack(respackName: string, filename: string) {
    if (respackName === "Default") {
        return await (await fetch("/default/" + filename)).blob();
    }
    const u8 = await ipcCall<Uint8Array | null>("getFileInRespack", respackName, filename);
    if (!u8) return null;
    return new Blob([u8]);
}

export async function uploadRespack(respackName: string, zipFile: Blob): Promise<void> {
    return ipcCall<void>("uploadRespack", respackName, await zipFile.arrayBuffer());
}

export async function downloadFile(filename: string, file: Uint8Array, opens = false): Promise<void> {
    return ipcCall<void>("downloadFile", filename, file, opens);
}

// ============== 谱面创建/导入函数 ==============

/**
 * 检查谱面目录是否存在
 */
export async function checkChartDirExists(chartId: string): Promise<boolean> {
    return ipcCall<boolean>("checkChartDirExists", chartId);
}

/**
 * 创建谱面目录
 */
export async function createChartDir(chartId: string): Promise<void> {
    return ipcCall<void>("createChartDir", chartId);
}

/**
 * 保存文本文件到谱面目录
 */
export async function saveTextFile(chartId: string, filename: string, content: string): Promise<void> {
    return ipcCall<void>("saveTextFile", chartId, filename, content);
}

/**
 * 保存二进制文件到谱面目录
 */
export async function saveBinaryFile(chartId: string, filename: string, data: Uint8Array | ArrayBuffer): Promise<void> {
    const buffer = data instanceof ArrayBuffer ? data : data.buffer;
    return ipcCall<void>("saveBinaryFile", chartId, filename, new Uint8Array(buffer));
}

/**
 * 创建嵌套目录
 */
export async function createNestedDir(chartId: string, subPath: string): Promise<void> {
    return ipcCall<void>("createNestedDir", chartId, subPath);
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

// ============== 保存谱面项目函数 ==============

export interface SaveChartProjectParams {
    id: string;
    chartContent: string;
    chartType: "RPE" | "KPA1" | "KPA2";
    title: string;
    musicData: ArrayBuffer;
    musicExtension: string;
    illustrationData: ArrayBuffer;
    illustrationExtension: string;
    durationSecs: number;
    extraFiles?: { name: string; data: ArrayBuffer }[];
}

/**
 * 保存谱面项目 - 一次性完成所有文件操作
 */
export async function saveChartProject(params: SaveChartProjectParams): Promise<string> {
    const extraFiles = params.extraFiles?.map(f => ({
        name: f.name,
        data: new Uint8Array(f.data instanceof ArrayBuffer ? f.data : f.data.buffer)
    }));
    return ipcCall<string>("saveChartProject", { ...params, extraFiles });
}

export function openPath(path: string, openWith?: string): void {
    ipcCall("openPath", path, openWith);
}