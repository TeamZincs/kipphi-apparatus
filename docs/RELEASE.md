# 发布 SOP

本文件是 KPA 及上游三个仓库（`kipphi`、`kipphi-player`、`grain`）的标准发布流程。  
发布统一走「本地改版本号 + 打 tag 推送，GitHub Actions 构建/发布 npm 和安装包」，**不再在本地直接 `npm publish` 或打安装包**。

## 1. 仓库与发布链

```text
grain          ──▶ @graints/runtime / @graints/vite-plugin / @graints/create-grain
kipphi         ──▶ kipphi
kipphi-player  ──▶ kipphi-player（依赖 kipphi）
kipphi-apparatus ──▶ GitHub Release（依赖 kipphi / kipphi-player / @graints/*）
```

| 仓库 | 发布物 | tag | 触发 workflow | 等待上游 |
| --- | --- | --- | --- | --- |
| `kipphi` | npm `kipphi` | `v<version>` | `.github/workflows/publish.yml` | 无 |
| `kipphi-player` | npm `kipphi-player` | `v<version>` | `.github/workflows/publish.yml` | `kipphi@dependencies.kipphi` |
| `grain` | npm `@graints/runtime`、`@graints/vite-plugin`、`@graints/create-grain` | `v<version>` | `.github/workflows/publish.yml` | 无 |
| `kipphi-apparatus` | GitHub Release（Tauri + Electron 桌面安装包、Android APK） | `app-v<version>` | `.github/workflows/release.yml` | `.github/release-deps.json` 中的全部版本 |

四个仓库的本地入口都是 `bun scripts/release.mjs`。

### 版本号规则

- `kipphi`、`kipphi-player`、`kipphi-apparatus` 用同一套 semver 版本号；预发布用 `-alpha.N` / `-beta.N` / `-rc.N`。
- `grain` 独立版本号，三个 npm 包保持同版本；有改动时升 patch（例如 `0.5.0` → `0.5.1`）。
- `kipphi-apparatus/.github/release-deps.json` 固定记录本次构建使用的四个 npm 包版本，由发布脚本自动写入：
  ```json
  {
      "kipphi": "3.0.0-beta.1",
      "kipphi-player": "3.0.0-beta.1",
      "@graints/runtime": "0.5.1",
      "@graints/vite-plugin": "0.5.1"
  }
  ```
- `kipphi/src/version.ts` 的 `VERSION` 是 KPAJSON 谱面格式版本号（KPA3 为 `300000`），**不是包版本号**，不随每次发版变化。
- npm 预发布版本会自动打 `alpha` / `beta` / `rc` dist-tag，不会覆盖 `latest`。

## 2. 发布前检查清单

### 2.1 仓库状态

四个仓库都要在对应分支且没有未提交的改动：

- `kipphi`：`main`
- `kipphi-player`（本地目录 `kpp`）：`master`
- `grain`：`master`
- `kipphi-apparatus`：`master`

### 2.2 本地验证

在各自仓库安装依赖并确认通过（按改动范围至少跑相关项）：

```sh
# kipphi
bun install
bun run types
bun test

# kipphi-player
bun install
bun test
# 改了 player.ts 等源码时，确保 render/ 产物同步（发布脚本也会自动重跑）
bun run build/build.ts

# grain
bun install
bun test
pnpm packages:build

# kipphi-apparatus
bun install
bun test
bun run build
cd apps/mobile && bun run build && bun run typecheck
cd apps/desktop && bun run build:electron

# 需要验证 Android 构建时（debug 包）
cd apps/mobile && bun x tauri android init && bun x tauri android build --apk --ci --debug
```

### 2.3 CI 密钥与权限

npm 发布统一使用 **Trusted Publishing（GitHub OIDC）**，不再需要 `NPM_TOKEN` secret：

- 三个发布仓库（`kipphi`、`kipphi-player`、`grain`）的 publish workflow 已声明 `permissions: id-token: write`，发布前会把 npm 升级到 `>= 11.5.1`；
- 发布步骤不配置 `NODE_AUTH_TOKEN`，npm 会自动通过 OIDC 鉴权，公开仓库 + 公开包会自动附带 provenance，不需要 `--provenance`。

首次发布前，需要在 npmjs.com 给每个包配置 Trusted Publisher（包页面 → Settings → Trusted publishing → GitHub Actions）：

| npm 包 | Organization / User | Repository | Workflow filename | Allowed actions |
| --- | --- | --- | --- | --- |
| `kipphi` | `TeamZincs` | `Kipphi` | `publish.yml` | `npm publish` |
| `kipphi-player` | `TeamZincs` | `kipphi-player` | `publish.yml` | `npm publish` |
| `@graints/runtime` | `Zes-MinKey-Young` | `grain` | `publish.yml` | `npm publish` |
| `@graints/vite-plugin` | `Zes-MinKey-Young` | `grain` | `publish.yml` | `npm publish` |
| `@graints/create-grain` | `Zes-MinKey-Young` | `grain` | `publish.yml` | `npm publish` |

