use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};

use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_fs::FsExt;
use tauri_plugin_opener::OpenerExt;

/// EBML 容器头（WebM / MKV）
const EBML_MAGIC: [u8; 4] = [0x1a, 0x45, 0xdf, 0xa3];

/// `AlphaMode = 1` 的字节序列：`53 C0 81 01`
///
/// 和播放器 `probeTransparency` 用的是同一条规则 —— EBML 容器里出现它就说明
/// 带透明通道。`mp4` / `mov` 装不下 alpha，所以不匹配这条就直接判否。
const ALPHA_MODE: [u8; 4] = [0x53, 0xc0, 0x81, 0x01];

/// 探测透明通道时读多少字节（只读文件头）
const PROBE_BYTES: usize = 1024 * 1024;

/// 算内容指纹时，首尾各读多少字节
const HASH_CHUNK: u64 = 1024 * 1024;

/// 正在编码的输出路径。
///
/// 同一个视频可能被重复请求（重新进谱面、多个 video 元素），没有这个集合
/// 就会并发 spawn 一堆 ffmpeg，互相覆盖同一个输出文件。
static IN_FLIGHT: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

/// ffmpeg 是否可用。`-version` 探一次就够 —— 用户把它从 PATH 里删掉的可能性
/// 远低于每次调用都 spawn 一次的代价。
static FFMPEG_OK: OnceLock<bool> = OnceLock::new();

fn in_flight() -> &'static Mutex<HashSet<String>> {
    IN_FLIGHT.get_or_init(|| Mutex::new(HashSet::new()))
}

