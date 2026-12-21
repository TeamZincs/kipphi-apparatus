/**
 * 移动端设置（语言、主题相关、自动保存、缓动 ID、画布/播放器、视频、资源包）。
 *
 * 桌面端的 `settings.ts` 有一堆播放 / 画布参数；这里对齐桌面端全局设置中
 * 移动端适用的部分（热键、自定义数据目录除外），读写走 `localStorage`，
 * 刷新后不会丢；测试等无 localStorage 环境下回退默认值。
 */

export type Lang = 'zh-Hans' | 'zh-Hant' | 'en';

const LANG_KEY = 'kpa.lang';
const RESPACK_KEY = 'kpa.respack';

function storageGet(key: string): string | null {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
}

function storageSet(key: string, value: string): void {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, value);
}

function readNumber(key: string, fallback: number): number {
    const raw = storageGet(key);
    if (raw === null) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
}

function writeNumber(key: string, value: number): void {
    storageSet(key, String(value));
}

function readBool(key: string, fallback: boolean): boolean {
    const raw = storageGet(key);
    if (raw === null) return fallback;
    return raw === '1';
}

function writeBool(key: string, value: boolean): void {
    storageSet(key, value ? '1' : '0');
}

/** 按浏览器语言猜一个默认值 */
function defaultLang(): Lang {
    const raw = (navigator.language ?? '').toLowerCase();

    if (raw.startsWith('zh-tw') || raw.startsWith('zh-hk') || raw.startsWith('zh-hant')) {
        return 'zh-Hant';
    }

    if (raw.startsWith('zh')) return 'zh-Hans';

    return 'en';
}

export const KPASettings = {
    get lang(): Lang {
        const stored = storageGet(LANG_KEY);

        if (stored === 'zh-Hans' || stored === 'zh-Hant' || stored === 'en') return stored;

        return defaultLang();
    },
    // 收 `string`：`i18n.ts` 的 `locale.set(value: string)` 直接转发过来
    set lang(value: string) {
        storageSet(LANG_KEY, value);
    },

    /** R 键放 Hold：`rpe` 按一下放头再按一下放尾；`drag` 按住 R 按下放头、松开放尾 */
    get holdKeyMode(): "rpe" | "drag" {
        return storageGet("kpa.holdKeyMode") === "drag" ? "drag" : "rpe";
    },
    set holdKeyMode(value: "rpe" | "drag") {
        storageSet("kpa.holdKeyMode", value === "drag" ? "drag" : "rpe");
    },

    /** 移动端没有键盘快捷键，默认开启自动保存以保留原有的防丢体验 */
    get autosaveEnabled(): boolean {
        return readBool("kpa.autosaveEnabled", true);
    },
    set autosaveEnabled(value: boolean) {
        writeBool("kpa.autosaveEnabled", value);
    },
    get autosaveInterval(): number {
        return Math.max(1, Math.round(readNumber("kpa.autosaveInterval", 60)));
    },
    set autosaveInterval(value: number) {
        writeNumber("kpa.autosaveInterval", Math.max(1, Math.round(value)));
    },

    get useRpeEasingId(): boolean {
        return readBool("kpa.useRpeEasingId", false);
    },
    set useRpeEasingId(value: boolean) {
        writeBool("kpa.useRpeEasingId", value);
    },

    get playerHeight(): number {
        return Math.max(1, Math.round(readNumber("kpa.playerHeight", 900)));
    },
    set playerHeight(value: number) {
        writeNumber("kpa.playerHeight", Math.max(1, Math.round(value)));
    },

    /** 视频解码调优：默认值和原来移动端写死的参数保持一致 */
    get videoBufferSize(): number {
        return Math.max(1, Math.round(readNumber("kpa.videoBufferSize", 6)));
    },
    set videoBufferSize(value: number) {
        writeNumber("kpa.videoBufferSize", Math.max(1, Math.round(value)));
    },
    get videoLookahead(): number {
        return Math.max(1, Math.round(readNumber("kpa.videoLookahead", 3)));
    },
    set videoLookahead(value: number) {
        writeNumber("kpa.videoLookahead", Math.max(1, Math.round(value)));
    },
    get videoRetainFrames(): number {
        return Math.max(1, Math.round(readNumber("kpa.videoRetainFrames", 4)));
    },
    set videoRetainFrames(value: number) {
        writeNumber("kpa.videoRetainFrames", Math.max(1, Math.round(value)));
    },
    get videoTrimByRequest(): boolean {
        return readBool("kpa.videoTrimByRequest", true);
    },
    set videoTrimByRequest(value: boolean) {
        writeBool("kpa.videoTrimByRequest", value);
    },

    /** 当前资源包 id；Default 表示内置包 */
    get respack(): string {
        return storageGet(RESPACK_KEY) || "Default";
    },
    set respack(value: string) {
        storageSet(RESPACK_KEY, value || "Default");
    }
};
