import { BUILTIN_EFFECT_SHADERS, type EffectShader } from "kipphi-player";

/** uniform 常量值：float 是数字，vec2 / vec3 / vec4 是对应长度的元组 */
export type ShaderUniformValue =
    | number
    | [number, number]
    | [number, number, number]
    | [number, number, number, number];

export interface ShaderUniform {
    name: string;
    components: 1 | 2 | 3 | 4;
    /** 没建序列时用来创建初始常量（`// %默认值%`，没有则按 GLSL 语义取 0） */
    defaultValue: ShaderUniformValue;
}

/**
 * 播放器把 `blur` 展开成水平 / 垂直两趟（`#blur-x` / `#blur-y`），
 * 谱面写的是组合名，uniform 和其中任意一趟相同。
 */
const BUILTIN_SHADER_ALIASES: Record<string, string> = {
    blur: "#blur-x",
};

function zeroValue(components: 1 | 2 | 3 | 4): ShaderUniformValue {
    if (components === 1) return 0;

    return Array.from({ length: components }, () => 0) as
        | [number, number]
        | [number, number, number]
        | [number, number, number, number];
}

function parseDefault(
    raw: string | undefined,
    components: 1 | 2 | 3 | 4,
): ShaderUniformValue {
    if (raw === undefined || raw.trim() === "") return zeroValue(components);

    const parts = raw
        .trim()
        .split(/[\s,]+/)
        .filter(Boolean)
        .map(Number);

    if (parts.length === 0 || !parts.every((item) => Number.isFinite(item))) {
        return zeroValue(components);
    }

    if (components === 1) return parts[0]!;

    return Array.from(
        { length: components },
        (_, index) => parts[index] ?? 0,
    ) as
        | [number, number]
        | [number, number, number]
        | [number, number, number, number];
}

/**
 * 从 GLSL 源码解析 uniform 声明（含 `// %默认值%`）。
 *
 * 规则和 kipphi-player 的 `parseGLSLUniforms` 保持一致，这样总览标出来的
 * 就是播放器真正会去取的那些 uniform。
 */
export function parseShaderUniforms(source: string): ShaderUniform[] {
    const uniforms: ShaderUniform[] = [];
    const seen = new Set<string>();
    const pattern =
        /uniform\s+(float|vec2|vec3|vec4)\s+(\w+)\s*;(?:\s*\/\/\s*%([^%]*)%)?/g;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(source)) !== null) {
        const type = match[1]!;
        const name = match[2]!;

        if (
            name === "screenTexture" ||
            name === "screenSize" ||
            name === "time" ||
            seen.has(name)
        ) {
            continue;
        }

        seen.add(name);

        const components: 1 | 2 | 3 | 4 =
            type === "float" ? 1 : type === "vec2" ? 2 : type === "vec3" ? 3 : 4;

        uniforms.push({
            name,
            components,
            defaultValue: parseDefault(match[3], components),
        });
    }

    return uniforms;
}

/** 把一个 `EffectShader`（GLSL + 显式 layout）展开成 uniform 列表 */
export function shaderUniformsOf(
    shader: EffectShader | null | undefined,
): ShaderUniform[] {
    if (!shader) return [];

    const map = new Map<string, ShaderUniform>();

    if (shader.glsl) {
        for (const uniform of parseShaderUniforms(shader.glsl)) {
            map.set(uniform.name, uniform);
        }
    }

    if (shader.layout) {
        for (const [name, components] of Object.entries(shader.layout)) {
            if (!map.has(name)) {
                map.set(name, {
                    name,
                    components,
                    defaultValue: zeroValue(components),
                });
            }
        }
    }

    return [...map.values()];
}

/** 内置着色器的 uniform 列表；不是内置着色器返回 `null` */
export function builtinShaderUniforms(name: string): ShaderUniform[] | null {
    const target = BUILTIN_SHADER_ALIASES[name] ?? name;
    const shader = BUILTIN_EFFECT_SHADERS.find((item) => item.name === target);

    return shader ? shaderUniformsOf(shader) : null;
}
