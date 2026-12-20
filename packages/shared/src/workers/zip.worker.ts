import JSZip from "jszip";

interface FileToCompress {
    name: string;
    data: ArrayBuffer;
}

interface ZipResult {
    buffer: ArrayBuffer | null;
    success: boolean;
}

const workerSelf = self as unknown as DedicatedWorkerGlobalScope;

workerSelf.onmessage = async (event: MessageEvent<FileToCompress[]>) => {
    try {
        const files = event.data;
        const zip = new JSZip();

        for (const file of files) {
            zip.file(file.name, file.data);
        }

        const buffer = await zip.generateAsync({ type: "arraybuffer" });
        const result: ZipResult = {
            buffer,
            success: true
        };

        workerSelf.postMessage(result, {
            transfer: [buffer]
        });
    } catch {
        const errorResult: ZipResult = {
            buffer: null,
            success: false
        };
        workerSelf.postMessage(errorResult);
    }
};

export type { FileToCompress, ZipResult };
