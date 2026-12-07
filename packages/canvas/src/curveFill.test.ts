import { describe, expect, test } from "bun:test";

import { NoteType, type Chart, type JudgeLine } from "kipphi";

import {
    buildCurveFill,
    sampleCurve,
    type CurveFillInput,
} from "./curveFill";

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

describe("buildCurveFill", () => {
    /*
     * `buildCurveFill` 只创建 Note，不执行 Operation，所以这里不需要完整
     * Chart —— `Note.fromKPAJSON` 在 `visibleBeats` 缺省时只把它设成
     * `Infinity`，不会碰 timeCalculator。
     */
    const chart = {
        timeCalculator: { toSeconds: () => 0, secondsToBeats: () => 0 },
    } as unknown as Chart;
    // `MultiNoteAddOperation` 构造时就会调 `getNode`，给个占位即可（不执行）
    const line = { getNode: () => ({}) } as unknown as JudgeLine;

    const input: CurveFillInput = {
        startBeat: 0,
        endBeat: 4,
        stepBeats: 1,
        startX: 0,
        endX: 1,
        holdBeats: 0.5,
        evaluator: { kind: "eased", easing: { getValue: (t) => t } },
    };

    test("yOffset 是有限数 —— 缺 absoluteYOffset 会算出 NaN", () => {
        const { notes } = buildCurveFill(input, {
            chart,
            line,
            noteType: NoteType.hold,
        });

        expect(notes).toHaveLength(5);

        for (const note of notes) {
            expect(Number.isFinite(note.yOffset)).toBe(true);
            expect(note.yOffset).toBe(0);
        }
    });

    test("每个 hold 的 startTime 不同，endTime 等于 start + holdBeats", () => {
        const { notes } = buildCurveFill(input, {
            chart,
            line,
            noteType: NoteType.hold,
        });

        const starts = notes.map((note) => note.startTime[0]);

        expect(new Set(starts).size).toBe(notes.length);

        for (const note of notes) {
            expect(note.endTime[0] - note.startTime[0]).toBeCloseTo(0.5, 6);
        }
    });

    test("非 hold 的 endTime 与 startTime 相同", () => {
        const { notes } = buildCurveFill(
            { ...input, holdBeats: 4 },
            { chart, line, noteType: NoteType.tap },
        );

        for (const note of notes) {
            expect(note.endTime).toEqual(note.startTime);
        }
    });
});
