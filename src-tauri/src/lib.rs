use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

// Must match scan.js's CACHE_VERSION. Bump both when the cache schema
// changes so old caches get re-scanned.
const SCAN_CACHE_VERSION: u32 = 5;
// Slightly longer than scan.js's PER_FILE_TIMEOUT_MS so the worker's own
// timeout has a chance to fire first (cleaner shutdown, errored entry gets
// written by the worker itself). Only triggers for the case where the worker
// is so blocked on sync CPU that even setTimeout can't run.
const WATCHDOG_TIMEOUT: Duration = Duration::from_secs(22);
const WATCHDOG_INTERVAL: Duration = Duration::from_secs(1);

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
struct Playlist {
    name: String,
    keys: Vec<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
struct Settings {
    psarc_folder: Option<String>,
    // Map of psarc_key → unix epoch seconds when the user last opened it.
    // Older settings.json files don't have this so it gets a serde default.
    #[serde(default)]
    last_played: HashMap<String, f64>,
    #[serde(default)]
    favorites: Vec<String>,
    #[serde(default)]
    playlists: Vec<Playlist>,
    // String-order flip for the highway views — false = low E at bottom
    // (default tab convention), true = low E at top.
    #[serde(default)]
    string_flip: bool,
    // Persisted highway view + zoom — both written back from the player UI
    // so the user's last-used display preferences survive across restarts.
    // Stored as opaque strings/numbers; the frontend validates them on load.
    #[serde(default = "default_view_mode")]
    view_mode: String,
    #[serde(default = "default_view_scale")]
    view_scale: f64,
}

fn default_view_mode() -> String {
    "eof".to_string()
}
fn default_view_scale() -> f64 {
    1.0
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

// Resource resolution. Two cases:
//   - dev: `CARGO_MANIFEST_DIR` is baked in at compile time and points at
//     the source layout on this machine; vendor/ and psarc-worker/ live
//     next to it. Prefer that path because Tauri's `resource_dir()` can
//     return surprising things in dev (especially with `bundle.resources`
//     configured).
//   - packaged build: `CARGO_MANIFEST_DIR` is a stale path that doesn't
//     exist on the user's machine, so it fails the `.exists()` check and
//     we fall back to the bundled resources next to the installed binary.
fn vendor_dir(app: &tauri::AppHandle) -> PathBuf {
    let source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.join("vendor"))
        .unwrap_or_else(|| PathBuf::from("vendor"));
    if source.exists() {
        return source;
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled = resource_dir.join("vendor");
        if bundled.exists() {
            return bundled;
        }
    }
    source
}

fn worker_script(app: &tauri::AppHandle, name: &str) -> PathBuf {
    let source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.join("psarc-worker").join(name))
        .unwrap_or_else(|| PathBuf::from(format!("psarc-worker/{}", name)));
    if source.exists() {
        return source;
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled = resource_dir.join("psarc-worker").join(name);
        if bundled.exists() {
            return bundled;
        }
    }
    source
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

/// Compute the same 16-hex-char path digest scan.js uses (sha256, first 16 chars).
/// Used so the Rust side can write stall-marker meta.json files into the same
/// per-PSARC cache directory the JS worker reads from.
fn compute_psarc_key(path: &str) -> String {
    use sha2::Digest;
    let mut h = sha2::Sha256::new();
    h.update(path.as_bytes());
    let full = hex::encode(h.finalize());
    full.chars().take(16).collect()
}

/// Cache an errored entry for a PSARC that the scan worker stalled on. On the
/// next scan pass the worker will hit this cache hit and skip the file in
/// milliseconds, letting us power through the rest of the library.
fn write_stall_marker(cache_dir: &Path, psarc_path: &str) -> std::io::Result<()> {
    let key = compute_psarc_key(psarc_path);
    let dir = cache_dir.join(&key);
    std::fs::create_dir_all(&dir)?;
    let meta_path = dir.join("meta.json");
    let mtime_ms: f64 = std::fs::metadata(psarc_path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    let title = Path::new(psarc_path)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| psarc_path.to_string());
    let meta = serde_json::json!({
        "psarcPath": psarc_path,
        "key": key,
        "psarcMtime": mtime_ms,
        "cacheVersion": SCAN_CACHE_VERSION,
        "title": title,
        "artist": "",
        "album": "",
        "year": 0,
        "songLength": 0,
        "arrangementNames": [],
        "coverDds": null,
        "error": "scan timed out (worker hung; killed by watchdog)"
    });
    std::fs::write(&meta_path, serde_json::to_string_pretty(&meta).unwrap())
}

enum ScanOutcome {
    Completed(Vec<serde_json::Value>),
    Stalled(Option<String>),
}

/// Run one pass of the scan worker. Returns:
///   - Completed(entries) when the worker finished cleanly
///   - Stalled(path)      when the watchdog killed a hung worker
///   - Err(...)           on a clean, non-stall failure
///
/// The watchdog runs on a side thread, watches the time since the last stdout
/// line, and calls child.kill() if nothing arrives within WATCHDOG_TIMEOUT.
fn scan_pass(
    app: &tauri::AppHandle,
    script: &Path,
    folder: &str,
    cache: &str,
) -> Result<ScanOutcome, String> {
    // stderr is captured into a tail buffer so we can surface it when the
    // worker exits non-zero. The worker is chatty ([scan] ...), so we keep
    // only the last ~64 lines — that's plenty for diagnosing a crash but
    // doesn't hold an unbounded amount of memory across long scans.
    let mut child = Command::new("node")
        .arg(script)
        .arg(folder)
        .arg(cache)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to spawn node: {}", e))?;

    let stdout = child.stdout.take().ok_or("could not capture stdout")?;
    let stderr = child.stderr.take().ok_or("could not capture stderr")?;
    let child = Arc::new(Mutex::new(child));

    let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
    let stderr_thread = {
        let stderr_tail = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                let mut buf = stderr_tail.lock().unwrap();
                if buf.len() >= 64 {
                    buf.pop_front();
                }
                buf.push_back(line);
            }
        })
    };

    let last_seen = Arc::new(Mutex::new(Instant::now()));
    let current_file: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let stop_watchdog = Arc::new(AtomicBool::new(false));
    let watchdog_killed: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    // ---- Watchdog thread ----
    let watchdog = {
        let child = Arc::clone(&child);
        let last_seen = Arc::clone(&last_seen);
        let current_file = Arc::clone(&current_file);
        let stop_watchdog = Arc::clone(&stop_watchdog);
        let watchdog_killed = Arc::clone(&watchdog_killed);
        thread::spawn(move || {
            loop {
                thread::sleep(WATCHDOG_INTERVAL);
                if stop_watchdog.load(Ordering::Relaxed) {
                    return;
                }
                let elapsed = last_seen.lock().unwrap().elapsed();
                if elapsed > WATCHDOG_TIMEOUT {
                    let stalled = current_file.lock().unwrap().clone();
                    *watchdog_killed.lock().unwrap() = stalled;
                    let _ = child.lock().unwrap().kill();
                    return;
                }
            }
        })
    };

    // ---- Stdout reader (main thread) ----
    let mut final_value: Option<serde_json::Value> = None;
    {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let line = match line {
                Ok(l) => l,
                Err(_) => break,
            };
            *last_seen.lock().unwrap() = Instant::now();
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let val: serde_json::Value = match serde_json::from_str(trimmed) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if let Some(progress) = val.get("progress") {
                if let Some(t) = progress.get("type").and_then(|v| v.as_str()) {
                    if t == "scanning" {
                        let p = progress
                            .get("path")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        *current_file.lock().unwrap() = p;
                    } else if t == "scanned" {
                        *current_file.lock().unwrap() = None;
                    }
                }
                let _ = app.emit("library://scan-progress", progress.clone());
            } else if val.get("entries").is_some() || val.get("error").is_some() {
                final_value = Some(val);
            }
        }
    }

    // Stop the watchdog (clean shutdown path) before reaping the child.
    stop_watchdog.store(true, Ordering::Relaxed);
    let _ = watchdog.join();

    let status = child
        .lock()
        .unwrap()
        .wait()
        .map_err(|e| format!("worker wait: {}", e))?;

    // Drain stderr now that the child is gone, then snapshot the tail.
    let _ = stderr_thread.join();
    let stderr_text = {
        let buf = stderr_tail.lock().unwrap();
        buf.iter().cloned().collect::<Vec<_>>().join("\n")
    };

    let stall_path = watchdog_killed.lock().unwrap().clone();
    // The worker may also have died on its own (uncaught exception, OOM,
    // native crash) WHILE working on a file. Capture that file too — to
    // the retry loop it looks the same as a watchdog kill.
    let in_flight = current_file.lock().unwrap().clone();

    if let Some(p) = stall_path.as_ref() {
        let _ = app.emit(
            "library://scan-progress",
            serde_json::json!({ "type": "stalled", "path": p }),
        );
        return Ok(ScanOutcome::Stalled(Some(p.clone())));
    }

    if !status.success() {
        if let Some(p) = in_flight {
            // Worker died with a file in progress — almost always something
            // pathological about that specific PSARC. Mark it as errored
            // and let the caller restart.
            eprintln!(
                "scan worker exited {:?} while processing {} — marking and retrying\n--- stderr ---\n{}",
                status.code(),
                p,
                stderr_text
            );
            let _ = app.emit(
                "library://scan-progress",
                serde_json::json!({ "type": "crashed", "path": p, "code": status.code() }),
            );
            return Ok(ScanOutcome::Stalled(Some(p)));
        }
        // No file in flight — propagate as a genuine error. Surface both
        // the structured error JSON the worker may have written to stdout
        // and the last lines of stderr so the user can see what actually
        // went wrong instead of just the exit code.
        let json_err = final_value
            .as_ref()
            .and_then(|v| v.get("error"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let mut msg = format!("scan worker exited with code {:?}", status.code());
        if let Some(e) = json_err {
            msg.push_str("\n--- worker error ---\n");
            msg.push_str(&e);
        }
        if !stderr_text.trim().is_empty() {
            msg.push_str("\n--- stderr (last 64 lines) ---\n");
            msg.push_str(&stderr_text);
        }
        return Err(msg);
    }

    let val = final_value.ok_or("scan worker produced no result line")?;
    if let Some(err) = val.get("error").and_then(|v| v.as_str()) {
        return Err(err.to_string());
    }
    let arr = val
        .get("entries")
        .and_then(|v| v.as_array())
        .ok_or("scan output missing 'entries'")?
        .clone();
    Ok(ScanOutcome::Completed(arr))
}

#[tauri::command]
async fn scan_library(app: tauri::AppHandle, folder: String) -> Result<Vec<LibraryEntry>, String> {
    let script = worker_script(&app, "scan.js");
    if !script.exists() {
        return Err(format!("scan worker not found at {}", script.display()));
    }
    let base = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let cache = base.join("library");
    std::fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    let cache_str = cache.to_string_lossy().into_owned();

    // Run the worker in a loop. If the watchdog kills it mid-scan we mark
    // the offending file as errored in cache and retry; the next worker hits
    // cache for everything already done and resumes from where we stopped.
    let entries_arr: Vec<serde_json::Value>;
    let mut attempts = 0usize;
    loop {
        attempts += 1;
        if attempts > 50 {
            return Err("scan retry limit exceeded — too many stalled files".into());
        }
        match scan_pass(&app, &script, &folder, &cache_str)? {
            ScanOutcome::Completed(arr) => {
                entries_arr = arr;
                break;
            }
            ScanOutcome::Stalled(path) => {
                if let Some(p) = path {
                    let _ = write_stall_marker(&cache, &p);
                } else {
                    // Worker died with no progress at all — bail.
                    return Err("worker stalled before any progress".into());
                }
                // loop and retry
            }
        }
    }
    let entries_arr = &entries_arr;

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
    let script = worker_script(&app, "extract.js");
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
async fn decode_audio(app: tauri::AppHandle, wem_path: String) -> Result<DecodeResult, String> {
    let vendor = vendor_dir(&app);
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
