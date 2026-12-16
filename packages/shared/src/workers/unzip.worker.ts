// unzip.worker.ts
import JSZip from 'jszip';

interface UnzippedFile {
  name: string;
  buffer: ArrayBuffer;
}

interface UnzipResult {
  files: UnzippedFile[];
  success: boolean;
  /** 解压失败给用户看的原因 */
  error?: string;
}

interface UnzipProgress {
  done: number;
  total: number;
  /** 刚完成解压的文件 */
  file: string;
}

interface UnzipProgressMessage {
  type: 'progress';
  progress: UnzipProgress;
}

interface UnzipResultMessage {
  type: 'result';
  result: UnzipResult;
}

interface UnzipWorkerError {
  type: 'error';
  message: string;
}

const workerSelf = self as unknown as DedicatedWorkerGlobalScope

workerSelf.onmessage = async (event: MessageEvent<ArrayBuffer>) => {
  try {
    // 接收通过transferable传递的ArrayBuffer
    const arrayBuffer = event.data;
    
    // 加载ZIP文件
    const zip = new JSZip();
    const contents = await zip.loadAsync(arrayBuffer);
    
    const files: UnzippedFile[] = [];
    const transferables: Transferable[] = [];
    const entries = Object.entries(contents.files).filter(([, zipObject]) => !zipObject.dir);
    const total = entries.length;
    let done = 0;

    // 解压开始：先告诉界面总文件数（可能为 0）
    workerSelf.postMessage({
      type: 'progress',
      progress: { done: 0, total, file: '' }
    } satisfies UnzipProgressMessage);
    
    // 遍历所有文件
    for (const [filename, zipObject] of entries) {
      // 使用零拷贝方式获取ArrayBuffer
      const buffer = await zipObject.async('arraybuffer');
      files.push({
        name: filename,
        buffer
      });
      // 收集需要转移的ArrayBuffer
      transferables.push(buffer);
      done += 1;
      workerSelf.postMessage({
        type: 'progress',
        progress: { done, total, file: filename }
      } satisfies UnzipProgressMessage);
    }
    
    const result: UnzipResult = {
      files,
      success: true
    };
    
    // 将解压后的文件通过transferable发送回去
    workerSelf.postMessage(
      { type: 'result', result } satisfies UnzipResultMessage,
      transferables
    );
  } catch (error) {
    workerSelf.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error)
    } satisfies UnzipWorkerError);
  }
};

export type {
  UnzippedFile,
  UnzipResult,
  UnzipProgress,
  UnzipProgressMessage,
  UnzipResultMessage,
  UnzipWorkerError
};