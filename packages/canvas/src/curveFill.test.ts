import { describe, expect, test } from "bun:test";

import { sampleCurve, type CurveFillInput } from "./curveFill";

describe("sampleCurve", () => {
    const base: CurveFillInput = {
        startBeat: 0,
        endBeat: 4,
        stepBeats: 1,
        startX: 0,
        endX: 100,
        evaluator: {
            kind: "eased",
            // 用线性缓动，方便断言
            easing: { getValue: (t) => t },
        },
    };

    test("包含两端，按步长生成", () => {
        const samples = sampleCurve(base);

        expect(samples.map((s) => s.beat)).toEqual([0, 1, 2, 3, 4]);
        expect(samples.map((s) => s.x)).toEqual([0, 25, 50, 75, 100]);
    });

    test("step 除不尽时终点仍取到，且不会超出终点", () => {
        const samples = sampleCurve({ ...base, stepBeats: 1.5 });

        expect(samples.map((s) => s.beat)).toEqual([0, 1.5, 3, 4]);
        expect(samples.at(-1)!.x).toBe(100);
    });

    test("起止相同（span=0）只出一个点，t 为 0", () => {
        const samples = sampleCurve({ ...base, startBeat: 2, endBeat: 2 });

        expect(samples).toEqual([{ beat: 2, t: 0, x: 0 }]);
    });

    test("缓动 getValue 收到 0..1 的进度", () => {
        const seen: number[] = [];

        sampleCurve({
            ...base,
            evaluator: {
                kind: "eased",
                easing: {
                    getValue: (t) => {
                        seen.push(t);

                        return t;
                    },
                },
            },
        });

        expect(seen).toEqual([0, 0.25, 0.5, 0.75, 1]);
    });

    test("表达式用 val / startX / endX 算 X", () => {
        const samples = sampleCurve({
            ...base,
            evaluator: {
                kind: "expression",
                expression: "startX + val * (endX - startX) * 2",
            },
        });

        expect(samples.map((s) => s.x)).toEqual([0, 50, 100, 150, 200]);
    });

    test("表达式能直接用 easingFns", () => {
        const samples = sampleCurve({
            ...base,
            evaluator: {
                kind: "expression",
                expression:
                    "startX + easingFns.easeInQuad(val) * (endX - startX)",
            },
        });

        // easeIn(0.5) < 0.5，所以中间点应该小于线性值 50
        expect(samples[2]!.x).toBeLessThan(50);
        expect(samples[0]!.x).toBe(0);
        expect(samples.at(-1)!.x).toBeCloseTo(100, 6);
    });

    test("表达式返回非数字时退回起点 X，不产出 NaN", () => {
        const samples = sampleCurve({
            ...base,
            evaluator: {
                kind: "expression",
                expression: "undefined",
            },
        });

        expect(samples.every((s) => Number.isFinite(s.x))).toBe(true);
        expect(samples.every((s) => s.x === 0)).toBe(true);
    });

    test("参数校验", () => {
        expect(() => sampleCurve({ ...base, stepBeats: 0 })).toThrow("步长");
        expect(() => sampleCurve({ ...base, stepBeats: -1 })).toThrow("步长");
        expect(() => sampleCurve({ ...base, endBeat: -1 })).toThrow("终点");
        expect(() => sampleCurve({ ...base, startBeat: NaN })).toThrow("数字");
    });
});
