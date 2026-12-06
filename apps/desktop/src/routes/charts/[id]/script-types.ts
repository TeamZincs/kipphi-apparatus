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
