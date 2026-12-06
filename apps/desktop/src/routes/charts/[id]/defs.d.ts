// 占位注释：`MonacoEdtior.grain` 用 `TYPES.slice(1)` 去掉第一行，这里留一行别放声明。
/*
 * 用户脚本的类型声明模板（喂给 Monaco 的 TS 服务）。
 *
 * 运行时脚本作用域里有什么，以 `MonacoEdtior.grain` 的 `execute()` 为准 ——
 * 它用 `new Function("KP", "context", ...)` 拼了一段前导代码：
 *
 *     const Op = KP.Op;
 *     const { useToOperable, operate, op } = Op.ez;
 *     const { Operation, ComplexOperation } = Op;
 *     const ctx = context;
 *
 * 所以这里要声明的就是这几样，多一个少一个都会让补全和类型检查对不上。
 *
 * 三个占位符由 `getTypes()` 在挂载时替换：
 *
 *   __GLOBAL__             → global（配合下面的 `declare global`）
 *   __ENS_T__              → 当前事件类型对应的值类型：string / RGB / number
 */
import type * as KPNS from "kipphi";
import type { RGB } from "kipphi";

declare __GLOBAL__ {
    /** kipphi 的完整命名空间 */
    const KP: typeof KPNS;

    /** `KP.Op` 的简写 */
    const Op: typeof KPNS.Op;
    const Operation: typeof KPNS.Op.Operation;
    const ComplexOperation: typeof KPNS.Op.ComplexOperation;

    /** 把裸对象包成可提交的形态 */
    const useToOperable: typeof KPNS.Op.ez.useToOperable;
    const operate: typeof KPNS.Op.ez.operate;

    /**
     * 把一批改动合成**一条**可撤销的操作提交。
     *
     * 想在回调里拿到可操作对象就用这个；需要更精细的控制时用 `context.op`。
     */
    const op: (fn: (operable: KPNS.Op.ez.ToOperable) => void) => void;

    /** 脚本上下文（`ctx` 和 `context` 是同一个对象） */
    const ctx: ScriptingContext;
    const context: ScriptingContext;

    interface ScriptingContext {
        /** 当前选中的音符 */
        selectedNote: KPNS.Note;
        selectedNotes: Set<KPNS.Note>;

        /**
         * 当前选中的事件节点。
         *
         * `__ENS_T__` 会被替换成当前事件类型的值类型 —— 数值事件是 `number`、
         * 文本事件是 `string`、颜色事件是 `RGB`。
         */
        selectedNode: KPNS.EventNode<__ENS_T__>;
        selectedNodes: Set<KPNS.EventNode<__ENS_T__>>;

        /** 当前选中的判定线 */
        selectedLine: KPNS.JudgeLine;

        chart: KPNS.Chart;
        operationList: KPNS.Op.OperationList;

        op(fn: (operable: KPNS.Op.ez.ToOperable) => void): void;

        /**
         * 往面板下方输出一行日志。
         *
         * 脚本里没法用 `console.log` —— 那个输出在 DevTools 里，用户看不见。
         * 多个参数用空格连起来，字符串原样、其它走 `JSON.stringify`。
         *
         * ```js
         * ctx.log("当前判定线", ctx.selectedLine.name, ctx.chart.judgeLines.length);
         * ```
         */
        log(...values: unknown[]): void;
    }
}
