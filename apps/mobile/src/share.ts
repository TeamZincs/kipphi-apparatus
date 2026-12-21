import { invoke } from "@tauri-apps/api/core";
import { appCacheDir, join } from "@tauri-apps/api/path";
import { mkdir, writeFile } from "@tauri-apps/plugin-fs";
import { getChart } from "@kpa/shared/background/tauri";
import {
    convertPEZ,
    convertRPEJSON,
    type RPEExportOptions,
} from "@kpa/shared/export-chart";

export type ChartExportFormat = "pez" | "rpe" | "kpa";

function safeFilename(chartId: string, suffix: string): string {
    const base = chartId.replace(/[\\/:*?"<>|]/g, "_") || "chart";
    return `${base}${suffix}`;
}

/**
 * 把谱面导出到应用缓存目录，然后调起系统分享面板。
 *
 * 真正落地到公共目录由用户在分享面板/目标应用里决定，不申请存储权限。
 */
export async function shareChartExport(
    chartId: string,
    format: ChartExportFormat,
    options?: RPEExportOptions
): Promise<void> {
    let filename: string;
    let mimeType: string;
    let bytes: Uint8Array;

    if (format === "pez") {
        bytes = new Uint8Array(await convertPEZ(chartId, options));
        filename = safeFilename(chartId, ".pez");
        mimeType = "application/zip";
    } else if (format === "rpe") {
        bytes = new TextEncoder().encode(await convertRPEJSON(chartId, options));
        filename = safeFilename(chartId, ".rpe.json");
        mimeType = "application/json";
    } else {
        const chart = await getChart(chartId);
        bytes = new TextEncoder().encode(JSON.stringify(chart.dumpKPA()));
        filename = safeFilename(chartId, ".kpa.json");
        mimeType = "application/json";
    }

    const exportsDir = await join(await appCacheDir(), "exports");
    await mkdir(exportsDir, { recursive: true });

    const filePath = await join(exportsDir, filename);
    await writeFile(filePath, bytes);

    await invoke("share_export_file", {
        path: filePath,
        mimeType,
        title: filename
    });
}