fn ffmpeg_available() -> bool {
    *FFMPEG_OK.get_or_init(|| {
        std::process::Command::new("ffmpeg")
            .arg("-version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    })
}

/// KPA 3：资源路径统一去掉 `textures/` 段，直接落到谱面根目录。
fn normalize_asset_name(name: &str) -> Option<String> {
    let mut parts = Vec::new();
    let normalized = name.replace('\\', "/");

    for segment in normalized.split('/') {
        let lower = segment.to_ascii_lowercase();

        if segment.is_empty() || segment == "." || lower == "textures" {
            continue;
        }

        if segment == ".." {
            return None;
        }

        parts.push(segment);
    }

    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// 按谱面根目录找视频源文件（兼容名称里带 `textures/` 的老谱面）。
fn resolve_source(chart_dir: &Path, name: &str) -> Option<PathBuf> {
    let relative = normalize_asset_name(name)?;
    let in_root = chart_dir.join(relative);

    if in_root.is_file() {
        return Some(in_root);
    }

    None
}

/// 这个文件带 alpha 通道吗。只读文件头 1MB。
fn looks_transparent(path: &Path) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };

    let mut buffer = vec![0u8; PROBE_BYTES];

    let Ok(read_len) = file.read(&mut buffer) else {
        return false;
    };

    let head = &buffer[..read_len];

    head.starts_with(&EBML_MAGIC) && head.windows(4).any(|window| window == ALPHA_MODE)
}

/// 文件内容指纹：大小 + 首尾各 1MB。
///
/// 不做全量哈希 —— 百兆视频要完整读一遍，而我们只关心"源换没换"。视频改了
/// 内容几乎必然动头（时长 / 索引）或尾（数据块），首尾足够区分。
///
/// 自己实现 FNV-1a 而不是 `DefaultHasher`：标准库明确不保证后者跨版本稳定，
/// 换一次 Rust 版本缓存就全失效了。
fn content_hash(path: &Path) -> Option<String> {
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

    fn mix(mut hash: u64, bytes: &[u8]) -> u64 {
        for &byte in bytes {
            hash ^= byte as u64;
            hash = hash.wrapping_mul(FNV_PRIME);
        }

        hash
    }

    let length = std::fs::metadata(path).ok()?.len();
    let mut file = std::fs::File::open(path).ok()?;
    let mut hash = mix(FNV_OFFSET, &length.to_le_bytes());

    let mut head = vec![0u8; HASH_CHUNK.min(length) as usize];
    let read_len = file.read(&mut head).ok()?;

    hash = mix(hash, &head[..read_len]);

    if length > HASH_CHUNK * 2 {
        file.seek(SeekFrom::End(-(HASH_CHUNK as i64))).ok()?;

        let mut tail = vec![0u8; HASH_CHUNK as usize];
        let read_len = file.read(&mut tail).ok()?;

        hash = mix(hash, &tail[..read_len]);
    }

    Some(format!("{hash:016x}"))
}

/// 后台跑一次 `ffmpeg -vf alphaextract`。
///
/// 故意不阻塞调用方：IPC 立刻返回 `None`，前端这次先用 `<video>`（它自带 alpha），
/// 下次进来缓存就有了。
/// 解码 alpha 视频要用的解码器，按顺序试。
///
/// **必须显式指定**。ffmpeg 的原生 VP9 解码器（日志里那个 `vp9 (native)`）
/// **不输出 alpha 平面**，`alphaextract` 会直接报：
///
/// ```text
/// [Parsed_alphaextract_0] Requested planes not available.
/// [Parsed_alphaextract_0] Failed to configure input pad
/// ```
///
/// `libvpx-vp9` 解 VP9、`libvpx` 解 VP8，各自只认自己那一档，所以要依次试。
const VPX_DECODERS: [&str; 2] = ["libvpx-vp9", "libvpx"];

/// 跑一次编码，成功返回 true。
///
/// `-c:v <decoder>` 必须放在 `-i` **之前** —— 它是输入选项，放在后面不生效。
fn run_encode(source: &Path, target: &Path, decoder: &str) -> bool {
    let ok = std::process::Command::new("ffmpeg")
        .args(["-y", "-c:v", decoder, "-i"])
        .arg(source)
        .args([
            "-vf",
            "alphaextract",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            "18",
        ])
        .arg(target)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false);

    ok && target.is_file()
}

/// 后台跑一次 `ffmpeg -vf alphaextract`。
///
/// 故意不阻塞调用方：IPC 立刻返回 `None`，前端这次先用 `<video>`（它自带 alpha），
/// 下次进来缓存就有了。
fn spawn_encode(source: PathBuf, target: PathBuf) {
    let key = target.to_string_lossy().to_string();

    std::thread::spawn(move || {
        let mut encoded = false;

        for decoder in VPX_DECODERS {
            // 上一次失败可能留下半个文件，先清掉
            let _ = std::fs::remove_file(&target);

            if run_encode(&source, &target, decoder) {
                encoded = true;
                break;
            }
        }

        if let Ok(mut set) = in_flight().lock() {
            set.remove(&key);
        }

        if encoded {
            println!("[video-mask] 已生成 {key}");
        } else {
            // 全部解码器都失败：别留 0 字节文件冒充缓存
            eprintln!("[video-mask] 生成失败 {key}");
            let _ = std::fs::remove_file(&target);
        }
    });
}

/// 取（或安排生成）某个视频的 alpha 遮罩。
///
/// 返回遮罩文件的**绝对路径**，没有可用的就返回 `None`。前端拿到路径自己
/// `readFile` —— 二进制走 IPC 要序列化成数组，几十 MB 会很慢。
///
/// `None` 的三种情况：
/// - ffmpeg 不在 PATH 里（整条功能关闭，永远是 None）
/// - 源文件不是透明视频（普通 mp4 抽出来是纯白，白占磁盘）
/// - 缓存还没生成好（这次已经排上队了，下次就有）
#[tauri::command]
fn video_mask_path(app: tauri::AppHandle, chart_dir: String, name: String) -> Option<String> {
    if !ffmpeg_available() {
        return None;
    }

    let chart_path = Path::new(&chart_dir);

    if !is_chart_dir_allowed(&app, chart_path) {
        return None;
    }

    let source = resolve_source(chart_path, &name)?;

    if !looks_transparent(&source) {
        return None;
    }

    let hash = content_hash(&source)?;
    let dir = app.path().app_cache_dir().ok()?.join("file-masks");

    if std::fs::create_dir_all(&dir).is_err() {
        return None;
    }

    let target = dir.join(format!("{hash}.mp4"));

    // 0 字节的是上次失败留下的残骸，不算缓存
    let cached = std::fs::metadata(&target)
        .map(|meta| meta.is_file() && meta.len() > 0)
        .unwrap_or(false);

    if cached {
        return Some(target.to_string_lossy().to_string());
    }

    let key = target.to_string_lossy().to_string();

    {
        let Ok(mut set) = in_flight().lock() else {
            return None;
        };

        // 已经有一份在编了，别再 spawn 一个
        if !set.insert(key) {
            return None;
        }
    }

    spawn_encode(source, target);

    None
}

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct ChartRootConfig {
    #[serde(rename = "dataRoot")]
    data_root: Option<String>,
    /// 旧版只保存谱面根目录，读取时按旧布局兼容
    #[serde(rename = "chartRoot")]
    chart_root: Option<String>,
}

#[derive(Clone)]
struct StoragePaths {
    data_root: PathBuf,
    chart_dir: PathBuf,
    trash_dir: PathBuf,
    respack_dir: PathBuf,
    download_dir: PathBuf,
}

impl StoragePaths {
    fn from_base(base: PathBuf) -> Self {
        Self {
            chart_dir: base.join("charts"),
            trash_dir: base.join("trash"),
            respack_dir: base.join("respack"),
            download_dir: base.join("downloads"),
            data_root: base,
        }
    }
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

fn default_data_root(app: &tauri::AppHandle) -> PathBuf {
    simplify_path(
        app.path()
            .app_data_dir()
            .unwrap_or_else(|_| PathBuf::from(".")),
    )
}

fn default_storage_paths(app: &tauri::AppHandle) -> StoragePaths {
    StoragePaths::from_base(default_data_root(app))
}

fn chart_root_config_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("chart-root.json"))
}

