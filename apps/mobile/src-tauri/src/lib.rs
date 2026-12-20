use std::path::{Path, PathBuf};

use tauri::Manager;
use tauri_plugin_fs::FsExt;
use tauri_plugin_opener::OpenerExt;

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct ChartRootConfig {
    #[serde(rename = "chartRoot")]
    chart_root: Option<String>,
}

fn default_chart_root(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("charts"))
        .unwrap_or_else(|_| PathBuf::from("charts"))
}

fn chart_root_config_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("chart-root.json"))
}

fn read_custom_chart_root(app: &tauri::AppHandle) -> Option<PathBuf> {
    let file = chart_root_config_file(app)?;
    let content = std::fs::read_to_string(file).ok()?;
    let config: ChartRootConfig = serde_json::from_str(&content).ok()?;
    let raw = config.chart_root?.trim().to_string();

    if raw.is_empty() {
        None
    } else {
        Some(PathBuf::from(raw))
    }
}

fn write_custom_chart_root(app: &tauri::AppHandle, root: Option<&Path>) -> Result<(), String> {
    let file = chart_root_config_file(app)
        .ok_or_else(|| "无法获取应用配置目录".to_string())?;
    let dir = file
        .parent()
        .ok_or_else(|| "无法获取应用配置目录".to_string())?;

    std::fs::create_dir_all(dir).map_err(|e| format!("无法创建配置目录: {e}"))?;

    match root {
        Some(path) => {
            let config = ChartRootConfig {
                chart_root: Some(path.to_string_lossy().to_string()),
            };
            let json = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;

            std::fs::write(&file, json).map_err(|e| format!("无法写入配置: {e}"))
        }
        None => {
            if file.exists() {
                std::fs::remove_file(&file).map_err(|e| format!("无法删除配置: {e}"))?;
            }

            Ok(())
        }
    }
}

fn allow_chart_root(app: &tauri::AppHandle, root: &Path) -> Result<(), String> {
    app.fs_scope()
        .allow_directory(root, true)
        .map_err(|e| format!("无法授权谱面目录访问: {e}"))
}

#[tauri::command]
fn chart_root_get(app: tauri::AppHandle) -> String {
    if let Some(custom) = read_custom_chart_root(&app) {
        if custom.is_dir() {
            return custom.to_string_lossy().to_string();
        }
    }

    default_chart_root(&app).to_string_lossy().to_string()
}

#[tauri::command]
fn chart_root_set(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let trimmed = path.trim();

    if trimmed.is_empty() {
        return Err("谱面保存路径不能为空".to_string());
    }

    let raw = PathBuf::from(trimmed);

    if !raw.exists() {
        std::fs::create_dir_all(&raw).map_err(|e| format!("无法创建目录: {e}"))?;
    }

    if !raw.is_dir() {
        return Err("选择的路径不是目录".to_string());
    }

    let canonical = std::fs::canonicalize(&raw).map_err(|e| format!("无法解析目录: {e}"))?;

    allow_chart_root(&app, &canonical)?;
    write_custom_chart_root(&app, Some(&canonical))?;

    Ok(canonical.to_string_lossy().to_string())
}

#[tauri::command]
fn chart_root_reset(app: tauri::AppHandle) -> Result<String, String> {
    write_custom_chart_root(&app, None)?;

    let default_root = default_chart_root(&app);
    let _ = std::fs::create_dir_all(&default_root);
    let _ = allow_chart_root(&app, &default_root);

    Ok(default_root.to_string_lossy().to_string())
}

#[tauri::command]
fn open_path(app: tauri::AppHandle, path: String, with: Option<String>) -> Result<(), String> {
    app.opener()
        .open_path(path, with)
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

            if let Some(custom) = read_custom_chart_root(handle) {
                if custom.is_dir() {
                    let _ = allow_chart_root(handle, &custom);
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            chart_root_get,
            chart_root_set,
            chart_root_reset,
            open_path
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
