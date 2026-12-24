import { beforeAll, describe, expect, it } from "bun:test";
import { Window } from "happy-dom";

/**
 * `kipphi-player` 的入口顶层会读 `window`，所以先铺好 DOM 再动态 import
 * （和 `eventCurveEditor.test.ts` 同一个原因）。
 */
let builtinShaderUniforms: typeof import("./shaderUniforms").builtinShaderUniforms;
let parseShaderUniforms: typeof import("./shaderUniforms").parseShaderUniforms;
let shaderUniformsOf: typeof import("./shaderUniforms").shaderUniformsOf;

beforeAll(async () => {
    const window = new Window();

    (globalThis as unknown as Record<string, unknown>).window = window;
    (globalThis as unknown as Record<string, unknown>).document =
        window.document;
    (globalThis as unknown as Record<string, unknown>).HTMLElement =
        window.HTMLElement;

    ({ builtinShaderUniforms, parseShaderUniforms, shaderUniformsOf } =
        await import("./shaderUniforms"));
});

describe("parseShaderUniforms", () => {
    it("解析 float / vecN 声明与 `// %默认值%`", () => {
        const uniforms = parseShaderUniforms(`
            uniform float power;        // %0.05%
            uniform float sampleCount;  // %5%
            uniform vec2 offset;
            uniform vec3 tint;          // %1 0.5 0.25%
            uniform vec4 color;         // %0 0 0 1%
        `);

        expect(uniforms.map((u) => u.name)).toEqual([
            "power",
            "sampleCount",
            "offset",
            "tint",
            "color",
        ]);
        expect(uniforms[0]).toEqual({
            name: "power",
            components: 1,
            defaultValue: 0.05,
        });
        expect(uniforms[1]!.defaultValue).toBe(5);
        expect(uniforms[2]).toEqual({
            name: "offset",
            components: 2,
            defaultValue: [0, 0],
        });
        expect(uniforms[3]!.defaultValue).toEqual([1, 0.5, 0.25]);
        expect(uniforms[4]!.defaultValue).toEqual([0, 0, 0, 1]);
    });

    it("跳过播放器注入的内置变量与重复声明", () => {
        const uniforms = parseShaderUniforms(`
            uniform sampler2D screenTexture;
            uniform vec2 screenSize;
            uniform float time;
            uniform float power;
            uniform float power;
        `);

        expect(uniforms.map((u) => u.name)).toEqual(["power"]);
    });

    it("默认值缺省 / 非法时按类型补 0", () => {
        const uniforms = parseShaderUniforms(`
            uniform float a;
            uniform vec2 b; // %oops%
        `);

        expect(uniforms[0]!.defaultValue).toBe(0);
        expect(uniforms[1]!.defaultValue).toEqual([0, 0]);
    });
});

describe("builtinShaderUniforms", () => {
    it("播放器内置着色器能拿到 uniform 与默认值", () => {
        const chromatic = builtinShaderUniforms("chromatic");
        expect(chromatic?.map((u) => u.name)).toEqual([
            "power",
            "sampleCount",
        ]);
        expect(chromatic?.[0]!.defaultValue).toBe(0.05);

        // 组合名 blur 对应 #blur-x / #blur-y 的 radius
        const blur = builtinShaderUniforms("blur");
        expect(blur?.map((u) => u.name)).toEqual(["radius"]);
    });

    it("非内置着色器返回 null", () => {
        expect(builtinShaderUniforms("/custom.glsl")).toBeNull();
    });

    it("显式 layout 能补上源码里没解析到的 uniform", () => {
        const uniforms = shaderUniformsOf({
            name: "/custom.glsl",
            glsl: "uniform float a; // %2%",
            layout: { a: 1, b: 3 },
        });

        expect(uniforms).toEqual([
            { name: "a", components: 1, defaultValue: 2 },
            { name: "b", components: 3, defaultValue: [0, 0, 0] },
        ]);
    });
});
