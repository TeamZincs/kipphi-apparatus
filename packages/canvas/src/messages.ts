// 注意：这些字符串里可以带 `\n`，绘制时会按行拆开画（见 `drawNoTarget`）
const zhHans = {
    NO_TARGET: (layer: string, type: string) =>
        `没有目标序列\n(${layer}, ${type}) 点击创建`,
    NO_TARGET_EASING: () => "没有指定目标缓动",

    // 复制粘贴的反馈。键名由调用方用 `describeBinding()` 拼好传进来 ——
    // mac 上那是 Cmd / Option，写死 Ctrl 会不对
    PASTE_EMPTY: () => "剪贴板是空的",

    PASTE_EXPLAIN_CUT: (copyKey: string, pasteKey: string, cutKey: string) =>
        `没有单独的「剪切」：${copyKey} 复制，${pasteKey} 粘贴（保留源），${cutKey} 粘贴后删除源`,

    PASTE_SOURCE_GONE: () =>
        "剪贴板里的元素源已被删除，无法按原序列粘贴",

    PASTE_SMART_FALLBACK: (originKey: string, currentKey: string) =>
        `已粘贴到当前序列。保持原序列：${originKey}；强制聚合到当前：${currentKey}`,
};

const zhHant = {
    NO_TARGET: (layer: string, type: string) =>
        `沒有目標序列\n(${layer}, ${type}) 點擊創建`,
    NO_TARGET_EASING: () => "沒有指定目標緩動",

    PASTE_EMPTY: () => "剪貼板是空的",

    PASTE_EXPLAIN_CUT: (copyKey: string, pasteKey: string, cutKey: string) =>
        `沒有單獨的「剪下」：${copyKey} 複製，${pasteKey} 貼上（保留來源），${cutKey} 貼上後刪除來源`,

    PASTE_SOURCE_GONE: () =>
        "剪貼板裡的元素來源已被刪除，無法按原序列貼上",

    PASTE_SMART_FALLBACK: (originKey: string, currentKey: string) =>
        `已貼到當前序列。保持原序列：${originKey}；強制聚合到當前：${currentKey}`,
};

const en = {
    NO_TARGET: (layer: string, type: string) =>
        `No target sequence\n(${layer}, ${type}) click to create`,
    NO_TARGET_EASING: () => "You didn't specify a target easing",

    PASTE_EMPTY: () => "The clipboard is empty",

    PASTE_EXPLAIN_CUT: (copyKey: string, pasteKey: string, cutKey: string) =>
        `There is no plain "cut": ${copyKey} copies, ${pasteKey} pastes (source kept), ${cutKey} pastes then removes the source`,

    PASTE_SOURCE_GONE: () =>
        "The clipboard source has been deleted, so it can't be pasted back into its original sequence",

    PASTE_SMART_FALLBACK: (originKey: string, currentKey: string) =>
        `Pasted into the current sequence. Keep the original: ${originKey}; force into current: ${currentKey}`,
};

const locales = {
    "zh-Hans": zhHans,
    "zh-Hant": zhHant,
    en: en,
};

export const messages = new Proxy(zhHans, {
    get: (target, p: keyof typeof zhHans) => {
        return locales[locale][p] || target[p];
    },
});

type LocaleKey = keyof typeof locales;

/** 当前语言。收窄成 `LocaleKey`，这样 `locales[locale]` 不必加索引签名 */
let locale: LocaleKey = "en";

export function setLocale(newLocale: LocaleKey | string): void {
    if (newLocale in locales) locale = newLocale as LocaleKey;
}
