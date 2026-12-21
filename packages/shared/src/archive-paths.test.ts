import { describe, expect, test } from "bun:test";
import { safeArchiveRelativePath } from "./archive-paths";

describe("safeArchiveRelativePath", () => {
    test("保留正常的相对路径", () => {
        expect(safeArchiveRelativePath("click.png", "")).toBe("click.png");
        expect(safeArchiveRelativePath("textures/hold.png", "")).toBe("textures/hold.png");
    });

    test("剥掉压缩包外层目录", () => {
        expect(safeArchiveRelativePath("MyPack/info.yml", "MyPack/")).toBe("info.yml");
        expect(safeArchiveRelativePath("MyPack/textures/click.png", "MyPack/")).toBe(
            "textures/click.png"
        );
    });

    test("拒绝 zip-slip 和绝对路径", () => {
        expect(safeArchiveRelativePath("../evil.txt", "")).toBeNull();
        expect(safeArchiveRelativePath("a/../../evil.txt", "")).toBeNull();
        expect(safeArchiveRelativePath("/etc/passwd", "")).toBeNull();
        expect(safeArchiveRelativePath("C:/Windows/system.ini", "")).toBeNull();
        expect(safeArchiveRelativePath("textures\\..\\evil.txt", "")).toBeNull();
    });

    test("跳过目录项和 macOS 元数据", () => {
        expect(safeArchiveRelativePath("textures/", "")).toBeNull();
        expect(safeArchiveRelativePath("__MACOSX/click.png", "")).toBeNull();
    });
});
