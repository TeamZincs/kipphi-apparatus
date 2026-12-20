# AGENTS.md

本文件是给在本仓库工作的 AI Agent / 贡献者的**当前有效约定**。
`README.md`、`contributing.md`、`TODO` 是背景资料；若它们和本文件冲突，以本文件和当前代码为准。

## 1. 项目定位

奇谱发生器（Kipphi Apparatus / KPA）是基于 **Grain + Tauri** 的 Phigros 制谱器，另有 Electron 构建作为后备。

技术栈不是 Svelte/React：页面是 `.grain` 文件，由 Grain 编译器生成；画布编辑器、谱面内核、播放器分别在独立包里。

## 2. 仓库结构

```text
apps/desktop   桌面端（Tauri + Electron 构建）
apps/mobile    移动端（Tauri Android，竖屏）
packages/canvas  @kpa/canvas   音符 / 事件曲线 / 缓动画布编辑器内核
packages/shared  @kpa/shared   文件、压缩、导出转换、Tauri 后台命令封装
packages/ui      @kpa/ui       少量跨端 UI 组件
static/          两端共享字体、音效、纹理、web-demuxer.wasm
scripts/         仓库级脚本
```

依赖方向是单向的：

```text
apps/*  ->  packages/*
packages/* 不可反向依赖 apps/*
```

具体约定：

- 桌面端页面不要直接 `import "@tauri-apps/plugin-fs"`，统一走 `@kpa/shared`。
- 移动端有自己的薄封装 `apps/mobile/src/tauri.ts` 和 `apps/mobile/src/share.ts`。
- 只在一个页面使用的组件放在该路由旁边，不要为了“拆得细”塞进 `packages/`。
- 移动端原生代码放在 `apps/mobile/src-tauri/plugins/*` 本地插件；**不要改生成目录**。

## 3. 环境与构建

### 基本命令

```powershell
bun install
bun test                       # 全仓库测试

bun run dev                    # 桌面 Vite dev
bun run dev:electron           # Electron 模式
bun run build                  # 桌面 Vite build
bun run build:electron         # Electron build

cd apps/mobile
bun run dev                    # 移动端 Vite dev
bun run build                  # 移动端 Vite build
bun run typecheck

cd apps/mobile/src-tauri
cargo check                    # 移动端 Rust / 本地插件检查
```

### 外部 link 依赖

`kipphi`、`kipphi-player`、`@graints/*` 可能是 `link:` 依赖，需要同级目录存在对应仓库。
只改 KPA 时，可把 `link:` 临时换成 npm 发布版后 `bun install`；不要为此改动业务代码。
发布流程见 `docs/RELEASE.md`（CI 构建时会自动把 `link:` 改写为 `.github/release-deps.json` 里的发布版本）。

### Grain 编译器

只改 `.grain` 文件，dev server 的 HMR 会处理。
若改了 Grain 编译器本体，需要在 `grain` 仓库重新打包 `@graints/vite-plugin` 并重启本仓库 dev server。

### Android 开发

环境需要 Android SDK / NDK / JDK 21，`ANDROID_HOME`、`NDK_HOME` 已在本机配置。

```powershell
cd apps/mobile
bun x tauri android init       # 生成/刷新被忽略的 gen/android
bun x tauri android dev        # 构建并安装到已连接的设备
```

若局域网无法从手机访问 PC 的 Vite server，可用 USB 反向转发：

```powershell
adb reverse tcp:1422 tcp:1422
bun x tauri android dev --host localhost
```

若 Gradle 因 HTTPS 拦截代理报 `PKIX path building failed`，不要关闭代理；让 Java 使用 Windows 根证书库：

```powershell
$env:JAVA_TOOL_OPTIONS='-Djavax.net.ssl.trustStoreType=WINDOWS-ROOT -Djavax.net.ssl.trustStore=NONE'
```

### 真机 WebView 调试

```powershell
adb shell cat /proc/net/unix | Select-String webview_devtools_remote
adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>
# 浏览器打开 http://127.0.0.1:9222/json
```

确认前端是否真的到达手机时，看页面脚本来源、`performance.getEntriesByType("resource")` 和 canvas 的 `width/height`，不要只看页面内容。

## 4. 不该提交的文件

以下目录/文件是生成物，保持忽略：

```text
apps/mobile/src-tauri/gen/
apps/mobile/build/
apps/desktop/build*/
target/
.grain-shadow/
.tmp/
```

本地插件中的以下内容也是生成物，已由 `plugins/immersive/android/.gitignore` 忽略：

```text
plugins/*/android/.tauri/
plugins/*/android/build/
```

需要新增移动端原生能力时，创建或修改 `apps/mobile/src-tauri/plugins/<name>/` 下的 Rust/Kotlin 源码，并在 `Cargo.toml` 和 `src/lib.rs` 中注册插件；不要修改 `gen/android` 里的文件。

## 5. Grain 约定

这些坑通常不报错，只是行为不对：

