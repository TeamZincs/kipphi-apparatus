import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
    buildScriptBody,
    buildScriptTypes,
    DEFAULT_SCRIPT,
    findLeftoverPlaceholders,
    stripFirstLine,
} from "./script-types.ts";

const TEMPLATE = readFileSync(resolve(import.meta.dir, "defs.d.ts"), "utf8");

/** 三个事件类型都要覆盖 —— 值类型分支是 `?:` 三元，漏一个就少一个 case */
const EVENTS_TYPES = ["text", "color", "number"] as const;

describe("stripFirstLine", () => {
    test("去掉的是整行，不是一个字符", () => {
        const result = stripFirstLine("// 第一行\nconst a = 1;");

        expect(result).toBe("const a = 1;");
        // 曾经的写法 `slice(1)` 会留下 `/ 第一行…`，TS 当成未闭合正则
        expect(result.startsWith("/")).toBe(false);
    });

    test("只有一行的模板变成空串", () => {
        expect(stripFirstLine("// 只有一行")).toBe("");
    });
});

describe("buildScriptTypes", () => {
    for (const eventsType of EVENTS_TYPES) {
        test(`${eventsType}：没有残留占位符`, () => {
            const result = buildScriptTypes({
                template: TEMPLATE,
                eventsType,
                hasNNList: false,
            });

            expect(findLeftoverPlaceholders(result)).toEqual([]);
        });

        test(`${eventsType}：declare global 完整`, () => {
            const result = buildScriptTypes({
                template: TEMPLATE,
                eventsType,
                hasNNList: false,
            });

            expect(result).toContain("declare global {");
            // `__GLOBAL__` 没换掉会留下 `declare __GLOBAL__`
            expect(result).not.toContain("declare __GLOBAL__");
        });

        test(`${eventsType}：不残留第一行`, () => {
            const result = buildScriptTypes({
                template: TEMPLATE,
                eventsType,
                hasNNList: false,
            });

            expect(result).not.toContain("占位注释");
        });
    }

    test("值类型按事件类型映射", () => {
        const pick = (eventsType: string) =>
            buildScriptTypes({ template: TEMPLATE, eventsType, hasNNList: false });

        expect(pick("text")).toContain("EventNode<string>");
        expect(pick("color")).toContain("EventNode<RGB>");
        expect(pick("number")).toContain("EventNode<number>");
        // 未知类型退回 number，不能变成 undefined
        expect(pick("whatever")).toContain("EventNode<number>");
    });

    test("__ENS_T__ 两处都替换（selectedNode / selectedNodes）", () => {
        const result = buildScriptTypes({
            template: TEMPLATE,
            eventsType: "text",
            hasNNList: false,
        });

        expect(result).toContain("selectedNode: KPNS.EventNode<string>");
        expect(result).toContain("selectedNodes: Set<KPNS.EventNode<string>>");
    });

    test("__NNLIST_SPECIFIED__ 两种取值都替换掉", () => {
        for (const hasNNList of [true, false]) {
            const result = buildScriptTypes({
                template: TEMPLATE,
                eventsType: "number",
                hasNNList,
            });

            expect(findLeftoverPlaceholders(result)).toEqual([]);
        }
    });

    test("引用的模块名是 index —— kipphi 会解析失败", () => {
        const result = buildScriptTypes({
            template: TEMPLATE,
            eventsType: "number",
            hasNNList: false,
        });

        // 只看 import 行：注释里为了解释这个坑，特意写了 `from "kipphi"`
        const importLines = result
            .split("\n")
            .filter((line) => /^\s*import\b/.test(line));

        expect(importLines.length).toBeGreaterThan(0);
        expect(importLines.every((line) => line.includes('from "index"'))).toBe(true);
    });

    test("脚本作用域里的名字都有声明", () => {
        const result = buildScriptTypes({
            template: TEMPLATE,
            eventsType: "number",
            hasNNList: false,
        });

        // 这几个是 `execute()` 里 `new Function` 前导代码注入的
        for (const name of ["KP", "Op", "ctx", "context", "op", "useToOperable", "operate"]) {
            expect(result).toContain(`const ${name}`);
        }

        // `ctx.log` 是面板日志出口
        expect(result).toContain("log(...values: unknown[])");
    });
});

describe("buildScriptBody", () => {
    /** 够用的桩：`Op.ez` 解构得到一堆 undefined，不影响执行 */
    const KP_STUB = { Op: { ez: {} } };

    test("用户代码前面不能有 return —— 首行注释会被 ASI 吞掉", () => {
        const body = buildScriptBody("// 注释\nctx.log('x')");

        // `return //…` 等价于 `return;`，后面全是死代码
        expect(body).not.toMatch(/return\s*\/\//);
        expect(body).not.toMatch(/return\s*$/m);
    });

    test("以注释开头的脚本真的会执行", () => {
        const logs: unknown[] = [];

        const body = buildScriptBody(`// Ctrl+Enter 或点下方「运行」
ctx.log("hello");
ctx.log("world");`);

        const fn = new Function("KP", "context", body);

        fn(KP_STUB, { log: (value: unknown) => logs.push(value) });

        expect(logs).toEqual(["hello", "world"]);
    });

    test("显式 return 仍然有效", () => {
        const fn = new Function("KP", "context", buildScriptBody("return 42;"));

        expect(fn(KP_STUB, {})).toBe(42);
    });

    test("注入的名字都可解构（KP / Op / ez / ctx）", () => {
        const fn = new Function("KP", "context", buildScriptBody(""));

        // 只要不抛就说明前导代码的解构都成立
        expect(() => fn(KP_STUB, {})).not.toThrow();
    });

    test("对照：旧写法（return + 首行注释）确实一行都不执行", () => {
        const logs: unknown[] = [];

        // 上一版的拼法
        const legacy = new Function(
            "KP",
            "context",
            `const ctx = context;\nreturn ${DEFAULT_SCRIPT}`
        );

        legacy(KP_STUB, { log: (value: unknown) => logs.push(value) });

        // ASI 把 `return` 变成 `return;`，后面全是死代码
        expect(logs).toEqual([]);
    });

    test("默认脚本能跑，而且真的会输出", () => {
        const logs: unknown[] = [];

        const fn = new Function("KP", "context", buildScriptBody(DEFAULT_SCRIPT));

        fn(KP_STUB, {
            chart: { judgeLines: [] },
            log: (value: unknown) => logs.push(value),
            op: () => {},
        });

        expect(logs.length).toBeGreaterThan(0);
    });
});