/// 把 Windows `std::fs::canonicalize` 产生的 `\\?\` 前缀还原成普通路径。
fn simplify_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();

        if let Some(rest) = text.strip_prefix(r"\\?\") {
            if rest.len() >= 2 && rest.as_bytes()[1] == b':' {
                return PathBuf::from(rest);
            }

            if let Some(unc) = rest.strip_prefix(r"UNC\") {
                return PathBuf::from(format!(r"\\{unc}"));
            }
        }
    }

    path
}

fn read_chart_config(app: &tauri::AppHandle) -> Option<ChartRootConfig> {
    let file = chart_root_config_file(app)?;
    let content = std::fs::read_to_string(file).ok()?;
    let config: ChartRootConfig = serde_json::from_str(&content).ok()?;

    if config.data_root.as_deref().map(str::trim).unwrap_or("").is_empty()
        && config.chart_root.as_deref().map(str::trim).unwrap_or("").is_empty()
    {
        None
    } else {
        Some(config)
    }
}

fn write_chart_config(app: &tauri::AppHandle, data_root: Option<&Path>) -> Result<(), String> {
    let file = chart_root_config_file(app)
        .ok_or_else(|| "无法获取应用配置目录".to_string())?;
    let dir = file
        .parent()
        .ok_or_else(|| "无法获取应用配置目录".to_string())?;

    std::fs::create_dir_all(dir).map_err(|e| format!("无法创建配置目录: {e}"))?;

    match data_root {
        Some(path) => {
            let config = ChartRootConfig {
                data_root: Some(path.to_string_lossy().to_string()),
                chart_root: None,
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

fn allow_data_root(app: &tauri::AppHandle, root: &Path) -> Result<(), String> {
    app.fs_scope()
        .allow_directory(root, true)
        .map_err(|e| format!("无法授权数据目录访问: {e}"))
}

fn current_storage_paths(app: &tauri::AppHandle) -> StoragePaths {
    let default = default_storage_paths(app);

    let Some(config) = read_chart_config(app) else {
        return default;
    };

    if let Some(raw) = config.data_root {
        let base = simplify_path(PathBuf::from(raw.trim()));

        if base.is_dir() {
            return StoragePaths::from_base(base);
        }

        return default;
    }

    // 兼容上一版只保存 chartRoot 的配置：谱面还在旧根目录，其他目录仍使用默认 appdata
    if let Some(raw) = config.chart_root {
        let legacy = simplify_path(PathBuf::from(raw.trim()));

        if legacy.is_dir() {
            return StoragePaths {
                data_root: legacy.clone(),
                chart_dir: legacy,
                trash_dir: default.trash_dir,
                respack_dir: default.respack_dir,
                download_dir: default.download_dir,
            };
        }
    }

    default
}

fn ensure_storage_dirs(paths: &StoragePaths) {
    for dir in [
        &paths.chart_dir,
        &paths.trash_dir,
        &paths.respack_dir,
        &paths.download_dir,
    ] {
        let _ = std::fs::create_dir_all(dir);
    }
}

fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return simplify_path(canonical);
    }

    let mut suffix = Vec::new();
    let mut current = path.to_path_buf();

    while let Some(name) = current.file_name() {
        suffix.push(name.to_os_string());

        if !current.pop() {
            break;
        }

        if let Ok(base) = std::fs::canonicalize(&current) {
            let mut base = simplify_path(base);

            for part in suffix.into_iter().rev() {
                base.push(part);
            }

            return base;
        }
    }

    path.to_path_buf()
}

/// 校验用户通过原生对话框选中的数据根目录，返回简化后的规范化路径。
///
/// 排除磁盘根目录和包含应用配置目录的祖先目录，避免授权范围过大到能反向修改配置。
fn validate_selected_data_root(
    app: &tauri::AppHandle,
    raw: &Path,
) -> Result<PathBuf, String> {
    if !raw.exists() {
        return Err("选择的目录不存在".to_string());
    }

    if !raw.is_dir() {
        return Err("选择的路径不是目录".to_string());
    }

    let canonical = simplify_path(
        std::fs::canonicalize(raw).map_err(|e| format!("无法解析目录: {e}"))?,
    );

    if canonical.parent().is_none() {
        return Err("不能直接选择磁盘根目录，请选择一个子目录".to_string());
    }

    if let Ok(config_dir) = app.path().app_config_dir() {
        let config_dir = canonicalize_best_effort(&config_dir);

        if config_dir.starts_with(&canonical) {
            return Err("不能选择包含应用配置目录的路径".to_string());
        }
    }

    Ok(canonical)
}

#[derive(serde::Serialize, Default)]
struct ChartRootMigration {
    moved: usize,
    skipped: Vec<String>,
    errors: Vec<String>,
}

#[derive(serde::Serialize)]
struct DataRootChangeResult {
    root: String,
    moved: usize,
    skipped: Vec<String>,
    errors: Vec<String>,
}

fn copy_path(src: &Path, dest: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(src)?;

    if meta.is_dir() {
        std::fs::create_dir_all(dest)?;

        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_path(&entry.path(), &dest.join(entry.file_name()))?;
        }

        Ok(())
    } else if meta.is_file() {
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }

        std::fs::copy(src, dest).map(|_| ())
    } else {
        Err(std::io::Error::other("不支持的符号链接或特殊文件"))
    }
}

