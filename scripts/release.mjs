#!/usr/bin/env bun
/**
 * KPA 发布脚本：改版本号 → 提交 → 打 tag → 推送。
 *
 * 推送后由 GitHub Actions 完成构建和发布（见 .github/workflows/release.yml），
 * 不再在本地直接打安装包或发 npm。
 *
 * 用法：
 *   bun scripts/release.mjs <version> [--yes] [--no-push]
 *   bun scripts/release.mjs <version> --all [--grain <version>] [--kipphi <version>] [--player <version>] [--yes] [--no-push]
 *
 * --all 会按顺序调用同级目录下 kipphi / kipphi-player / grain 仓库的发布脚本，
 * 最后统一推送四个仓库的提交和 tag；上游依赖发布由 CI 里的等待步骤衔接。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = resolve(ROOT, '..');

const REPOS = {
    kipphi: { dir: join(WORKSPACE, 'kipphi'), branch: 'main', label: 'kipphi' },
    player: { dir: join(WORKSPACE, 'kpp'), branch: 'master', label: 'kipphi-player' },
    grain: { dir: join(WORKSPACE, 'grain'), branch: 'master', label: 'grain' },
    kpa: { dir: ROOT, branch: 'master', label: 'kipphi-apparatus' }
};

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function parseArgs(argv) {
    const args = { version: '', all: false, yes: false, noPush: false, grain: '', kipphi: '', player: '' };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--all') args.all = true;
        else if (arg === '--yes' || arg === '-y') args.yes = true;
        else if (arg === '--no-push') args.noPush = true;
        else if (arg === '--grain') args.grain = argv[++i];
        else if (arg === '--kipphi') args.kipphi = argv[++i];
        else if (arg === '--player') args.player = argv[++i];
        else if (arg.startsWith('-')) throw new Error(`未知参数: ${arg}`);
        else if (!args.version) args.version = arg;
        else throw new Error(`多余参数: ${arg}`);
    }

    if (!args.version) {
        throw new Error('缺少版本号。用法: bun scripts/release.mjs <version> [--all]');
    }
    if (!VERSION_RE.test(args.version)) {
        throw new Error(`版本号格式不对: ${args.version}（示例: 3.0.0-beta.1）`);
    }

    return args;
}

function run(cwd, cmd, args, options = {}) {
    return execFileSync(cmd, args, { cwd, stdio: options.capture ? 'pipe' : 'inherit', encoding: 'utf8' });
}

function git(cwd, ...args) {
    return run(cwd, 'git', args, { capture: true }).trim();
}

function readJson(file) {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function assertRepo(repo, { allowDirty = false } = {}) {
    if (!existsSync(repo.dir)) {
        throw new Error(`找不到 ${repo.label} 仓库: ${repo.dir}`);
    }

    if (!allowDirty) {
        const status = git(repo.dir, 'status', '--porcelain', '--untracked-files=no');
        if (status) {
            throw new Error(`${repo.label} 有未提交的改动，先处理干净:\n${status}`);
        }
    }

    const branch = git(repo.dir, 'branch', '--show-current');
    if (branch !== repo.branch) {
        throw new Error(`${repo.label} 当前分支是 ${branch || '(detached)'}，发布需要在 ${repo.branch} 分支`);
    }
}

function assertTagFree(repo, tag) {
    try {
        git(repo.dir, 'rev-parse', '-q', '--verify', `refs/tags/${tag}`);
        throw new Error(`${repo.label} 已经存在 tag ${tag}`);
    } catch (error) {
        if (!String(error.message).includes('已经存在')) return;
        throw error;
    }
}

/** HEAD 上精确指向的 tag（没有则返回空串） */
function headTag(repo) {
    try {
        return git(repo.dir, 'describe', '--tags', '--exact-match', 'HEAD');
    } catch {
        return '';
    }
}

async function confirm(question, yes) {
    if (yes) return;

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question(`${question} (y/N) `)).trim().toLowerCase();
    rl.close();

    if (answer !== 'y' && answer !== 'yes') {
        console.log('已取消');
        process.exit(0);
    }
}

function pushRepo(repo, tag) {
    console.log(`\n[push] ${repo.label}: ${repo.branch} + ${tag}`);
    run(repo.dir, 'git', ['push', 'origin', 'HEAD']);
    run(repo.dir, 'git', ['push', 'origin', `refs/tags/${tag}`]);
}

function bumpPatch(version) {
    const [major, minor, patch] = version.split('-')[0].split('.').map(Number);
    return `${major}.${minor}.${patch + 1}`;
}

function readSiblingVersions() {
    const readVersion = (file) => (existsSync(file) ? readJson(file).version : null);

    return {
        kipphi: readVersion(join(REPOS.kipphi.dir, 'package.json')),
        player: readVersion(join(REPOS.player.dir, 'package.json')),
        grainRuntime: readVersion(join(REPOS.grain.dir, 'packages/runtime/package.json')),
        grainVitePlugin: readVersion(join(REPOS.grain.dir, 'packages/vite-plugin/package.json'))
    };
}

