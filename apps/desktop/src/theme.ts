import { writable } from "@graints/runtime";

export type ThemeName = "light" | "dark";

const STORAGE_KEY = "kpa.desktop.theme";

const stored = (): ThemeName | null => {
    try {
        const value = localStorage.getItem(STORAGE_KEY);

        return value === "light" || value === "dark" ? value : null;
    } catch {
        return null;
    }
};

/** 桌面端默认保持原有的深色界面；用户在设置里切过之后记住选择 */
export const theme = writable<ThemeName>(stored() ?? "dark");

export function applyTheme(value: ThemeName): void {
    document.documentElement.dataset.theme = value;

    try {
        localStorage.setItem(STORAGE_KEY, value);
    } catch {
        // 隐私模式下写不了就算了，不影响界面
    }
}

export function setTheme(value: ThemeName): void {
    theme.set(value);
}

export function toggleTheme(): void {
    theme.set(theme.get() === "dark" ? "light" : "dark");
}

// writable 订阅会立即回调一次，首次加载就能把主题落到 <html data-theme>
theme.subscribe(applyTheme);
