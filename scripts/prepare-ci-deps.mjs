#!/usr/bin/env node
/**
 * CI 发布构建前，把工作区里指向本地仓库的 `link:` 依赖改成 npm 上已发布的版本。
 *
 * 本地开发保留 `link:`（见 AGENTS.md），但 GitHub Actions 上没有同级仓库，
 * 所以 release workflow 在 `bun install` 之前先跑这个脚本，按
 * `.github/release-deps.json` 改写 package.json。改写只发生在 runner 上，
 * 不会提交回仓库。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const depsFile = join(ROOT, '.github/release-deps.json');
const published = JSON.parse(readFileSync(depsFile, 'utf8').replace(/^\uFEFF/, ''));

/** 只在测试里用、没有发布到 npm 的本地包 */
const DROP_LINKS = new Set(['@graints/compiler']);

const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

function collectPackageJsons() {
    const files = [join(ROOT, 'package.json')];

    for (const group of ['apps', 'packages']) {
        const dir = join(ROOT, group);
        if (!existsSync(dir)) continue;

        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const file = join(dir, entry.name, 'package.json');
            if (existsSync(file)) files.push(file);
        }
    }

    return files;
}

const changes = [];

for (const file of collectPackageJsons()) {
    const raw = readFileSync(file, 'utf8');
    const bom = raw.charCodeAt(0) === 0xfeff;
    const data = JSON.parse(bom ? raw.slice(1) : raw);
    let changed = false;

    for (const section of SECTIONS) {
        const map = data[section];
        if (!map) continue;

        for (const [name, spec] of Object.entries(map)) {
            if (typeof spec !== 'string' || !spec.startsWith('link:')) continue;

            if (Object.prototype.hasOwnProperty.call(published, name)) {
                map[name] = published[name];
                changed = true;
                changes.push(`${file.replace(ROOT, '.')}: ${section}.${name} ${spec} -> ${published[name]}`);
                continue;
            }

            if (DROP_LINKS.has(name)) {
                delete map[name];
                changed = true;
                changes.push(`${file.replace(ROOT, '.')}: 移除 ${section}.${name}（${spec}）`);
                continue;
            }

            throw new Error(
                `${file.replace(ROOT, '.')} 里的 ${section}.${name} 还是 ${spec}，` +
                    `但 .github/release-deps.json 里没有对应版本`
            );
        }
    }

    if (!changed) continue;

    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    let out = JSON.stringify(data, null, 4).replace(/\n/g, eol);
    if (/\r?\n$/.test(raw)) out += eol;
    if (bom) out = '\uFEFF' + out;

    writeFileSync(file, out);
}

if (changes.length === 0) {
    console.log('[prepare-ci-deps] 没有需要改写的 link: 依赖');
} else {
    console.log('[prepare-ci-deps] 已把 link: 依赖改成发布版本:');
    for (const line of changes) console.log(`  - ${line}`);
}