- `$node({ get, listen })` 的 `listen` 必须是**内联箭头函数**；抽成常量会被静默丢掉。
- 不要在组件顶层声明 `children` / `props`。
- `{#if}` 会销毁旧分支；需要保留状态的直接子节点加 `grain:keepalive`。
- 结构变化（增删判定线）走 `needsreflow -> reflowAll`；仅数值变化走 `refreshAll`。
- 子类重声明无初始化器的基类字段要用 `declare`。
- `.grain` 文件不要带 BOM；改完可跑 `bun run fix:bom`。
- 画布编辑器只在播放器 `drawn` 回调里绘制，不自己开 `requestAnimationFrame` 追帧。
- 进度条 / 时间文字直接写 DOM，不要每帧 `store.set()` 触发整块模板重算。

移动端三个标签页用 `visibility` 常驻，不要 `{#if}` 切换画布；画布实例不能反复销毁重建。

## 6. 画布编辑器约定（`packages/canvas`）

- 输入统一为 **PointerEvent**，不要再引入 `mousedown/touchstart` 等双监听。
- 每个编辑器记录 `activePointerId`，多指只处理第一根按下的指针；`pointerdown` 时 `setPointerCapture()`。
- `pointercancel` 要清理拖动/预览/平移状态。
- 画布使用逻辑坐标 + 像素比：
  - `clippingRect` 和按钮布局是逻辑尺寸；
  - `pixelRatio = canvas.width / logicalWidth`；
  - context 绘制前先 `setTransform(ratio, 0, 0, ratio, 0, 0)`；
  - `pointerInBitmap` 和 `getOffsetCoordFromEvent` 统一用 CSS/client 坐标换算。
- 改变 `state` / `selection` 后要 `draw()`，否则暂停状态下画面会停留在旧帧。
- `Set.prototype.union/difference` 等 ES2025 方法依赖 `polyfillSet.ts`，入口和编辑器已引入；不要删掉。
- 按钮命中、框选、水印、字号都按逻辑尺寸计算；改 DPR 逻辑时必须同时检查命中坐标。
- 测试文件放在源码旁（`*.test.ts`），用 `bun test`；canvas 测试常用 happy-dom + Proxy context。

## 7. 数据与存储

### 桌面端

- 自定义的是**数据根目录**，布局固定为：
  ```text
  <dataRoot>/charts
  <dataRoot>/trash
  <dataRoot>/respack
  <dataRoot>/downloads
  ```
- 配置在 `app_config_dir()/chart-root.json`，字段为 `dataRoot`；旧 `chartRoot` 仍需兼容。
- 目录只能由 Rust 侧原生选择器选择；前端不能传任意路径，也不能触发任意 `allow_directory`。
- `open_path` 只允许应用管理的目录。
- Windows 上 `canonicalize()` 会产生 `\\?\` 前缀，Rust 侧统一用 `simplify_path()` 后再展示/持久化。
- 切换目录会迁移四类目录，同盘 `rename`，跨盘复制后删除；同名项跳过，不覆盖。
- Electron 的 IPC 层要保持同一套数据根目录语义。

### 移动端

- 固定使用应用私有 data 目录，不提供自定义路径入口。
- 导出走系统分享面板：`@kpa/shared/export-chart` 生成文件，`share_export_file` 校验文件必须位于缓存 `exports/` 后调用 sharekit。
- 状态栏隐藏由本地插件 `tauri-plugin-immersive` 实现；Tauri 的 `set_fullscreen` 在 Android 上无效。

## 8. 移动端 UI

- 播放器是唯一时间源，编辑器跟随 `drawn`。
- 布局：播放器在上、tabs 居中、内容在下，整页不滚动；和桌面端行为对齐、布局按屏幕适配。
- 触摸手势只由 PointerEvent 处理；不要依赖浏览器补发的鼠标事件。
- 底部面板约 60vh、模态，顶部凸起可点/拖关闭。
- 全屏锁定、播放速率、撤销/重做只在播放器控制条显现周期出现。
- 移动端已有 i18n；文案改动后需在 `apps/mobile` 下执行 `bun run locales`。

桌面端 i18n 同理，在 `apps/desktop` 下执行 `bun run locales`；改文案后要重新生成类型。

## 9. 提交与代码风格

- 提交信息：`type(scope): 中文摘要`，例如 `fix(canvas): 修复移动端单点放置重复落子`。
- 逻辑改动和格式化/工具生成改动分开提交。
- 不要 `git add -A <目录>`；只 add 明确修改的文件。
- 注释写“为什么这么做”，不要写“把 x 设成 y”。
- 非必要不要新增文档文件；用户明确要求时再创建。
- 编辑前先读文件；大范围替换后跑测试和两端构建。

## 10. 验证清单

涉及画布：

```powershell
bun test
cd apps/mobile && bun run build
cd apps/desktop && bun run build:electron
```

涉及 Rust / 插件：

```powershell
cd apps/mobile/src-tauri && cargo check
cd apps/mobile && bun x tauri android init
cd apps/mobile/src-tauri/gen/android
.\gradlew.bat :app:compileArmDebugKotlin --offline
```

涉及文案：

```powershell
cd apps/desktop && bun run locales
cd apps/mobile && bun run locales
```

涉及桌面存储/权限：同时验证 Tauri 与 Electron 两条路径，尤其路径校验、跨盘迁移、配置兼容。
