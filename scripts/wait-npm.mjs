#!/usr/bin/env node
/**
 * 等待 npm registry 上的包版本可查。
 *
 * 默认读取 `.github/release-deps.json`，也可以直接传 `pkg@version` 参数：
 *   node scripts/wait-npm.mjs
 *   node scripts/wait-npm.mjs kipphi@3.0.0-beta.1 kipphi-player@3.0.0-beta.1
 *
 * 发布链里上游仓库的 workflow 是异步的：KPA 的 release workflow 可能在
 * kipphi / kipphi-player / grain 还没发布完成时就被 tag 触发了。这里挂起等待，
 * 本地就可以一次把所有仓库的提交和 tag 都推上去。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, '..');

const timeoutMs = Number(process.env.WAIT_NPM_TIMEOUT_MS ?? 30 * 60 * 1000);
const intervalMs = Number(process.env.WAIT_NPM_INTERVAL_MS ?? 15_000);

function parseSpec(spec) {
    const at = spec.lastIndexOf('@');
    if (at <= 0 || at === spec.length - 1) {
        throw new Error(`无效的包版本写法: ${spec}（应为 pkg@version）`);
    }
    return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

function loadSpecs() {
    const args = process.argv.slice(2);

    if (args.length > 0) return args.map(parseSpec);

    const file = resolve(ROOT, '.github/release-deps.json');
    const deps = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

    return Object.entries(deps).map(([name, version]) => ({ name, version }));
}

function registryUrl(name, version) {
    // scoped 包要编码斜杠，但保留开头的 @
    const encoded = name.replace('/', '%2F');
    return `https://registry.npmjs.org/${encoded}/${encodeURIComponent(version)}`;
}

async function isPublished(name, version) {
    try {
        const res = await fetch(registryUrl(name, version), {
            headers: { accept: 'application/json' }
        });

        if (res.status === 404) return false;
        if (!res.ok) {
            console.log(`[wait-npm] ${name}@${version} registry 返回 ${res.status}，继续重试`);
            return false;
        }

        const data = await res.json();
        return data.version === version;
    } catch (error) {
        console.log(`[wait-npm] 请求 ${name}@${version} 失败: ${error.message}，继续重试`);
        return false;
    }
}

const specs = loadSpecs();

if (specs.length === 0) {
    console.log('[wait-npm] 没有需要等待的依赖');
    process.exit(0);
}

const pending = new Map(specs.map((spec) => [`${spec.name}@${spec.version}`, spec]));
const deadline = Date.now() + timeoutMs;

console.log(`[wait-npm] 等待以下包在 npm 上可查（超时 ${Math.round(timeoutMs / 60000)} 分钟）:`);
for (const key of pending.keys()) console.log(`  - ${key}`);

while (pending.size > 0) {
    const results = await Promise.all(
        [...pending.values()].map(async (spec) => ({
            spec,
            ok: await isPublished(spec.name, spec.version)
        }))
    );

    for (const { spec, ok } of results) {
        if (!ok) continue;
        const key = `${spec.name}@${spec.version}`;
        pending.delete(key);
        console.log(`[wait-npm] ✓ ${key} 已发布`);
    }

    if (pending.size === 0) break;

    if (Date.now() >= deadline) {
        console.error('[wait-npm] 等待超时，仍未发布的包:');
        for (const key of pending.keys()) console.error(`  - ${key}`);
        process.exit(1);
    }

    console.log(`[wait-npm] 还有 ${pending.size} 个包未就绪，${intervalMs / 1000}s 后重试`);
    await new Promise((r) => setTimeout(r, intervalMs));
}

console.log('[wait-npm] 所有依赖均已发布');