fn remove_path(path: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(path)?;

    if meta.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
    }
}

/// 同分区优先 rename；跨分区（例如 C: → D:）退回复制后删除。
fn move_path(src: &Path, dest: &Path) -> std::io::Result<()> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }

    if std::fs::rename(src, dest).is_ok() {
        return Ok(());
    }

    if let Err(error) = copy_path(src, dest) {
        let _ = remove_path(dest);
        return Err(error);
    }

    remove_path(src)
}

/// 把一个目录下的条目移动到目标目录；同名条目跳过，不覆盖。
fn migrate_directory(
    old_dir: &Path,
    new_dir: &Path,
    excluded: &[&str],
) -> ChartRootMigration {
    let mut result = ChartRootMigration::default();

    if old_dir == new_dir || !old_dir.is_dir() {
        return result;
    }

    let Ok(entries) = std::fs::read_dir(old_dir) else {
        result.errors.push(format!("无法读取旧目录: {}", old_dir.display()));
        return result;
    };

    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_text = name.to_string_lossy().to_string();

        if excluded.iter().any(|item| *item == name_text) {
            continue;
        }

        let src = entry.path();
        let dest = new_dir.join(&name);

        if dest.exists() {
            result.skipped.push(name_text);
            continue;
        }

        match move_path(&src, &dest) {
            Ok(()) => result.moved += 1,
            Err(error) => result
                .errors
                .push(format!("{name_text}: {error}")),
        }
    }

    result
}

