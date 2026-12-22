/**
 * 曲线音符填充。
 *
 * 分两层：
 *
 * - `sampleCurve()` 是**纯函数**，只算「第几拍 → 什么 X」，不碰 kipphi，
 *   单测可以直接跑
 * - `buildCurveFill()` 才创建 Note / Operation，需要 chart 和判定线
 *
 * 求值器和事件编辑器一致，两种：
 *
 * - `eased`：给一个 `getValue(t): number` 的缓动对象
 * - `expression`：一段 JS 表达式，可用 `val`（0..1 的进度）、`startX`、
 *   `endX`、`note`、`fillCurve`、`KP` 以及 `easingFns` 里的所有函数
 */

import * as KP from "kipphi";
import {
    Note,
    NoteType,
    Op,
    type Chart,
    type JudgeLine,
    type NoteDataKPA,
    type NoteMacro,
} from "kipphi";

/* ==================== 采样（纯函数） ==================== */

export interface CurveFillEasing {
    kind: "eased";
    /** kipphi 的缓动对象（`Easing` / `TemplateEasing` 都有 `getValue`） */
    easing: { getValue(t: number): number };
}

export interface CurveFillExpression {
    kind: "expression";
    expression: string;
}

export type CurveFillEvaluator = CurveFillEasing | CurveFillExpression;

export interface CurveFillInput {
    startBeat: number;
    endBeat: number;
    /** 步长按拍（已在 UI 里说明） */
    stepBeats: number;
    startX: number;
    endX: number;
    evaluator: CurveFillEvaluator;
    /** hold 的长度（拍）。非 hold 类型忽略；默认 1 拍 */
    holdBeats?: number;
}

export interface CurveSample {
    beat: number;
    /** 0..1 的进度，表达式里的 `val` */
    t: number;
    x: number;
}

/** 和 `multi.ts` 的 DESTRUCT 一致：表达式里可以直接写缓动函数名 */
const DESTRUCT = `const { easingFns } = KP;
const { ${Object.keys(KP.easingFns).join(", ")} } = easingFns;`;

/**
 * 编译表达式。
 *
 * 只做一次，不要在循环里 `new Function` —— 表达式可能很长，编译开销不小。
 */
function compileEvaluator(expression: string) {
    const fn = new Function(
        "val",
        "note",
        "startX",
        "endX",
        "fillCurve",
        "KP",
        DESTRUCT + "\nreturn " + expression,
    ) as (
        t: number,
        note: unknown,
        startX: number,
        endX: number,
        fill: (t: number) => number,
        kp: typeof KP,
    ) => unknown;

    return fn;
}

/** 表达式里的 `fillCurve(val)`：按进度在起止 X 之间插值 */
const linearFill = (t: number, startX: number, endX: number) =>
    startX + t * (endX - startX);

/**
 * 按步长把曲线采样成 (beat, x) 序列。
 *
 * 包含两端：起点和终点都会生成音符。`stepBeats` 除不尽时最后**不会**补一个
 * 终点之外的点；终点由循环条件 `beat <= endBeat + eps` 保证取到。
 */
export function sampleCurve(input: CurveFillInput): CurveSample[] {
    const { startBeat, endBeat, stepBeats, startX, endX, evaluator } = input;

    if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat)) {
        throw new Error("起止时间必须是数字");
    }

    if (!(stepBeats > 0) || !Number.isFinite(stepBeats)) {
        throw new Error("步长必须大于 0");
    }

    if (endBeat < startBeat) {
        throw new Error("终点时间不能早于起点时间");
    }

    const span = endBeat - startBeat;
    const getValue =
        evaluator.kind === "eased"
            ? evaluator.easing.getValue.bind(evaluator.easing)
            : null;
    const expression =
        evaluator.kind === "expression"
            ? compileEvaluator(evaluator.expression)
            : null;

    const samples: CurveSample[] = [];
    /*
     * 用整数下标算 beat（避免浮点累加误差），先铺满严格小于终点的点，
     * 最后无条件补一个终点。
     *
     * 不能写成 `i <= floor(span/step)` 然后最后一个改成 endBeat —— step
     * 除不尽时会丢掉倒数第二个点（4 / 1.5 会变成 0, 1.5, 4，少了 3）。
     */
    const count = Math.ceil(span / stepBeats - 1e-9);

    const push = (beat: number) => {
        const t = span === 0 ? 0 : (beat - startBeat) / span;

        let x: number;

        if (getValue) {
            x = startX + getValue(t) * (endX - startX);
        } else if (expression) {
            const raw = expression(
                t,
                null,
                startX,
                endX,
                (v: number) => linearFill(v, startX, endX),
                KP,
            );

            x = typeof raw === "number" && Number.isFinite(raw) ? raw : startX;
        } else {
            x = startX;
        }

        samples.push({ beat, t, x });
    };

    for (let i = 0; i < count; i++) {
        const beat = startBeat + i * stepBeats;

        if (beat >= endBeat - 1e-9) break;

        push(beat);
    }

    // 终点总是要的（即使 step 除不尽）
    push(endBeat);

    return samples;
}

