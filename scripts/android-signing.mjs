#!/usr/bin/env node
/**
 * 给 `tauri android init` 生成的 `app/build.gradle.kts` 注入 release 签名配置。
 *
 * `apps/mobile/src-tauri/gen/` 是生成目录且被 git 忽略，CI 每次都要重新 init，
 * 不能手动改生成文件提交；因此签名配置在 CI 里用本脚本临时注入。
 *
 * 用法：node scripts/android-signing.mjs <app/build.gradle.kts>
 */
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.argv[2];

if (!file) {
    console.error('用法: node scripts/android-signing.mjs <app/build.gradle.kts>');
    process.exit(1);
}

let text = readFileSync(file, 'utf8');

if (text.includes('signingConfigs')) {
    console.log('[android-signing] 已有签名配置，跳过');
    process.exit(0);
}

if (!text.includes('import java.io.FileInputStream')) {
    const importRe = /^(import .*\r?\n)/m;
    if (!importRe.test(text)) throw new Error('找不到 import 行');
    text = text.replace(importRe, '$1import java.io.FileInputStream\n');
}

const signingBlock = `    signingConfigs {
        create("release") {
            val keystorePropertiesFile = rootProject.file("keystore.properties")
            val keystoreProperties = Properties()
            if (keystorePropertiesFile.exists()) {
                keystoreProperties.load(FileInputStream(keystorePropertiesFile))
            }
            keyAlias = keystoreProperties["keyAlias"] as String
            keyPassword = keystoreProperties["password"] as String
            storeFile = file(keystoreProperties["storeFile"] as String)
            storePassword = keystoreProperties["password"] as String
        }
    }
`;

const buildTypesRe = /(^    buildTypes \{\r?\n)/m;
if (!buildTypesRe.test(text)) throw new Error('找不到 buildTypes 块');
text = text.replace(buildTypesRe, `${signingBlock}$1`);

const releaseRe = /(^        getByName\("release"\) \{\r?\n)/m;
if (!releaseRe.test(text)) throw new Error('找不到 release buildType');
text = text.replace(releaseRe, '$1            signingConfig = signingConfigs.getByName("release")\n');

writeFileSync(file, text);
console.log('[android-signing] 已注入 release 签名配置');
