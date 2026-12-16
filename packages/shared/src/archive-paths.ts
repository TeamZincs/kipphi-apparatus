/**
 * 压缩包里所有文件是否被多套了一层目录（`MyChart/info.txt`、`MyChart/chart.json`…）。
 *
 * 有元数据文件时优先用它的目录；没有就只在“所有文件都在同一层子目录下”时推断。
 * 返回带尾斜杠的前缀，没套目录返回空串。
 */
export function commonArchiveBase(
    files: ReadonlyArray<{ name: string }>,
    metaName?: string,
): string {
    const normalize = (name: string) =>
        name.replace(/\\/g, "/").replace(/^\.?\//, "");

    if (metaName) {
        const normalized = normalize(metaName);
        const slash = normalized.lastIndexOf("/");

        if (slash >= 0) return normalized.slice(0, slash + 1);
    }

    if (files.length === 0) return "";

    const names = files.map((file) => normalize(file.name));

    if (!names.every((name) => name.includes("/"))) return "";

    const first = names[0]!.split("/")[0];

    return names.every((name) => name.split("/")[0] === first) ? `${first}/` : "";
}

/** 把压缩包里的条目名转成相对“谱面根目录”的路径 */
export function stripArchiveBase(name: string, base: string): string {
    const normalized = name.replace(/\\/g, "/").replace(/^\.?\//, "");

    return base && normalized.startsWith(base)
        ? normalized.slice(base.length)
        : normalized;
}