/* ==================== 生成 Note / Operation ==================== */

export interface CurveFillContext {
    chart: Chart;
    /** 画到哪条判定线上 */
    line: JudgeLine;
    noteType: NoteType;
    /** 可选：给生成的每个音符挂上这个宏 */
    macro?: NoteMacro;
    /** 新音符的其它默认字段（速度 / 上滑 / 大小…） */
    defaults?: Partial<NoteDataKPA>;
}

export interface CurveFillOutcome {
    notes: Note[];
    /** 已按顺序排好：先整批添加，再逐个挂宏 */
    operations: Op.Operation[];
    /** 整批填充作为一条可撤销操作（具名类，撤销栈可读） */
    operation: Op.Operation;
}

/**
 * 生成一批音符和对应的操作。
 *
 * 调用方直接提交 `outcome.operation`，这样整批填充是**一条**可撤销操作。
 */
export function buildCurveFill(
    input: CurveFillInput,
    context: CurveFillContext,
): CurveFillOutcome {
    const samples = sampleCurve(input);
    const notes: Note[] = [];
    const operations: Op.Operation[] = [];
    /*
     * hold 必须有长度，而且不能塞进普通 NNList —— kipphi 的
     * `JudgeLine.getNode()` 会按 `note.type === NoteType.hold` 自动选 HNList
     * （`src/judgeline.ts:769`），`MultiNoteAddOperation` 内部走的就是那条路。
     * 所以这里只要保证 `type` 正确、`endTime` 非空即可。
     */
    const holdBeats =
        input.holdBeats !== undefined && input.holdBeats > 0
            ? input.holdBeats
            : 1;

    for (const sample of samples) {
        const startTime: KP.TimeT = [sample.beat, 0, 1];
        const endTime: KP.TimeT =
            context.noteType === NoteType.hold
                ? [sample.beat + holdBeats, 0, 1]
                : [...startTime];

        const defaults = context.defaults ?? {};
        const speed = defaults.speed ?? 1;

        const note = Note.fromKPAJSON(
            {
                alpha: 255,
                size: 1,
                ...defaults,
                speed,
                /*
                 * **必须显式给 `absoluteYOffset`。**
                 *
                 * `Note` 构造函数是 `data.absoluteYOffset ?? data.yOffset * speed`
                 * —— 两个都没给就是 `undefined * 1 = NaN`，列表 id 变成
                 * `$1oNaN`，同一条线上所有 hold 会被当成同一个 yOffset。
                 */
                absoluteYOffset: defaults.absoluteYOffset ?? 0,
                type: context.noteType,
                startTime,
                endTime,
                positionX: sample.x,
            } as NoteDataKPA,
            context.chart,
            "",
        );

        notes.push(note);
    }

    if (notes.length > 0) {
        operations.push(new Op.MultiNoteAddOperation(notes, context.line));
    }

    if (context.macro) {
        for (const note of notes) {
            operations.push(new Op.NoteMacroAssignOperation(context.macro, note));
        }
    }

    return {
        notes,
        operations,
        operation: new Op.MultiNoteAddWithMacroOperation(
            notes,
            context.line,
            context.macro,
        ),
    };
}
