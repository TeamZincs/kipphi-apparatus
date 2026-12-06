/**
 * 画布编辑器的键位表与匹配。
 *
 * ## 为什么不引库
 *
 * 比过 tinykeys / hotkeys-js / mousetrap / keymaster：后三个都用已废弃的
 * `keyCode` / `which`，且 mousetrap 2019 年后基本停更。tinykeys 本身没问题
 * （~1KB、零依赖、`$mod` 跨平台、`code`/`key` 双匹配），但它把键位表达成
 * **字符串**：
 *
 * - 存 localStorage 要拼串
 * - 设置页显示要解析
 * - 捕获按键要拼回去
 *
 * 三个方向各一次转换，都是 bug 温床。我们需要的只是「结构化键位 + 精确
 * 匹配」，三十行就够，所以存结构体、自己比。
 *
 * 以后如果要做 `g i` 那种键序列，再引 tinykeys 也不迟 —— 届时键位存储不用动。
 */

/** 一个按键组合 */
export interface KeyBinding {
    /**
     * `KeyboardEvent.code`（`KeyV` / `Digit1` / `BracketLeft`）。
     *
     * **不能存 `event.key`**：macOS 上 Option+V 的 `key` 是 `√`，按布局还会
     * 变成别的字符；`code` 是物理键位，和字符无关。
     */
    code: string;
    /** Ctrl，或 macOS 上的 Cmd */
    mod: boolean;
    alt: boolean;
    shift: boolean;
}

/**
 * 可绑定的动作。
 *
 * 粘贴是 `{源} × {落点}` 的矩阵：`V` 保留源、`X` 删除源；
 * 无修饰 = 智能、`Alt` = 强制原序列、`Shift` = 强制聚合到当前序列。
 */
export type HotkeyAction =
    | "copy"
    | "paste.smart.keep"
    | "paste.smart.cut"
    | "paste.origin.keep"
    | "paste.origin.cut"
    | "paste.current.keep"
    | "paste.current.cut";

/** 默认键位。用户改了哪项就覆盖哪项，其余仍用这里 */
export const DEFAULT_HOTKEYS: Record<HotkeyAction, KeyBinding> = {
    copy: { code: "KeyC", mod: true, alt: false, shift: false },

    "paste.smart.keep": { code: "KeyV", mod: true, alt: false, shift: false },
    "paste.smart.cut": { code: "KeyX", mod: true, alt: false, shift: false },

    "paste.origin.keep": { code: "KeyV", mod: true, alt: true, shift: false },
    "paste.origin.cut": { code: "KeyX", mod: true, alt: true, shift: false },

    "paste.current.keep": { code: "KeyV", mod: true, alt: false, shift: true },
    "paste.current.cut": { code: "KeyX", mod: true, alt: false, shift: true },
};

/**
 * 动作的展示名由**应用层**给（`settings.hotkey.<action>` 之类的 i18n 键）。
 *
 * canvas 包里不放中文字面量：两端语言不同，而且这个包没有 i18n 依赖。
 */

/**
 * 是不是 macOS。
 *
 * 只影响 `mod` 取 `metaKey` 还是 `ctrlKey`。`navigator.platform` 虽然被标了
 * deprecated，但 `userAgentData` 在 Tauri / 老 WebView 里不一定有，两个都看。
 */
function isMacPlatform(): boolean {
    if (typeof navigator === "undefined") return false;

    const platform =
        (navigator as Navigator & { userAgentData?: { platform?: string } })
            .userAgentData?.platform ?? navigator.platform ?? "";

    return /mac|iphone|ipad|ipod/i.test(platform);
}

/** 当前环境里 `mod` 对应的物理修饰键是否按下 */
function isModPressed(event: KeyboardEvent): boolean {
    return isMacPlatform() ? event.metaKey : event.ctrlKey;
}

/**
 * 另一个「mod 候选键」是否被按下。
 *
 * mac 上 Cmd 和 Ctrl 都能按；Windows 上 Cmd 键基本不存在。要求它没被按下，
 * 是为了让 `Ctrl+Cmd+V` 这种不会误命中 `mod+V`。
 */
function isOtherModClean(event: KeyboardEvent): boolean {
    return isMacPlatform() ? !event.ctrlKey : !event.metaKey;
}

/** 事件是不是这个组合 */
export function matchesBinding(
    event: KeyboardEvent,
    binding: KeyBinding,
): boolean {
    return (
        event.code === binding.code &&
        isModPressed(event) === binding.mod &&
        isOtherModClean(event) &&
        event.altKey === binding.alt &&
        event.shiftKey === binding.shift
    );
}

export type HotkeyOverrides = Partial<Record<HotkeyAction, KeyBinding>>;

/**
 * 把一次 `keydown` 翻译成动作。
 *
 * 顺序按 `DEFAULT_HOTKEYS` 的键序走，用户覆盖过的用覆盖值。命中不了就
 * 返回 `null`（调用方据此决定要不要 `preventDefault()`）。
 */
export function resolveHotkey(
    event: KeyboardEvent,
    overrides?: HotkeyOverrides,
): HotkeyAction | null {
    for (const action of Object.keys(DEFAULT_HOTKEYS) as HotkeyAction[]) {
        const binding = overrides?.[action] ?? DEFAULT_HOTKEYS[action];

        if (matchesBinding(event, binding)) return action;
    }

    return null;
}

/**
 * 把按下的键转成绑定（设置页的「按下新快捷键」用）。
 *
 * 只按修饰键时返回 `null` —— 那不是一次完整的绑定。
 */
export function bindingFromEvent(event: KeyboardEvent): KeyBinding | null {
    // 纯修饰键：`code` 是 ControlLeft / ShiftRight 之类，不该被当成绑定
    if (/^(Control|Shift|Alt|Meta)(Left|Right)$/.test(event.code)) return null;

    return {
        code: event.code,
        mod: isModPressed(event),
        alt: event.altKey,
        shift: event.shiftKey,
    };
}

/**
 * 展示用的文字（`Ctrl+Alt+V`）。
 *
 * mac 上把 `Ctrl` 写成 `Cmd`，和用户键盘上的印字一致。
 */
export function describeBinding(binding: KeyBinding): string {
    const parts: string[] = [];

    if (binding.mod) parts.push(isMacPlatform() ? "Cmd" : "Ctrl");
    if (binding.alt) parts.push(isMacPlatform() ? "Option" : "Alt");
    if (binding.shift) parts.push("Shift");

    // `KeyV` → `V`，`Digit1` → `1`，其余（`BracketLeft`）原样
    parts.push(
        binding.code
            .replace(/^Key/, "")
            .replace(/^Digit/, ""),
    );

    return parts.join("+");
}

/**
 * 三个主键的展示名（复制 / 粘贴 / 移动）。
 *
 * 提示文案要说出具体键名，而 mac 上是 Cmd + Option —— 不能在文案里写死
 * `Ctrl`，所以由这里拼好再传进去。
 */
export function mainPasteKeys(): { copy: string; paste: string; cut: string } {
    return {
        copy: describeBinding(DEFAULT_HOTKEYS.copy),
        paste: describeBinding(DEFAULT_HOTKEYS["paste.smart.keep"]),
        cut: describeBinding(DEFAULT_HOTKEYS["paste.smart.cut"]),
    };
}

/** 两个绑定是不是同一个（冲突检测用） */
export function sameBinding(a: KeyBinding, b: KeyBinding): boolean {
    return (
        a.code === b.code &&
        a.mod === b.mod &&
        a.alt === b.alt &&
        a.shift === b.shift
    );
}
