use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

/// 初始化沉浸式状态栏插件。
///
/// 实际的 Android 行为在 `android/src/main/java/.../ImmersivePlugin.kt` 中实现，
/// 这里只需要让 Tauri 加载插件；桌面/iOS 构建不会生效。
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("immersive").build()
}
