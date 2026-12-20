use std::path::PathBuf;

use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_sharekit::{ShareExt, ShareFileOptions};

fn default_data_root(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct StoragePathsDto {
    data_root: String,
    chart_dir: String,
    trash_dir: String,
    respack_dir: String,
    download_dir: String,
}

#[derive(serde::Serialize)]
struct DataRootChangeResult {
    root: String,
    moved: usize,
    skipped: Vec<String>,
    errors: Vec<String>,
}

fn default_storage_paths(app: &tauri::AppHandle) -> StoragePathsDto {
    let base = default_data_root(app);

    StoragePathsDto {
        chart_dir: base.join("charts").to_string_lossy().to_string(),
        trash_dir: base.join("trash").to_string_lossy().to_string(),
        respack_dir: base.join("respack").to_string_lossy().to_string(),
        download_dir: base.join("downloads").to_string_lossy().to_string(),
        data_root: base.to_string_lossy().to_string(),
    }
}

/// 移动端固定使用应用私有目录，不提供自定义数据根目录。
#[tauri::command]
fn storage_paths_get(app: tauri::AppHandle) -> StoragePathsDto {
    default_storage_paths(&app)
}

#[tauri::command]
fn data_root_reset(app: tauri::AppHandle) -> Result<DataRootChangeResult, String> {
    let paths = default_storage_paths(&app);

    for dir in [
        &paths.chart_dir,
        &paths.trash_dir,
        &paths.respack_dir,
        &paths.download_dir,
    ] {
        std::fs::create_dir_all(dir).map_err(|e| format!("无法创建目录: {e}"))?;
    }

    Ok(DataRootChangeResult {
        root: paths.data_root,
        moved: 0,
        skipped: Vec::new(),
        errors: Vec::new(),
    })
}

/// 只允许打开应用管理的目录。
#[tauri::command]
fn open_path(the_app: tauri::AppHandle, path: String) -> Result<(), String> {
    let canonical = std::fs::canonicalize(&path).map_err(|e| format!("路径不存在: {e}"))?;
    let base = default_data_root(&the_app);
    let allowed = ["charts", "trash", "respack", "downloads"]
        .iter()
        .filter_map(|sub| std::fs::canonicalize(base.join(sub)).ok())
        .any(|root| canonical.starts_with(root));

    if !allowed {
        return Err("路径不在允许打开的目录范围内".to_string());
    }

    the_app
        .opener()
        .open_path(canonical.to_string_lossy().to_string(), None::<String>)
        .map_err(|e| e.to_string())
}

/// 只允许分享应用缓存 exports/ 下生成的导出文件，避免前端借分享面板带出任意内部文件。
#[tauri::command]
async fn share_export_file(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    path: String,
    mime_type: String,
    title: String,
) -> Result<(), String> {
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("无法获取缓存目录: {e}"))?;
    let exports_dir = std::fs::canonicalize(cache.join("exports"))
        .map_err(|e| format!("导出目录不存在: {e}"))?;
    let file = std::fs::canonicalize(&path).map_err(|e| format!("导出文件不存在: {e}"))?;

    if !file.starts_with(&exports_dir) {
        return Err("只能分享应用导出的临时文件".to_string());
    }

    let normalized = file.to_string_lossy().replace('\\', "/");
    let url = if normalized.starts_with('/') {
        format!("file://{normalized}")
    } else {
        format!("file:///{normalized}")
    };

    app.share()
        .share_file(
            window,
            url,
            ShareFileOptions {
                mime_type: Some(mime_type),
                title: Some(title),
                position: None,
            },
        )
        .await
        .map_err(|e| e.to_string())
}

/// 全屏时锁横屏 / 退出后恢复系统默认方向。
///
/// Android WebView 不支持 `screen.orientation.lock()`，走本地插件的原生命令。
#[tauri::command]
async fn set_orientation(app: tauri::AppHandle, orientation: String) -> Result<(), String> {
    tauri_plugin_immersive::set_orientation(&app, &orientation).await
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
        .plugin(tauri_plugin_sharekit::init())
        .plugin(tauri_plugin_immersive::init())
        .setup(|app| {
            let handle = app.handle();
            let base = default_data_root(handle);

            for sub in ["charts", "trash", "respack", "downloads"] {
                let _ = std::fs::create_dir_all(base.join(sub));
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            storage_paths_get,
            data_root_reset,
            open_path,
            share_export_file,
            set_orientation
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
