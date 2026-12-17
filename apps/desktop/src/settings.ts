/**
 * 用户设置。
 *
 * 原先是 `.svelte.ts` 里的 `$state`；grain 没有跨模块的 rune，而这里的每一项
 * 要么是「读一次就够」（挂载时取初始值），要么是「在事件里读写」，
 * 所以直接落成普通对象 + localStorage 即可。
 */

import type { KeyBinding } from '@kpa/canvas/keybindings';

function readFlag(key: string) {
    return !!localStorage.getItem(key);
}

function writeFlag(key: string, value: boolean) {
    localStorage.setItem(key, value ? '1' : '');
}

function readNumber(key: string, fallback: number): number {
    const raw = localStorage.getItem(key);

    if (raw === null) return fallback;

    const value = Number(raw);

    return Number.isFinite(value) ? value : fallback;
}

function writeNumber(key: string, value: number) {
    localStorage.setItem(key, String(value));
}

/** 只有显式存过才覆盖环境默认值；没存过按当前运行时给默认 */
function readBoolDefault(key: string, fallback: boolean): boolean {
    const raw = localStorage.getItem(key);

    return raw === null ? fallback : raw === '1';
}

const IS_ELECTRON = import.meta.env.VITE_BACKEND === 'electron';

let lang = localStorage.getItem('lang') || 'zh-Hans';

export const KPASettings = {
    get useRpeEasingId() {
        return readFlag('useRpeEasingId');
    },
    set useRpeEasingId(value: boolean) {
        writeFlag('useRpeEasingId', value);
    },
    get lang() {
        return lang;
    },
    set lang(value: string) {
        localStorage.setItem('lang', value);
        lang = value;
    },
    get autosaveEnabled() {
        return readFlag('autosaveEnabled');
    },
    set autosaveEnabled(value: boolean) {
        writeFlag('autosaveEnabled', value);
    },
    get autosaveInterval() {
        const it = localStorage.getItem('autosaveInterval');
        return it === null ? 60 : parseInt(it);
    },
    set autosaveInterval(value: number) {
        localStorage.setItem('autosaveInterval', value.toString());
    },
    get respack() {
        const it = localStorage.getItem('respack');
        return it || 'Default';
    },
    set respack(value: string) {
        localStorage.setItem('respack', value);
    },
    get playerHeight() {
        const it = localStorage.getItem('playerHeight');
        return parseInt(it) || 900;
    },
    set playerHeight(value: number) {
        localStorage.setItem('playerHeight', value + '');
    },
    /** 播放区域的宽高比（宽 / 高）。缺省 3:2 */
    get aspectRatio() {
        const stored = localStorage.getItem('aspectRatio');
        const value = stored === null ? NaN : parseFloat(stored);

        // 没存过 / 存坏了都退回 3:2
        return Number.isFinite(value) && value > 0 ? value : 3 / 2;
    },
    set aspectRatio(value: number) {
        localStorage.setItem('aspectRatio', value + '');
    },
    get useRpeWheel() {
        const it = localStorage.getItem('usesRpeWheel');
        return it === null ? true : it === '1';
    },
    set useRpeWheel(value: boolean) {
        localStorage.setItem('usesRpeWheel', value ? '1' : '');
    },
    /** R 键放 Hold 的方式：`rpe` 按一下放头再按一下放尾；`drag` 按住 R 按下放头、松开放尾 */
    get holdKeyMode(): "rpe" | "drag" {
        return localStorage.getItem('holdKeyMode') === 'drag' ? 'drag' : 'rpe';
    },
    set holdKeyMode(value: "rpe" | "drag") {
        localStorage.setItem('holdKeyMode', value === 'drag' ? 'drag' : 'rpe');
    },
    get baseOffset() {
        const it = localStorage.getItem('baseOffset');
        return it === null ? 0.036 : parseFloat(it);
    },
    set baseOffset(value: number) {
        localStorage.setItem('baseOffset', value.toString());
    },
    get replayCompensation() {
        const it = localStorage.getItem('replayCompensation');
        return it === null ? 0 : parseFloat(it);
    },
    set replayCompensation(value: number) {
        localStorage.setItem('replayCompensation', value.toString());
    },
    get renderingOffset() {
        const it = localStorage.getItem('renderingOffset');
        return it === null ? -0.1 : parseFloat(it);
    },
    set renderingOffset(value: number) {
        localStorage.setItem('renderingOffset', value.toString());
    },

    /*
     * 视频解码调优。
     *
     * 每个环境的硬件解码输出纹理池大小不同：WebView2 常见只有 6 张，
     * Electron 的 Chromium 池子更大。这些值不写死在播放器里，由用户在
     * 设置里按自己的机器调；修改后下次打开谱面生效。
     */
    get videoBufferSize() {
        return readNumber('videoBufferSize', IS_ELECTRON ? 6 : 12);
    },
    set videoBufferSize(value: number) {
        writeNumber('videoBufferSize', Math.max(1, Math.round(value)));
    },
    get videoLookahead() {
        return readNumber('videoLookahead', IS_ELECTRON ? 3 : 6);
    },
    set videoLookahead(value: number) {
        writeNumber('videoLookahead', Math.max(1, Math.round(value)));
    },
    get videoRetainFrames() {
        return readNumber('videoRetainFrames', IS_ELECTRON ? 6 : 3);
    },
    set videoRetainFrames(value: number) {
        writeNumber('videoRetainFrames', Math.max(1, Math.round(value)));
    },
    /**
     * 按请求位置丢旧帧（推荐）。关掉后退回“链表长度超过 retain 就从头丢”。
     */
    get videoTrimByRequest() {
        return readBoolDefault('videoTrimByRequest', !IS_ELECTRON);
    },
    set videoTrimByRequest(value: boolean) {
        writeFlag('videoTrimByRequest', value);
    },

    /**
     * 用户改过的键位（只存**和默认值不同**的项）。
     *
     * 存增量而不是整份：以后新增动作、或者调整某个默认键位，老用户的配置
     * 不会被冻结在旧默认值上。
     *
     * 解析失败就当没改过 —— 一条坏记录不该让编辑器起不来。
     */
    get keybindings(): Partial<Record<string, KeyBinding>> {
        try {
            const raw = localStorage.getItem('keybindings');

            if (!raw) return {};

            const parsed: unknown = JSON.parse(raw);

            return parsed && typeof parsed === 'object'
                ? (parsed as Partial<Record<string, KeyBinding>>)
                : {};
        } catch {
            return {};
        }
    },
    set keybindings(value: Partial<Record<string, KeyBinding>>) {
        localStorage.setItem('keybindings', JSON.stringify(value));
    }
};
