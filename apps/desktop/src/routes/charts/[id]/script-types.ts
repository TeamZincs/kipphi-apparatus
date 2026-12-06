/**
 * 用户脚本的类型声明拼装。
 *
 * 单独放在 `.ts` 里而不是写在组件里，是为了能写单测 —— 这段逻辑非常容易
 * 静默失效：
 *
 * - `TYPES.slice(1)` 以为是「去掉第一行」，实际去掉的是一个**字符**
 * - `replace` 只换第一个，而占位符在注释和代码里各出现一次
 * - 模块名写错（`kipphi` vs `index`）会让整份声明塌成 `any`
 *
 * 任何一个出错都**不会**报构建错误，只在用户打开编辑器时看到满屏红线。
 */

/** 事件类型 -> `selectedNode` 的值类型 */
const VALUE_TYPE_BY_EVENTS_TYPE: Record<string, string> = {
    text: "string",
    color: "RGB",
};

export interface BuildScriptTypesOptions {
    /** `defs.d.ts` 的原文，含第一行占位注释 */
    template: string;
    /** 当前事件类型（`EventType` 的 key） */
    eventsType: string;
    /** 当前判定线有没有 NNList */
    hasNNList: boolean;
}

/**
 * 去掉模板的第一行。
 *
 * 用按行切分，**不能**用 `template.slice(1)` —— 那去掉的是一个字符，文件会
 * 变成 `/ 占位注释…` 开头，TS 当成未闭合正则（TS1161），后面全部失效。
 */
export function stripFirstLine(template: string): string {
    return template.split("\n").slice(1).join("\n");
}

/**
 * 把模板拼成可以直接 `addExtraLib` 的类型声明。
 *
 * 全部用 `replaceAll`：占位符可能在注释里也出现一次，`replace` 会把那次
 * 机会用掉，代码里那份反而留在产物里。
 */
export function buildScriptTypes({
    template,
    eventsType,
    hasNNList,
}: BuildScriptTypesOptions): string {
    return stripFirstLine(template)
        .replaceAll("__GLOBAL__", "global")
        .replaceAll(
            "__ENS_T__",
            VALUE_TYPE_BY_EVENTS_TYPE[eventsType] ?? "number"
        )
        .replaceAll("__NNLIST_SPECIFIED__", hasNNList ? "true" : "false");
}

/**
 * 找出没被替换掉的占位符（`__FOO__` 形式）。
 *
 * 只在单测里用，方便断言「没有漏网的」。
 */
export function findLeftoverPlaceholders(text: string): string[] {
    return [...new Set(text.match(/__[A-Z][A-Z0-9_]*__/g) ?? [])];
}

/**
 * 拼出 `new Function("KP", "context", ...)` 的函数体。
 *
 * **用户代码前面不能加 `return`。**
 *
 * 之前的写法是 `return ${code}`，本意是让脚本能「返回一个函数」当入口。
 * 但只要脚本第一行是注释（默认脚本就是），就会变成：
 *
 * ```js
 * return // 我的注释
 * ctx.log("hi");      // ← 永远不执行
 * ```
 *
 * `return` 后面换行触发 ASI，实际等价于 `return;`，后面全成了死代码 ——
 * 表现就是「点运行没反应，连 console.log 都不打」。
 *
 * 改成语句模式：用户**显式**写 `return` 依然有效（`new Function` 的函数体
 * 允许顶层 `return`），但不会再因为一行注释把整个脚本吞掉。
 */
export function buildScriptBody(code: string): string {
    return [
        "const Op = KP.Op;",
        "const { useToOperable, operate, op } = Op.ez;",
        "const { Operation, ComplexOperation } = Op;",
        "const ctx = context;",
        // 空行隔开，用户代码从新的一行开始
        "",
        code,
        "",
    ].join("\n");
}

/**
 * 新建脚本时的默认内容。
 *
 * 放在这里而不是组件里，是为了让单测能**真跑一遍** —— 它自己就踩过一次坑：
 * 首行是注释，配上旧的 `return ${code}` 直接变成死代码。
 */
export const DEFAULT_SCRIPT = `// Ctrl+Enter 或点下方「运行」
// 输出在下方消息区；改动通过 ctx.op 提交，算一条可撤销的操作

ctx.log("共", ctx.chart.judgeLines.length, "条判定线");

ctx.op(o => {

});
`;