fn migrate_storage(old_paths: &StoragePaths, new_paths: &StoragePaths) -> ChartRootMigration {
    let mut total = ChartRootMigration::default();
    let categories: [(&str, &Path, &Path); 4] = [
        ("charts", &old_paths.chart_dir, &new_paths.chart_dir),
        ("trash", &old_paths.trash_dir, &new_paths.trash_dir),
        ("respack", &old_paths.respack_dir, &new_paths.respack_dir),
        ("downloads", &old_paths.download_dir, &new_paths.download_dir),
    ];

    for (label, old_dir, new_dir) in categories {
        // 旧配置把谱面直接放在选定目录下；此时新根目录就是旧谱面目录，移动时跳过新布局的四个子目录
        let excluded: &[&str] = if label == "charts" && *old_dir == new_paths.data_root {
            &["charts", "trash", "respack", "downloads"]
        } else {
            &[]
        };

        let part = migrate_directory(old_dir, new_dir, excluded);
        total.moved += part.moved;
        total.skipped.extend(
            part.skipped
                .into_iter()
                .map(|name| format!("{label}/{name}")),
        );
        total.errors.extend(
            part.errors
                .into_iter()
                .map(|error| format!("{label}/{error}")),
        );
    }

    total
}

fn is_chart_dir_allowed(app: &tauri::AppHandle, chart_dir: &Path) -> bool {
    let Ok(canonical) = std::fs::canonicalize(chart_dir) else {
        return false;
    };
    let canonical = simplify_path(canonical);
    let current = current_storage_paths(app);
    let default = default_storage_paths(app);

    [current.chart_dir, default.chart_dir]
        .iter()
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .map(simplify_path)
        .any(|root| canonical.starts_with(root))
}

fn allowed_open_roots(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let paths = current_storage_paths(app);

    vec![
        paths.chart_dir,
        paths.trash_dir,
        paths.respack_dir,
        paths.download_dir,
    ]
}

fn make_change_result(root: &Path, migration: ChartRootMigration) -> DataRootChangeResult {
    DataRootChangeResult {
        root: root.to_string_lossy().to_string(),
        moved: migration.moved,
        skipped: migration.skipped,
        errors: migration.errors,
    }
}

#[tauri::command]
fn storage_paths_get(app: tauri::AppHandle) -> StoragePathsDto {
    let paths = current_storage_paths(&app);

    StoragePathsDto {
        data_root: paths.data_root.to_string_lossy().to_string(),
        chart_dir: paths.chart_dir.to_string_lossy().to_string(),
        trash_dir: paths.trash_dir.to_string_lossy().to_string(),
        respack_dir: paths.respack_dir.to_string_lossy().to_string(),
        download_dir: paths.download_dir.to_string_lossy().to_string(),
    }
}