注意事项：

- Workflow filename 只填文件名（`publish.yml`），必须与 `.github/workflows/` 下的文件名完全一致，区分大小写；
- Allowed actions 里要勾选允许 `npm publish`（默认只允许 `npm stage publish`）；
- 新建的 Trusted Publisher 配置必须在 **2 天内完成首次发布**，否则会过期，需要删除后重新创建；
- 包 `package.json` 的 `repository.url` 必须与 GitHub 仓库一致（`grain` 三个包已补齐）；
- 配置完成并验证发布成功后，可在 npm 包设置里关闭 token 发布权限并吊销旧的 `NPM_TOKEN`，trusted publishing 不受影响；
- 如果日志里出现 `OIDC token exchange error - package not found`，随后 `PUT` 报 404：这不是包不存在，而是 registry 没找到与该次 OIDC 身份匹配的 Trusted Publisher 配置。npm 会退回 setup-node 的占位 token 继续请求，于是表现为 404。请核对对应包的 Organization/User、Repository、Workflow filename，并确认勾选了 `npm publish`（新配置默认只允许 `npm stage publish`）。

`kipphi-apparatus` 的 release workflow 默认只使用自带的 `GITHUB_TOKEN`（workflow 已声明 `permissions: contents: write`）。

如需发布**正式签名**的 Android APK，在 `kipphi-apparatus` 仓库额外配置以下 secrets（缺省时会退回构建 debug 签名 APK）：

- `ANDROID_KEY_BASE64`：keystore 文件的 base64 编码
- `ANDROID_KEY_ALIAS`：key alias
- `ANDROID_KEY_PASSWORD`：keystore / key 密码

CI 会在 `tauri android init` 之后用 `scripts/android-signing.mjs` 把签名配置注入生成的 `app/build.gradle.kts`，`gen/` 目录本身仍保持被忽略。

## 3. 发布操作

### 3.1 一键发布四个仓库（推荐）

在 `kipphi-apparatus` 仓库执行：

```sh
bun scripts/release.mjs 3.0.0-beta.1 --all
```

脚本会：

1. 检查四个仓库工作树干净、分支正确；
2. 计算 `grain` 版本：如果自上次 `v<current>` tag 后有提交则自动升 patch，否则沿用当前版本不发布（可用 `--grain <version>` 指定）；
3. 列出发布计划，确认一次；
4. 依次在各仓库修改版本号、提交并打 tag：
   - `kipphi` → `v3.0.0-beta.1`
   - `kipphi-player` → `v3.0.0-beta.1`，并把 `dependencies.kipphi` 改成新版本
   - `grain` → 例如 `v0.5.1`
   - `kipphi-apparatus` → `app-v3.0.0-beta.1`，并更新 `.github/release-deps.json`、各 workspace 包版本、两端 `tauri.conf.json`、`Cargo.toml` / `Cargo.lock`
5. 全部准备成功后，一次性推送四个仓库的分支和 tag。

可选参数：

```sh
bun scripts/release.mjs 3.0.0-beta.1 --all --yes              # 跳过确认
bun scripts/release.mjs 3.0.0-beta.1 --all --no-push          # 只本地提交打 tag，不推送
bun scripts/release.mjs 3.0.0-beta.1 --all --grain 0.5.1      # 指定 grain 版本
```

准备阶段任何一步失败会自动回滚本次创建的提交和 tag；推送阶段若网络失败，本地提交和 tag 会保留，重新推送即可。

### 3.2 单独发布某个仓库

```sh
# grain（只改了 grain 时）
cd grain
bun scripts/release.mjs 0.5.1

# kipphi
cd kipphi
bun scripts/release.mjs 3.0.0-beta.1

# kipphi-player（--kipphi 不传时读取同级 ../kipphi/package.json 的版本）
cd kpp
bun scripts/release.mjs 3.0.0-beta.1 --kipphi 3.0.0-beta.1

# kipphi-apparatus（依赖版本从同级仓库的 package.json 读取，写入 release-deps.json）
cd kipphi-apparatus
bun scripts/release.mjs 3.0.0-beta.1
```

> 每个脚本都支持 `--yes` 跳过确认、`--no-push` 只提交打 tag。

## 4. CI 行为说明

### 4.1 等待链

本地一次性推完所有 tag 后，各仓库 workflow 并行启动，依赖关系由 workflow 内等待步骤保证：

