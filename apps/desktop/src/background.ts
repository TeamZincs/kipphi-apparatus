/**
 * 条件导出：根据构建目标选择后台实现
 * 
 * 通过 VITE_BACKEND 环境变量选择实现：
 * - 未设置或 "tauri"：使用 Tauri 实现 (@tauri-apps/api)
 * - "electron"：使用 Electron IPC 调用后端
 */

import { createVideoSource, VideoFrameSource, type EffectShader } from "kipphi-player";
import { KPASettings } from "./settings";
import { _ReturnType } from "./background-tauri";

// 运行环境检测
const isElectronBuild = import.meta.env.VITE_BACKEND === "electron";

console.log(`isElectronBuild: ${isElectronBuild}`)

// ============== 类型导出 ==============
export type {
    ChartMetadata,
    ChartHistoryEntry,
    NonImageReturnType,
    RespackEntry,
    ImportChartParams,
    SaveChartProjectParams,
} from "./background-tauri";

export { _ReturnType as ReturnType } from "./background-tauri";
export type { _ReturnType as BGReturnType } from "./background-tauri";

// ============== 实现加载 ==============
const impl = isElectronBuild
    ? await import("./background-electron")
    : await import("./background-tauri");

// ============== 重新导出所有函数 ==============
export const queryMeta = impl.queryMeta;
export const getPathOfChart = impl.getPathOfChart;
export const getTexturePathOf = impl.getTexturePathOf;
export const queryCharts = impl.queryCharts;
export const invalidateCharts = impl.invalidateCharts;
export const queryChartMeta = impl.queryChartMeta;
export const queryChartHistory = impl.queryChartHistory;
export const saveChartMeta = impl.saveChartMeta;
export const saveChart = impl.saveChart;
export const restoreChartVersion = impl.restoreChartVersion;
export const getChartProject = impl.getChartProject;
export const getChart = impl.getChart;
export const readAFileInChart = impl.readAFileInChart;
export const readChart = impl.readChart;
export const saveAFileToChart = impl.saveAFileToChart;
export const parseInfoTxt = impl.parseInfoTxt;
export const parseRawInfoTxt = impl.parseRawInfoTxt;
export const disposeChart = impl.disposeChart;
export const getTextures = impl.getTextures;
export const getVideos = impl.getVideos;
export const uploadTexture = impl.uploadTexture;
export const fetchTexture = impl.fetchTexture;
export const fetchVideoMask = impl.fetchVideoMask;
export const queryRespackList = impl.queryRespackList;
export const getFileInRespack = impl.getFileInRespack;
export const uploadRespack = impl.uploadRespack;
export const downloadFile = impl.downloadFile;
export const importChart = impl.importChart;
export const saveChartProject = impl.saveChartProject;
export const checkChartDirExists = impl.checkChartDirExists;
export const loadChartImage = impl.loadChartImage;
export const openPath = impl.openPath;
export const getChartRoot = impl.getChartRoot;
export const pickChartRoot = impl.pickChartRoot;
export const setChartRoot = impl.setChartRoot;
export const resetChartRoot = impl.resetChartRoot;

export async function fetchVideo(chartId: string, name: string) {
    /*
     * 先问后端有没有预生成的 alpha 遮罩。
     *
     * 有 —— 交给播放器，透明视频会走 WebCodecs 帧级索引（seek / 倒放不卡）。
     * 没有 —— 后端这时已经排上 ffmpeg 了；这次先用 `<video>`（它原生带 alpha，
     *         观感不差），下次进来缓存就有，升级几乎在转码完成那一刻就发生。
     */
    const chartDir = await getPathOfChart(chartId);
    const mask = await fetchVideoMask(chartDir, name);

    const blob = await fetchTexture(chartId, name, _ReturnType.blob);

    /*
     * 用**真实文件名**，不要那个占位的 `file.mp4`。
     *
     * 播放器的日志会打 `${file.name}`（`[video] siren.webm 带透明通道…`），
     * 全叫 `file.mp4` 根本分不出是哪个视频。播放器判断透明只看**文件头**
     * （`probeTransparency` 读前 1MB 找 `AlphaMode`），不看扩展名，所以改名
     * 不影响它的分支。
     */
    const file = new File([blob], name, {
        type: blob.type,
        lastModified: Date.now()
    });

    return createVideoSource(file, {
        // 套一层 Blob：`Uint8Array<ArrayBufferLike>` 不满足 `BlobPart` 的类型
        /*
         * 遮罩也带原名：`siren.webm` → `siren.mask.mp4`。
         * 日志里 `[video] siren.mask.mp4 使用预生成的遮罩视频` 一眼能对上。
         */
        mask: mask
            ? new File([new Blob([mask])], `${name}.mask.mp4`, { type: "video/mp4" })
            : undefined,
        /*
         * `auto`：立刻返回 `<video>` 源，遮罩流在**源内部**无缝升级。
         *
         * 原来是 `preprocess` —— 它会 await 到遮罩完全就绪，而没传 mask 时
         * 那等于自己抓帧、耗时 ≈ 视频时长（每次打开都卡一次）。
         */
        alphaMode: "auto",
        /*
         * 全部由用户设置决定，播放器（kpp）不再写死缓冲策略。
         *
         * 每个环境的解码器输出纹理池不同：WebView2 常见 6 张，Electron 更大。
         * 设置页里可调喂块深度 / 前瞻 / 保留帧 / 是否按请求位置丢旧帧。
         */
        bufferSize: KPASettings.videoBufferSize,
        lookahead: KPASettings.videoLookahead,
        retainFrames: KPASettings.videoRetainFrames,
        trimByRequest: KPASettings.videoTrimByRequest
    });
}

export async function fetchShader(chartId: string, name: string): Promise<EffectShader> {
    const arr = await fetchTexture(chartId, name, _ReturnType.u8);
    const code = new TextDecoder().decode(arr);
    return {
        glsl: code,
        name: name
    };
}
