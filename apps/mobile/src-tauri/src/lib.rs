use std::path::PathBuf;

use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

fn default_chart_root(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("charts"))
        .unwrap_or_else(|_| PathBuf::from("charts"))
}

/// 移动端固定使用应用私有目录，不提供自定义谱面保存路径。
#[tauri::command]
fn chart_root_get(app: tauri::AppHandle) -> String {
    default_chart_root(&app).to_string_lossy().to_string()
}

#[tauri::command]
fn chart_root_reset(app: tauri::AppHandle) -> Result<String, String> {
    let default_root = default_chart_root(&app);
    std::fs::create_dir_all(&default_root).map_err(|e| format!("无法创建目录: {e}"))?;
    Ok(default_root.to_string_lossy().to_string())
}

/// 只允许打开应用管理的目录。
#[tauri::command]
fn open_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let canonical = std::fs::canonicalize(&path).map_err(|e| format!("路径不存在: {e}"))?;
    let allowed = app
        .path()
        .app_data_dir()
        .ok()
        .map(|data_dir| {
            ["charts", "trash", "respack", "downloads"]
                .iter()
                .filter_map(|sub| std::fs::canonicalize(data_dir.join(sub)).ok())
                .any(|root| canonical.starts_with(root))
        })
        .unwrap_or(false);

    if !allowed {
        return Err("路径不在允许打开的目录范围内".to_string());
    }

    app.opener()
        .open_path(canonical.to_string_lossy().to_string(), None::<String>)
        .map_err(|e| e.to_string())
}

// 移动端入口。
//
// MCP bridge 和桌面端一样只在 debug 构建里装，方便 AI 直接读 DOM / 执行 JS。
// 注意 Android / iOS 上它监听的是**设备自己的** 127.0.0.1:9223，
// 从电脑连之前要先转发：
//     adb forward tcp:9223 tcp:9223        # Android
//     （iOS 模拟器直接用 localhost）
// 然后 MCP 侧 `driver_session` 连 localhost:9223 即可。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();

    #[cfg(debug_assertions)]
    {
        use tauri_plugin_mcp_bridge::Config;

        builder = builder.plugin(tauri_plugin_mcp_bridge::init_with_config(Config::localhost_only()));
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            let handle = app.handle();

            if let Ok(data_dir) = handle.path().app_data_dir() {
                let _ = std::fs::create_dir_all(data_dir.join("charts"));
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            chart_root_get,
            chart_root_reset,
            open_path
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
