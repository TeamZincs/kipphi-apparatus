import type { UnzipProgress, UnzipResult, UnzippedFile } from "./workers/unzip.worker";

let worker: Worker;

export { commonArchiveBase, stripArchiveBase } from "./archive-paths";
export type { UnzipProgress, UnzipResult };
export {
    initialImportProgress,
    type ImportProgress,
    type ImportStage
} from "./import-progress";

interface UnzipedFile {
    name: string;
    data: ArrayBuffer;
}

interface UnzipMessage {
    type?: "progress" | "result" | "error";
    progress?: UnzipProgress;
    result?: UnzipResult;
    message?: string;
    // 旧 worker 直接回 UnzipResult（兼容热更新时残留的 worker）
    files?: UnzippedFile[];
    success?: boolean;
}

export async function unzip(
    blob: Blob,
    onProgress?: (progress: UnzipProgress) => void,
): Promise<UnzipResult> {
    const arrayBuffer = await blob.arrayBuffer();
    if (!worker) {
        worker = new Worker(new URL("./workers/unzip.worker.ts", import.meta.url), { type: "module" });
    }
    return new Promise((resolve, reject) => {
        worker.onmessage = (event: MessageEvent<UnzipMessage | UnzipResult>) => {
            const data = event.data as UnzipMessage;

            if (data?.type === "progress" && data.progress) {
                onProgress?.(data.progress);
                return;
            }

            if (data?.type === "result" && data.result) {
                resolve(data.result);
                return;
            }

            if (data?.type === "error") {
                resolve({
                    files: [],
                    success: false,
                    error: data.message || "解压失败"
                });
                return;
            }

            // 兼容旧协议：直接回 UnzipResult
            if ("files" in data && typeof data.success === "boolean") {
                resolve(data as UnzipResult);
            }
        };
        worker.onerror = (error) => {
            reject(error);
        };
        // 通过transferable发送ArrayBuffer
        worker.postMessage(arrayBuffer, [arrayBuffer]);
    });
}

