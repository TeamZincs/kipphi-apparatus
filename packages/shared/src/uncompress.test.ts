import { describe, expect, it } from "bun:test";

import { commonArchiveBase, stripArchiveBase } from "./archive-paths";

describe("压缩包根目录归一化", () => {
    it("按 info.txt 所在目录推断外层目录", () => {
        const files = [
            { name: "MyChart/info.txt" },
            { name: "MyChart/chart.json" },
            { name: "MyChart/textures/line.png" },
        ];

        expect(commonArchiveBase(files, "MyChart/info.txt")).toBe("MyChart/");
        expect(stripArchiveBase("MyChart/textures/line.png", "MyChart/")).toBe(
            "textures/line.png",
        );
    });

    it("没有元数据时，所有文件同处一层子目录才去掉前缀", () => {
        expect(commonArchiveBase([{ name: "Pack/a.png" }, { name: "Pack/b.png" }])).toBe(
            "Pack/",
        );
        expect(commonArchiveBase([{ name: "a.png" }, { name: "Pack/b.png" }])).toBe("");
    });

    it("反斜杠和 ./ 前缀统一处理，根目录文件不截断", () => {
        expect(stripArchiveBase(".\\Pack\\sub\\a.png", "Pack/")).toBe("sub/a.png");
        expect(stripArchiveBase("a.png", "Pack/")).toBe("a.png");
    });
});
