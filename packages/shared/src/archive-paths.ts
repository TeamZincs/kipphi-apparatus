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

/**
 * 把压缩包条目转成可安全写入的相对路径。
 *
 * 归一化反斜杠、剥掉外层目录，并拒绝绝对路径、`..`、空段和 macOS 元数据；
 * 返回 `null` 表示该条目应跳过（目录项 / 不安全的 zip-slip 路径）。
 */
export function safeArchiveRelativePath(name: string, base: string): string | null {
    const normalized = name.replace(/\\/g, "/");

    // 必须在 stripArchiveBase 之前判断：它会把开头的 "/" 当成可剥掉的前缀。
    if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return null;

    const relative = stripArchiveBase(name, base).replace(/\\/g, "/");

    if (!relative || relative.endsWith("/")) return null;

    const segments = relative.split("/");

    if (
        segments.some(
            (segment) =>
                !segment || segment === "." || segment === ".." || segment.includes("\0")
        )
    ) {
        return null;
    }

    if (segments[0] === "__MACOSX") return null;

    return segments.join("/");
}