1. `kipphi` publish：校验 tag 与 `package.json` 版本一致 → `bun install` → `bun run types` 并检查 `index.d.ts` 已同步 → `bun test` → 通过 Trusted Publishing（OIDC）发布 `kipphi`。
2. `kipphi-player` publish：等待 `kipphi@<dependencies.kipphi>` 在 npm registry 可查 → 通过 Trusted Publishing 发布 `kipphi-player`。
3. `grain` publish：校验三个包版本一致且与 tag 匹配 → `pnpm packages:build` → 通过 Trusted Publishing 依次发布 `@graints/runtime`、`@graints/vite-plugin`、`@graints/create-grain`。
4. `kipphi-apparatus` release：
   - `prepare`：校验 tag 与版本一致，运行 `scripts/wait-npm.mjs` 挂起等待 `.github/release-deps.json` 里的四个包全部可查；
   - `build-tauri`：5 个平台矩阵构建 Tauri 桌面端（预发布版本在 Linux 上跳过 rpm，因为 RPM 版本号不允许 `-`，只产 deb / AppImage）；产物统一重命名为 `kipphi-apparatus-desktop-tauri-{version}-{x86_64|aarch64}-{windows|linux|macos}.{ext}`；
   - `build-electron`：5 个平台矩阵构建 Electron 备份版本；安装包统一重命名为 `kipphi-apparatus-desktop-electron-{version}-{x86_64|aarch64}-{windows|linux|macos}.{ext}`，`app.asar` 命名为 `kipphi-apparatus-desktop-electron-{version}-app.asar`；不发布 `*.blockmap` 与 `latest*.yml`；
   - `build-android`：安装 Android SDK 37 / NDK 26.3 / JDK 21，`tauri android init` 后构建 APK（有签名 secrets 时构建 release 签名 APK，否则构建 debug 签名 APK），产物统一命名为 `kipphi-apparatus-mobile-tauri-{version}-aarch64-android.apk`；
   - `create-release`：只收集 `kipphi-apparatus-*` 统一命名的产物创建 GitHub Release，`app-v<version>`；版本号带 `-` 时自动标记为 prerelease。预发布版本即使 macOS Runner 分配不到导致部分构建被取消，只要还有构建任务成功产出产物，仍会创建 Release。

CI 上的 `bun install` 前会运行 `scripts/prepare-ci-deps.mjs`，把工作区里本地开发用的 `link:` 依赖按 `release-deps.json` 改写成 npm 版本（只改 runner 上的文件，不提交；`@graints/compiler` 仅测试使用，CI 构建时移除）。本地开发继续保留 `link:`，不要手动把 `link:` 改成版本号提交。

### 4.2 失败重跑

- 所有 publish workflow 都是幂等的：如果某个包版本已经发布成功，重跑时会跳过，不会卡住后续包。
- 等待 npm 默认超时 30 分钟（`WAIT_NPM_TIMEOUT_MS` 可调），超时说明上游发布失败；先看上游仓库 workflow 日志并重跑上游。
- 如果 `kipphi-apparatus` 的 tag workflow 失败：在 GitHub Actions 里对该次 tag 运行点 **Re-run jobs**（不要用 `workflow_dispatch` 发正式版，手动触发会按开发构建处理，生成 draft release）。
- 如果只是 `electron` 分支的开发构建，直接推 `electron` 分支或手动触发 `release` workflow 即可，会生成带时间戳的 draft release。

## 5. 发布后验证

```sh
npm view kipphi@<version> version
npm view kipphi-player@<version> version
npm view @graints/runtime@<version> version
npm view @graints/vite-plugin@<version> version
npm view @graints/create-grain@<version> version

# 确认 dist-tag 没被预发布顶掉
npm view kipphi dist-tags
npm view kipphi-player dist-tags
```

- 确认四个仓库的 Actions 全部成功。
- 打开 GitHub Releases 确认 `app-v<version>` 下同时有 Tauri 和 Electron 的 Windows / macOS / Linux 产物、`kipphi-apparatus-desktop-electron-<version>-app.asar`，以及 `kipphi-apparatus-mobile-tauri-<version>-aarch64-android.apk`；所有安装包都应符合 `kipphi-apparatus-{desktop|mobile}-{tauri|electron}-{version}-{x86_64|aarch64}-{windows|linux|macos}.{ext}`（移动端平台段为 `android`），不应出现 `*.blockmap` 或 `latest*.yml`；预发布版本应勾选 prerelease。
- 抽查安装包能启动、能打开谱面；需要时用新版本在干净目录跑一次 `bun add` 验证 npm 包可安装。

## 6. 回滚与注意事项

- npm 已发布的版本不能覆盖或删除，只能 `npm deprecate` 或发下一个版本；推送 tag 前务必确认版本号。
- 已推送的 tag 不要强推重写；需要重发时升版本号。
- 本次发布链**不包含**：
  - `kpp-render`（`kipphi-player/render` 的 `package.json` 会随版本更新，但 publish workflow 不自动发布它）；
  - `grain-vscode` 扩展（单独走 VS Code Marketplace 发布）。
