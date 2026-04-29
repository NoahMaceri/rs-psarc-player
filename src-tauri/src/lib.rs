use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::Manager;

#[derive(serde::Serialize)]
struct ExtractResult {
    out_dir: String,
    parsed: serde_json::Value,
    stderr: String,
}

#[derive(serde::Serialize)]
struct DecodeResult {
    audio_path: String,
    log: String,
}

#[derive(serde::Serialize, serde::Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
struct Settings {
    psarc_folder: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LibraryEntry {
    psarc_path: String,
    key: String,
    title: String,
    artist: String,
    album: String,
    year: u32,
    song_length: f64,
    arrangement_names: Vec<String>,
    cover_path: Option<String>,
    error: Option<String>,
}

fn vendor_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.join("vendor"))
        .unwrap_or_else(|| PathBuf::from("vendor"))
}

fn worker_script(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.join("psarc-worker").join(name))
        .unwrap_or_else(|| PathBuf::from(format!("psarc-worker/{}", name)))
}

fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    Ok(base.join("settings.json"))
}

#[tauri::command]
fn load_settings(app: tauri::AppHandle) -> Result<Settings, String> {
    let p = settings_path(&app)?;
    if !p.exists() {
        return Ok(Settings::default());
    }
    let s = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    serde_json::from_str(&s).map_err(|e| e.to_string())
}

#[tauri::command]
fn save_settings(app: tauri::AppHandle, settings: Settings) -> Result<(), String> {
    let p = settings_path(&app)?;
    let s = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&p, s).map_err(|e| e.to_string())
}

/// Convert a DDS file to PNG using image_dds. Rocksmith album art is BC1/BC3
/// encoded inside .dds containers; the WebView can't render DDS directly.
fn convert_dds_to_png(dds_path: &Path, png_path: &Path) -> Result<(), String> {
    let mut file = std::fs::File::open(dds_path).map_err(|e| format!("open dds: {}", e))?;
    let dds = ddsfile::Dds::read(&mut file).map_err(|e| format!("read dds: {}", e))?;
    let img = image_dds::image_from_dds(&dds, 0)
        .map_err(|e| format!("decode dds: {}", e))?;
    img.save(png_path).map_err(|e| format!("save png: {}", e))?;
    Ok(())
}

#[tauri::command]
async fn scan_library(app: tauri::AppHandle, folder: String) -> Result<Vec<LibraryEntry>, String> {
    let script = worker_script("scan.js");
    if !script.exists() {
        return Err(format!("scan worker not found at {}", script.display()));
    }
    let base = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let cache = base.join("library");
    std::fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    let cache_str = cache.to_string_lossy().into_owned();

    let output = Command::new("node")
        .arg(&script)
        .arg(&folder)
        .arg(&cache_str)
        .output()
        .map_err(|e| format!("failed to spawn node: {}", e))?;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();

    if !output.status.success() {
        return Err(format!(
            "scan worker exited {:?}\nstderr:\n{}",
            output.status.code(),
            stderr
        ));
    }

    let last_line = stdout
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .ok_or("scan worker produced no output")?;

    let val: serde_json::Value = serde_json::from_str(last_line)
        .map_err(|e| format!("parse scan output: {}\nraw: {}", e, last_line))?;
    if let Some(err) = val.get("error").and_then(|v| v.as_str()) {
        return Err(err.to_string());
    }

    let entries_arr = val
        .get("entries")
        .and_then(|v| v.as_array())
        .ok_or("scan output missing 'entries'")?;

    let mut out = Vec::new();
    for e in entries_arr {
        let psarc_path = e.get("psarcPath").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let key = e.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let error = e.get("error").and_then(|v| v.as_str()).map(|s| s.to_string());
        let cover_dds = e.get("coverDds").and_then(|v| v.as_str()).map(PathBuf::from);
        let title = e.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let artist = e.get("artist").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let album = e.get("album").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let year = e.get("year").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let song_length = e.get("songLength").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let arrangement_names: Vec<String> = e
            .get("arrangementNames")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();

        let mut cover_path: Option<String> = None;
        if let Some(dds) = cover_dds {
            if dds.exists() {
                let png = dds.with_extension("png");
                if !png.exists() {
                    if let Err(e) = convert_dds_to_png(&dds, &png) {
                        eprintln!("dds->png failed for {}: {}", dds.display(), e);
                    }
                }
                if png.exists() {
                    cover_path = Some(png.to_string_lossy().into_owned());
                }
            }
        }

        out.push(LibraryEntry {
            psarc_path,
            key,
            title,
            artist,
            album,
            year,
            song_length,
            arrangement_names,
            cover_path,
            error,
        });
    }
    // Sort: errored entries last, then by artist + title for a clean library view.
    out.sort_by(|a, b| {
        a.error
            .is_some()
            .cmp(&b.error.is_some())
            .then_with(|| a.artist.to_lowercase().cmp(&b.artist.to_lowercase()))
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });
    Ok(out)
}

