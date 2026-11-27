import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * `tauri build` 的 beforeBuildCommand。
 *
 * 不这么做的代价：每次 build 都重跑一遍 vite（约 15 秒），而 vite 会**重写**
 * `build/` 里的每个文件 —— mtime 全变。
 *
 * `tauri-build` 给 `frontendDist` 里的文件都发了 `cargo:rerun-if-changed`，
 * mtime 一变 build script 就重跑，`tauri::generate_context!()` 重新展开，
 * 于是**主 crate 整个重编 + 链接**（约 80 秒）。改没改代码都一样。
 *
 * 实测：两次 `tauri build --no-bundle` 都是 96-97 秒，其中主 crate 重编占 80+。
 *
 * 这里在源码没动时直接退出，`build/` 保持原样 —— 后面的 cargo 就能
 * `Finished` 秒过。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAMP = path.join(ROOT, 'build', 'index.html');

/** 构建输入：这些变了就必须重建前端 */
const INPUTS = ['src', 'static', 'index.html', 'vite.config.mts', 'package.json'];

/** 遍历时跳过的目录（太大，且不是构建输入） */
const SKIP = new Set(['node_modules', '.grain-shadow', 'build', 'dist-electron', 'src-tauri', '.git']);

/** 某个路径（文件或目录）里最新的 mtime；不存在算 0 */
function newest(target) {
    if (!existsSync(target)) return 0;

    const info = statSync(target);

    if (!info.isDirectory()) return info.mtimeMs;

    let latest = info.mtimeMs;

    for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue;

        latest = Math.max(latest, newest(path.join(target, entry.name)));
    }

    return latest;
}

const sourceTime = Math.max(...INPUTS.map((name) => newest(path.join(ROOT, name))));
const builtTime = existsSync(STAMP) ? statSync(STAMP).mtimeMs : 0;

if (builtTime > 0 && sourceTime <= builtTime) {
    console.log('[build-if-needed] 前端源码没有改动，跳过 vite build');
    process.exit(0);
}

console.log('[build-if-needed] 前端有改动，开始构建');

const result = spawnSync('bun', ['--smol', 'run', 'build'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32'
});

process.exit(result.status ?? 1);