/// 原生目录选择 + 校验 + 迁移全部数据目录 + 授权 + 持久化全部在 Rust 侧完成。
///
/// 前端只能调用这个命令，不能传入任意路径，也不能单独调用 allow_directory。
#[tauri::command]
async fn pick_data_root(
    app: tauri::AppHandle,
) -> Result<Option<DataRootChangeResult>, String> {
    let Some(folder) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };

    let raw = folder
        .into_path()
        .map_err(|e| format!("无法解析所选目录: {e}"))?;
    let new_base = validate_selected_data_root(&app, &raw)?;
    let old_paths = current_storage_paths(&app);
    let old_base = simplify_path(
        std::fs::canonicalize(&old_paths.data_root)
            .unwrap_or_else(|_| old_paths.data_root.clone()),
    );

    if old_base != new_base && new_base.starts_with(&old_base) {
        return Err("不能选择当前数据目录的子目录，否则无法迁移旧数据".to_string());
    }

    let new_paths = StoragePaths::from_base(new_base.clone());
    let migration = migrate_storage(&old_paths, &new_paths);
    ensure_storage_dirs(&new_paths);

    allow_data_root(&app, &new_base)?;
    write_chart_config(&app, Some(&new_base))?;

    Ok(Some(make_change_result(&new_base, migration)))
}

/// 恢复默认数据根目录，并把当前自定义目录里的数据移回默认目录。
#[tauri::command]
fn data_root_reset(app: tauri::AppHandle) -> Result<DataRootChangeResult, String> {
    let old_paths = current_storage_paths(&app);
    let new_paths = default_storage_paths(&app);

    ensure_storage_dirs(&new_paths);

    let migration = migrate_storage(&old_paths, &new_paths);

    write_chart_config(&app, None)?;

    Ok(make_change_result(&new_paths.data_root, migration))
}

/// 只允许打开应用管理的目录，避免前端借系统打开任意路径/程序。
#[tauri::command]
fn open_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let canonical = simplify_path(
        std::fs::canonicalize(&path).map_err(|e| format!("路径不存在: {e}"))?,
    );
    let allowed = allowed_open_roots(&app)
        .iter()
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .map(simplify_path)
        .any(|root| canonical.starts_with(&root));

    if !allowed {
        return Err("路径不在允许打开的目录范围内".to_string());
    }

    app.opener()
        .open_path(canonical.to_string_lossy().to_string(), None::<String>)
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();

    /*
     * MCP 调试桥**默认关闭**，需要时用环境变量打开：
     *
     * ```powershell
     * $env:KPA_MCP_BRIDGE=1; bun run tauri dev
     * ```
     *
     * 原因：插件在 HMR 重新加载页面时会再建一次连接，撞上 MCP server 已占用的
     * 端口就直接报错，整页黑屏 —— HMR 等于废掉。平时不注册就没有这个问题。
     */
    #[cfg(debug_assertions)]
    if std::env::var("KPA_MCP_BRIDGE").is_ok() {
        use tauri_plugin_mcp_bridge::Config;

        builder = builder.plugin(tauri_plugin_mcp_bridge::init_with_config(Config::localhost_only()));
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle();
            let defaults = default_storage_paths(handle);

            ensure_storage_dirs(&defaults);

            if let Some(config) = read_chart_config(handle) {
                if let Some(raw) = config
                    .data_root
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    let custom = simplify_path(PathBuf::from(raw));

                    if let Ok(valid) = validate_selected_data_root(handle, &custom) {
                        ensure_storage_dirs(&StoragePaths::from_base(valid.clone()));
                        let _ = allow_data_root(handle, &valid);
                    }
                } else if let Some(raw) = config
                    .chart_root
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    let custom = simplify_path(PathBuf::from(raw));

                    if let Ok(valid) = validate_selected_data_root(handle, &custom) {
                        let _ = allow_data_root(handle, &valid);
                    }
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            video_mask_path,
            storage_paths_get,
            pick_data_root,
            data_root_reset,
            open_path
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