#[tauri::command]
async fn extract_psarc(app: tauri::AppHandle, psarc_path: String) -> Result<ExtractResult, String> {
    let script = worker_script("extract.js");
    if !script.exists() {
        return Err(format!("worker script not found at {}", script.display()));
    }

    let stem = PathBuf::from(&psarc_path)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "psarc".to_string());

    let base = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let out_dir = base.join("extracted").join(&stem);
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let out_dir_str = out_dir.to_string_lossy().into_owned();

    let output = Command::new("node")
        .arg(&script)
        .arg(&psarc_path)
        .arg(&out_dir_str)
        .output()
        .map_err(|e| format!("failed to spawn node: {}", e))?;

    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();

    if !output.status.success() {
        return Err(format!(
            "worker exited with status {:?}\nstderr:\n{}\nstdout:\n{}",
            output.status.code(),
            stderr,
            stdout
        ));
    }

    let json_line = stdout
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .ok_or("worker produced no output")?;

    let parsed: serde_json::Value = serde_json::from_str(json_line)
        .map_err(|e| format!("failed to parse worker output: {}\nraw: {}", e, json_line))?;

    if let Some(err) = parsed.get("error").and_then(|v| v.as_str()) {
        return Err(format!("worker error: {}", err));
    }

    Ok(ExtractResult {
        out_dir: out_dir_str,
        parsed,
        stderr,
    })
}

fn run_tool(name: &str, exe: &Path, args: &[&str], log: &mut String) -> Result<(), String> {
    log.push_str(&format!("\n--- {} ---\n$ {} {}\n", name, exe.display(), args.join(" ")));
    let out = Command::new(exe)
        .args(args)
        .output()
        .map_err(|e| format!("failed to spawn {}: {}", name, e))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    log.push_str(&format!(
        "exit={:?}\nstdout: {}\nstderr: {}\n",
        out.status.code(),
        stdout,
        stderr,
    ));
    if !out.status.success() {
        return Err(format!(
            "{} failed (exit {:?})\nstdout: {}\nstderr: {}",
            name,
            out.status.code(),
            stdout,
            stderr,
        ));
    }
    Ok(())
}

#[tauri::command]
async fn decode_audio(wem_path: String) -> Result<DecodeResult, String> {
    let vendor = vendor_dir();
    let vgmstream = vendor.join("vgmstream-cli.exe");

    if !vgmstream.exists() {
        return Err(format!(
            "vendor binary missing: {} — download vgmstream-win64 release and extract into vendor/",
            vgmstream.display()
        ));
    }

    let wem = PathBuf::from(&wem_path);
    if !wem.exists() {
        return Err(format!("wem not found: {}", wem.display()));
    }
    let wav = wem.with_extension("wav");

    // Cache: skip re-decode if WAV already exists and is newer than the WEM.
    if let (Ok(wem_meta), Ok(wav_meta)) = (std::fs::metadata(&wem), std::fs::metadata(&wav)) {
        if let (Ok(w), Ok(a)) = (wem_meta.modified(), wav_meta.modified()) {
            if a >= w {
                return Ok(DecodeResult {
                    audio_path: wav.to_string_lossy().into_owned(),
                    log: format!("(cached) {}", wav.display()),
                });
            }
        }
    }

    let mut log = String::new();
    let wem_s = wem.to_string_lossy().into_owned();
    let wav_s = wav.to_string_lossy().into_owned();

    if let Err(e) = run_tool("vgmstream-cli", &vgmstream, &["-o", &wav_s, &wem_s], &mut log) {
        return Err(format!("{}\n\nFull log:{}", e, log));
    }

    Ok(DecodeResult {
        audio_path: wav.to_string_lossy().into_owned(),
        log,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            extract_psarc,
            decode_audio,
            scan_library,
            load_settings,
            save_settings
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
