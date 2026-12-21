import { writable } from "@graints/runtime";
import { getFileInRespack } from "@kpa/shared/background/tauri";
import { Respack } from "kipphi-player";

import { KPASettings } from "./settings";
import { readDefaultRespackFile } from "./tauri";

/** 当前已加载的资源包；未加载 / 加载失败时为 null */
export let respack: Respack | null = null;

/** 当前选中的资源包 id（Default 或资源包目录名） */
export const respackId = writable("Default");

let loading: Promise<void> = Promise.resolve();

/** 读取指定资源包里的文件；Default 走 resource/fetch，用户包走私有目录 */
export async function readRespackFile(
    id: string,
    filename: string,
): Promise<Blob | null> {
    if (id === "Default") {
        return await readDefaultRespackFile(filename);
    }

    try {
        return await getFileInRespack(id, filename);
    } catch {
        return null;
    }
}

async function loadDefaultRespack(): Promise<void> {
    respack = await Respack.loadFromPhira(async (filename) => {
        if (filename.endsWith(".ogg")) return null;

        return await readDefaultRespackFile(filename);
    });
}

async function loadUserRespack(id: string): Promise<void> {
    respack = await Respack.loadFromPhira(async (filename) => {
        const blob = await getFileInRespack(id, filename);

        return blob ?? null;
    });
}

/**
 * 切换资源包。
 *
 * 和桌面端一样，切换只替换模块里的 Respack 实例；已经打开的谱面页
 * 需要重新进入才会用上新贴图。
 */
export async function useRespack(id: string): Promise<void> {
    const task = (async () => {
        const target = id || "Default";

        respackId.set(target);

        try {
            if (target === "Default") {
                await loadDefaultRespack();
            } else {
                await loadUserRespack(target);
            }

            KPASettings.respack = target;
        } catch (error) {
            console.warn("[respack] 加载失败，回退默认资源包", error);

            respack = null;

            if (target !== "Default") {
                await loadDefaultRespack();
                respackId.set("Default");
                KPASettings.respack = "Default";
            }
        }
    })();

    loading = task;
    return await task;
}

/** 等待当前资源包加载完成 */
export async function waitRespack(): Promise<Respack | null> {
    await loading;

    return respack;
}

loading = useRespack(KPASettings.respack);
