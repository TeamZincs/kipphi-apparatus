/**
 * 把依赖用到的许可证正文收进仓库根的 `THIRD_PARTY/`。
 *
 * 为什么不用「构建期直接从 node_modules 读」：
 *
 * - 文件名五花八门（`LICENSE` / `LICENSE.md` / `LICENSE-MIT` / `LICENSE.markdown`）
 * - `@tauri-apps/plugin-fs` 这种包**只有** `LICENSE.spdx`（SPDX 标签文档，
 *   不是正文），没有可读的全文
 * - 双许可包会把正文拆成两个文件，顺序也没有保证
 *
 * 收成 `<SPDX>.txt` 之后，构建期只管按 id 读一个固定路径，缺了什么一眼看得出来。
 *
 * 用法（加依赖之后重跑一次）：
 *
 *     bun scripts/collect-licenses.mts
 *
 * **不覆盖已有文件** —— 手改过的内容（比如补上上游没发的 GPL 全文）不会被冲掉。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE_MODULES = resolve(REPO_ROOT, "node_modules");
const OUTPUT_DIR = resolve(REPO_ROOT, "THIRD_PARTY");

/** 参与收集的 app（它们的 `dependencies` 就是「第三方」来源） */
const APPS = ["apps/desktop", "apps/mobile"];

/** 工作区内互相 link 的包，不算第三方 */
const INTERNAL_PACKAGES = new Set([
    "kipphi",
    "kipphi-player",
    "@kpa/canvas",
    "@kpa/shared",
    "@kpa/ui",
    "@graints/runtime"
]);

/** 名字像许可证的文件 */
const LICENSE_FILE_PATTERN = /^(?:licen[cs]e|copying)(?:[.\-_][a-z0-9.\-_]+)?$/i;

/** 名字像许可证、但不是正文的（SPDX 标签文档、元数据） */
const NOT_LICENSE_TEXT = /\.(?:spdx|json|xml|ya?ml)$/i;

interface Found {
    name: string;
    text: string;
}

function licenseFiles(pkg: string): Found[] {
    const dir = resolve(NODE_MODULES, pkg);

    let entries: string[];

    try {
        entries = readdirSync(dir);
    } catch {
        return [];
    }

    return entries
        .filter((name) => LICENSE_FILE_PATTERN.test(name) && !NOT_LICENSE_TEXT.test(name))
        .map((name) => {
            try {
                return { name, text: readFileSync(resolve(dir, name)).toString().trim() };
            } catch {
                return { name, text: "" };
            }
        })
        .filter((file) => file.text.length > 0);
}

/** `MIT OR Apache-2.0` → `['MIT', 'Apache-2.0']` */
function splitLicenseIds(license: string): string[] {
    return license
        .replace(/[()]/g, "")
        .split(/\s+(?:OR|AND)\s+|\//i)
        .map((part) => part.trim())
        .filter(Boolean);
}

/** 文件名里带哪个 SPDX，就当成哪一份 */
function licenseIdOfFile(fileName: string, ids: string[]): string | null {
    const compact = fileName.toUpperCase().replace(/[^A-Z0-9]/g, "");

    for (const id of ids) {
        const key = id.toUpperCase().replace(/[^A-Z0-9]/g, "");

        if (key && compact.includes(key)) return id;
    }

    return null;
}

// ------------------------------------------------------------------ 收集

interface Dependency {
    name: string;
    license: string;
}

const dependencies: Dependency[] = [];
const seen = new Set<string>();

for (const app of APPS) {
    const pkgPath = resolve(REPO_ROOT, app, "package.json");

    if (!existsSync(pkgPath)) continue;

    const pkg = JSON.parse(readFileSync(pkgPath).toString());

    for (const name of Object.keys(pkg.dependencies ?? {})) {
        if (INTERNAL_PACKAGES.has(name) || seen.has(name)) continue;

        seen.add(name);

        const metaPath = resolve(NODE_MODULES, name, "package.json");

        if (!existsSync(metaPath)) continue;

        const meta = JSON.parse(readFileSync(metaPath).toString());
        const raw = meta.license;
        const license =
            raw && typeof raw === "object" ? (raw.type ?? "UNKNOWN") : (raw ?? "UNKNOWN");

        dependencies.push({ name, license });
    }
}

mkdirSync(OUTPUT_DIR, { recursive: true });

/** SPDX -> 正文（同一种只留一份） */
const collected = new Map<string, string>();
const missing = new Map<string, string[]>();

for (const dep of dependencies) {
    const files = licenseFiles(dep.name);
    const ids = splitLicenseIds(dep.license);

    for (const id of ids) {
        if (collected.has(id)) continue;

        const matched = files.find((file) => licenseIdOfFile(file.name, [id]) === id);
        const text = matched?.text ?? (ids.length === 1 ? files[0]?.text : undefined);

        if (text) {
            collected.set(id, text);
            continue;
        }

        const list = missing.get(id) ?? [];
        list.push(dep.name);
        missing.set(id, list);
    }
}

let written = 0;
let skipped = 0;

for (const [id, text] of [...collected].sort((a, b) => a[0].localeCompare(b[0]))) {
    const file = resolve(OUTPUT_DIR, `${id}.txt`);

    if (existsSync(file)) {
        skipped += 1;
        continue;
    }

    writeFileSync(file, `${text}\n`);
    written += 1;
    console.log(`  写入 ${id}.txt`);
}

console.log("");
console.log(`完成：新增 ${written} 个，已存在 ${skipped} 个 -> ${OUTPUT_DIR}`);

if (missing.size > 0) {
    console.log("");
    console.log("以下许可证上游没发正文，需要手动补 THIRD_PARTY/<id>.txt：");

    for (const [id, pkgs] of missing) {
        if (collected.has(id)) continue;
        console.log(`  ${id}（${pkgs.join(", ")}）`);
    }
}