function bumpCargoVersion(file, packageName, version) {
    const raw = readFileSync(file, 'utf8');
    const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(\\[package\\][\\s\\S]*?\\nname = "${escaped}"[\\s\\S]*?\\nversion = ")[^"]+(")`);
    if (!re.test(raw)) throw new Error(`在 ${file} 里找不到 ${packageName} 的 package version`);
    writeFileSync(file, raw.replace(re, `$1${version}$2`));
}

function bumpCargoLock(file, packageName, version) {
    if (!existsSync(file)) return;
    const raw = readFileSync(file, 'utf8');
    const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(\\[\\[package\\]\\]\\r?\\nname = "${escaped}"\\r?\\nversion = ")[^"]+(")`);
    if (!re.test(raw)) return;
    writeFileSync(file, raw.replace(re, `$1${version}$2`));
}

function bumpKpa(version, releaseDeps, options) {
    const repo = REPOS.kpa;
    assertRepo(repo);
    assertTagFree(repo, `app-v${version}`);

    const rootPkg = readJson(join(ROOT, 'package.json'));
    if (rootPkg.version === version) {
        throw new Error(`kipphi-apparatus 版本号已经是 ${version}`);
    }

    const jsonFiles = [
        'package.json',
        'apps/desktop/package.json',
        'apps/mobile/package.json',
        'packages/canvas/package.json',
        'packages/shared/package.json',
        'packages/ui/package.json',
        'apps/desktop/src-tauri/tauri.conf.json',
        'apps/mobile/src-tauri/tauri.conf.json'
    ];

    for (const rel of jsonFiles) {
        const file = join(ROOT, rel);
        if (!existsSync(file)) continue;

        // 只替换 version 字段所在行，保持文件原有格式和换行
        const raw = readFileSync(file, 'utf8');
        const updated = raw.replace(/^([ \t]*"version"[ \t]*:[ \t]*")[^"]+(")/m, `$1${version}$2`);
        if (updated === raw) throw new Error(`${rel} 里找不到 version 字段`);
        writeFileSync(file, updated);
    }

    bumpCargoVersion(join(ROOT, 'apps/desktop/src-tauri/Cargo.toml'), 'kipphi-apparatus', version);
    bumpCargoVersion(join(ROOT, 'apps/mobile/src-tauri/Cargo.toml'), 'kipphi-mobile', version);
    bumpCargoLock(join(ROOT, 'apps/desktop/src-tauri/Cargo.lock'), 'kipphi-apparatus', version);
    bumpCargoLock(join(ROOT, 'apps/mobile/src-tauri/Cargo.lock'), 'kipphi-mobile', version);

    const depsFile = join(ROOT, '.github/release-deps.json');
    writeFileSync(depsFile, JSON.stringify(releaseDeps, null, 4) + '\n');

    const filesToAdd = [
        ...jsonFiles,
        'apps/desktop/src-tauri/Cargo.toml',
        'apps/mobile/src-tauri/Cargo.toml',
        'apps/desktop/src-tauri/Cargo.lock',
        'apps/mobile/src-tauri/Cargo.lock',
        '.github/release-deps.json'
    ].filter((rel) => existsSync(join(ROOT, rel)));

    run(ROOT, 'git', ['add', ...filesToAdd]);
    run(ROOT, 'git', ['commit', '-m', `chore: bump to ${version}`]);
    run(ROOT, 'git', ['tag', `app-v${version}`]);

    console.log(`\n[kipphi-apparatus] 已提交并打 tag app-v${version}`);
    console.log('依赖版本:', releaseDeps);

    return { repo, tag: `app-v${version}` };
}

function rollback(entries) {
    console.log('\n[rollback] 回滚本次已创建的提交和 tag ...');

    for (const { repo, head, tag } of entries.reverse()) {
        try {
            const current = git(repo.dir, 'rev-parse', 'HEAD');
            if (current !== head) {
                git(repo.dir, 'reset', '--hard', head);
                console.log(`  - ${repo.label}: 已恢复到 ${head.slice(0, 7)}`);
            }
        } catch (error) {
            console.error(`  - ${repo.label} 恢复提交失败: ${error.message}`);
        }

        try {
            git(repo.dir, 'tag', '-d', tag);
        } catch {
            // tag 还没创建或已被删除，忽略
        }
    }
}

async function releaseAll(args) {
    const { version } = args;
    const kipphiVersion = args.kipphi || version;
    const playerVersion = args.player || version;

    for (const key of ['kipphi', 'player', 'grain', 'kpa']) {
        assertRepo(REPOS[key]);
    }

    let grainVersion = args.grain;
    let releaseGrain = true;
    let grainSkipReason = '';

    const grainHeadTag = headTag(REPOS.grain);

    if (!grainVersion) {
        const current = readJson(join(REPOS.grain.dir, 'packages/runtime/package.json')).version;
        if (grainHeadTag) {
            // HEAD 已经有 tag，说明这个提交已经发过，别再 bump 出一个空版本
            grainVersion = current;
            releaseGrain = false;
            grainSkipReason = `HEAD 已有 tag ${grainHeadTag}`;
        } else {
            let changed = true;
            try {
                changed = Number(git(REPOS.grain.dir, 'rev-list', '--count', `v${current}..HEAD`)) > 0;
            } catch {
                changed = true;
            }

            if (changed) {
                grainVersion = bumpPatch(current);
            } else {
                grainVersion = current;
                releaseGrain = false;
                grainSkipReason = `自上次 tag 后没有改动`;
            }
        }
    } else if (grainHeadTag) {
        throw new Error(`grain HEAD 已经有 tag ${grainHeadTag}，不要再发布同一个提交`);
    }

    assertTagFree(REPOS.kipphi, `v${kipphiVersion}`);
    assertTagFree(REPOS.player, `v${playerVersion}`);
    if (releaseGrain) assertTagFree(REPOS.grain, `v${grainVersion}`);
    assertTagFree(REPOS.kpa, `app-v${version}`);

    const releaseDeps = {
        kipphi: kipphiVersion,
        'kipphi-player': playerVersion,
        '@graints/runtime': grainVersion,
        '@graints/vite-plugin': grainVersion
    };

    console.log('即将发布:');
    console.log(`  - kipphi:           v${kipphiVersion}`);
    console.log(`  - kipphi-player:    v${playerVersion}（依赖 kipphi ${kipphiVersion}）`);
    console.log(
        releaseGrain
            ? `  - grain:            v${grainVersion}`
            : `  - grain:            不发布（沿用 ${grainVersion}，${grainSkipReason}）`
    );
    console.log(`  - kipphi-apparatus: app-v${version}`);
    console.log('  依赖版本清单:', releaseDeps);

    await confirm(
        `确认修改版本号、提交并打 tag${args.noPush ? '' : '，然后推送到四个仓库'}？`,
        args.yes
    );

    const entries = [];
    const record = (repo, tag) => {
        entries.push({ repo, tag, head: git(repo.dir, 'rev-parse', 'HEAD') });
    };

    try {
        record(REPOS.kipphi, `v${kipphiVersion}`);
        run(REPOS.kipphi.dir, 'bun', ['scripts/release.mjs', kipphiVersion, '--no-push']);

        record(REPOS.player, `v${playerVersion}`);
        run(REPOS.player.dir, 'bun', [
            'scripts/release.mjs',
            playerVersion,
            '--kipphi',
            kipphiVersion,
            '--no-push'
        ]);

        if (releaseGrain) {
            record(REPOS.grain, `v${grainVersion}`);
            run(REPOS.grain.dir, 'bun', ['scripts/release.mjs', grainVersion, '--no-push']);
        }

        record(REPOS.kpa, `app-v${version}`);
        bumpKpa(version, releaseDeps, args);
    } catch (error) {
        console.error(`\n发布准备失败: ${error.message}`);
        rollback(entries);
        process.exit(1);
    }

    if (args.noPush) {
        console.log('\n已跳过推送（--no-push）');
        return;
    }

    for (const { repo, tag } of entries) {
        pushRepo(repo, tag);
    }

    console.log('\n四个仓库已推送，CI 将依次发布并构建 KPA release。');
}

async function releaseKpaOnly(args) {
    const siblings = readSiblingVersions();
    const depsFile = join(ROOT, '.github/release-deps.json');
    const currentDeps = existsSync(depsFile)
        ? readJson(depsFile)
        : { kipphi: '', 'kipphi-player': '', '@graints/runtime': '', '@graints/vite-plugin': '' };

    const releaseDeps = {
        kipphi: siblings.kipphi || currentDeps.kipphi,
        'kipphi-player': siblings.player || currentDeps['kipphi-player'],
        '@graints/runtime': siblings.grainRuntime || currentDeps['@graints/runtime'],
        '@graints/vite-plugin': siblings.grainVitePlugin || currentDeps['@graints/vite-plugin']
    };

    if (Object.values(releaseDeps).some((v) => !v)) {
        throw new Error('无法确定依赖版本，请先发布上游仓库或手动填写 .github/release-deps.json');
    }

    assertRepo(REPOS.kpa);
    assertTagFree(REPOS.kpa, `app-v${args.version}`);

    console.log('即将发布 kipphi-apparatus:');
    console.log(`  - 版本: app-v${args.version}`);
    console.log('  - 依赖版本清单:', releaseDeps);

    await confirm(`确认修改版本号、提交并打 tag${args.noPush ? '' : '并推送'}？`, args.yes);

    const head = git(ROOT, 'rev-parse', 'HEAD');
    const entry = { repo: REPOS.kpa, tag: `app-v${args.version}`, head };

    try {
        bumpKpa(args.version, releaseDeps, args);
    } catch (error) {
        console.error(`\n发布准备失败: ${error.message}`);
        rollback([entry]);
        process.exit(1);
    }

    if (args.noPush) {
        console.log('\n已跳过推送（--no-push）');
        return;
    }

    pushRepo(REPOS.kpa, `app-v${args.version}`);
}

const args = parseArgs(process.argv.slice(2));

if (args.all) {
    await releaseAll(args);
} else {
    await releaseKpaOnly(args);
}
