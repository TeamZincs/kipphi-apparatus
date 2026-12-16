/** 导入谱面的阶段（双端进度条共用） */
export type ImportStage =
    | "idle"
    | "extract"
    | "metadata"
    | "core"
    | "resources"
    | "done";

export interface ImportProgress {
    stage: ImportStage;
    unzipDone: number;
    unzipTotal: number;
    /** 刚完成解压的文件 */
    unzipFile: string | null;
    resourceDone: number;
    resourceTotal: number;
}

export function initialImportProgress(): ImportProgress {
    return {
        stage: "idle",
        unzipDone: 0,
        unzipTotal: 0,
        unzipFile: null,
        resourceDone: 0,
        resourceTotal: 0
    };
}
