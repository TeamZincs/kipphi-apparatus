use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Runtime,
};
#[cfg(target_os = "android")]
use tauri::{plugin::PluginHandle, Manager};

#[cfg(target_os = "android")]
use serde::Serialize;

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.zincs.kpa.immersive";

#[cfg(target_os = "android")]
#[derive(Serialize)]
struct OrientationPayload {
    orientation: String,
}

#[cfg(target_os = "android")]
pub struct Immersive<R: Runtime>(PluginHandle<R>);

/// 初始化沉浸式状态栏 / 屏幕方向插件。
///
/// 实际的 Android 行为在 `android/src/main/java/.../ImmersivePlugin.kt` 中实现，
/// 这里只需要让 Tauri 加载插件；桌面/iOS 构建不会生效。
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("immersive")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin(PLUGIN_IDENTIFIER, "ImmersivePlugin")?;

                _app.manage(Immersive(handle));
            }

            Ok(())
        })
        .build()
}

/// 设置屏幕方向：`landscape` / `portrait` / `unspecified`（恢复系统默认）。
///
/// Android WebView 不支持 `screen.orientation.lock()`，只能从原生侧调
/// `Activity.setRequestedOrientation`；其他平台空操作。
#[cfg(target_os = "android")]
pub async fn set_orientation<R: Runtime>(
    app: &AppHandle<R>,
    orientation: &str,
) -> Result<(), String> {
    app.state::<Immersive<R>>()
        .0
        .run_mobile_plugin_async::<()>(
            "setOrientation",
            OrientationPayload {
                orientation: orientation.to_string(),
            },
        )
        .await
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
pub async fn set_orientation<R: Runtime>(
    _app: &AppHandle<R>,
    _orientation: &str,
) -> Result<(), String> {
    Ok(())
}
