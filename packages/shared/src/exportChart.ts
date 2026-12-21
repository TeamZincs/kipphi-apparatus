import { RPEChartCompiler, ExtraJsonCompiler, type Chart, type TimeT } from "kipphi";
import { fetchTexture, getChart, getChartProject, _ReturnType } from "./background/tauri";
import { zip } from "./compress";
import type { FileToCompress } from "./workers/zip.worker";
import mime from "./mime-types";

export interface RPEExportOptions {
    /** 是否移除没有内容的判定线（默认由编译器决定，为 true） */
    deletesEmptyLines?: boolean;
    /** 折线插值步长，单位拍；默认 [0, 1, 16] */
    interpolationStep?: TimeT;
}

function toRPE(chart: Chart, options?: RPEExportOptions) {
    const compiler = new RPEChartCompiler(chart);

    if (options?.deletesEmptyLines !== undefined) {
        compiler.deletesEmptyLines = options.deletesEmptyLines;
    }

    if (options?.interpolationStep) {
        compiler.interpolationStep = options.interpolationStep;
    }

    return compiler.compileChart();
}

export async function convertRPEJSON(
    chartId: string,
    options?: RPEExportOptions,
): Promise<string> {
    const chart = await getChart(chartId);
    return JSON.stringify(toRPE(chart, options));
}

const encodeText = (text: string) => new TextEncoder().encode(text).buffer;

export async function convertPEZ(
    chartId: string,
    options?: RPEExportOptions,
): Promise<ArrayBuffer> {
    const { chart, illustration, music } = await getChartProject(chartId, _ReturnType.blob);
    const textures = chart.scanAllTextures();
    const textureFiles: FileToCompress[] = [];

    for (const texture of textures) {
        if (texture === "line.png") {
            continue;
        }

        if (texture === "illustration.png") {
            throw new Error("Texture 'illustration.png' will overwrite the chart's illustration.");
        }

        const data = await fetchTexture(chartId, texture, _ReturnType.arrayBuffer);

        if (!data) {
            throw new Error(`Texture '${texture}' not found.`);
        }

        textureFiles.push({
            name: RPEChartCompiler.replaceFilename(texture),
            data
        });
    }

    const videos = chart.scanAllVideos();

    for (const video of videos) {
        const data = await fetchTexture(chartId, video, _ReturnType.arrayBuffer);

        if (!data) {
            throw new Error(`Video '${video}' not found.`);
        }

        textureFiles.push({
            name: RPEChartCompiler.replaceFilename(video),
            data
        });
    }

    const musicExt = mime.getExtension(music.type);
    const illustrationExt = mime.getExtension(illustration.type);
    const rpe = toRPE(chart, options);
    const infoTxt =
`#

Name: ${chart.name}
Path: ${rpe.META.id}
Song: music.${musicExt}
Picture: illustration.${illustrationExt}
Chart: chart.rpe.json
Level: 0
Composer: ${chart.composer}
Charter: ${chart.charter}
Length: ${chart.duration}
Group: Default`;
    const files: FileToCompress[] = [
        { name: "chart.rpe.json", data: encodeText(JSON.stringify(rpe)) },
        { name: "info.txt", data: encodeText(infoTxt) },
        { name: `illustration.${illustrationExt}`, data: await illustration.arrayBuffer() },
        { name: `music.${musicExt}`, data: await music.arrayBuffer() },
        ...textureFiles
    ];

    if (videos.size > 0) {
        files.push({
            name: "extra.json",
            data: encodeText(JSON.stringify(new ExtraJsonCompiler(chart).compile()))
        });
    }

    const zipResult = await zip(files);

    if (!zipResult.success || !zipResult.buffer) {
        throw new Error("Failed to zip");
    }

    return zipResult.buffer;
}
