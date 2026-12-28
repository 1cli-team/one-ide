#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::{
    io::{self, BufRead, BufReader},
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;

struct Sidecar(Mutex<Option<Child>>);

fn shutdown_sidecar(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<Sidecar>() else {
        return;
    };
    let mut child = match state.0.lock() {
        Ok(mut guard) => match guard.take() {
            Some(c) => c,
            None => return,
        },
        Err(_) => return,
    };
    drop(child.stdin.take());
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
        }
    }
}

#[tauri::command]
fn connection(state: tauri::State<'_, serde_json::Value>) -> serde_json::Value {
    state.inner().clone()
}

#[cfg(target_os = "macos")]
fn is_macos_bundle(path: &std::path::Path) -> bool {
    const BUNDLE_EXTS: &[&str] = &[
        "app",
        "pkg",
        "xcodeproj",
        "xcworkspace",
        "framework",
        "bundle",
        "kext",
        "plugin",
    ];
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| BUNDLE_EXTS.iter().any(|b| ext.eq_ignore_ascii_case(b)))
}

fn reveal_path_sync(path: &str, folder: bool) -> Result<(), String> {
    let target = std::path::Path::new(path);
    if !target.is_absolute() {
        return Err("无效路径".into());
    }
    let exists = if folder {
        target.exists()
    } else {
        target.symlink_metadata().is_ok()
    };
    if !exists {
        return Err("文件或目录不存在".into());
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        if folder && target.is_dir() && !is_macos_bundle(target) {
            cmd.args(["-a", "Finder"]);
        } else {
            cmd.arg("-R");
        }
        cmd.arg(target)
            .status()
            .map_err(|e| e.to_string())
            .and_then(|s| {
                if s.success() {
                    Ok(())
                } else {
                    Err("无法在访达中打开".into())
                }
            })
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("explorer");
        if folder && target.is_dir() {
            cmd.arg(target);
        } else {
            cmd.arg("/select,").arg(target);
        }
        cmd.spawn().map_err(|e| e.to_string()).map(|_| ())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let open_target = if folder && target.is_dir() {
            target
        } else {
            target.parent().unwrap_or(target)
        };
        Command::new("xdg-open")
            .arg(open_target)
            .spawn()
            .map_err(|_| "无法打开文件管理器".to_string())
            .map(|_| ())
    }
}

#[tauri::command]
async fn reveal_path(path: String, folder: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || reveal_path_sync(&path, folder))
        .await
        .map_err(|e| e.to_string())?
}

fn show(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn main() {
    let single_instance = tauri_plugin_single_instance::Builder::new()
        .callback(|app, _, _| show(app))
        .dbus_id(if cfg!(debug_assertions) {
            "dev.onecli.one_ide.test"
        } else {
            "dev.onecli.one_ide"
        })
        .build();
    tauri::Builder::default()
        .plugin(single_instance)
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let exe = std::env::current_exe()?
                .with_file_name(format!("one-ide-server{}", std::env::consts::EXE_SUFFIX));
            let mut command = Command::new(exe);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                command.creation_flags(CREATE_NO_WINDOW);
            }
            command.arg("--desktop");
            if cfg!(debug_assertions) {
                command.arg("--dev");
            } else if app.config().identifier.ends_with(".preview") {
                command.arg("--preview");
            }
            let mut server = command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()?;
            let mut stdout = BufReader::new(server.stdout.take().unwrap());
            let (tx, rx) = mpsc::channel();
            // Read the startup JSON line off-thread so a hung sidecar never freezes app launch,
            // then keep stdout drained so subsequent writes never raise SIGPIPE.
            thread::spawn(move || {
                let mut line = String::new();
                let res = stdout
                    .read_line(&mut line)
                    .map_err(|e| format!("failed to read server startup line: {e}"))
                    .and_then(|n| {
                        if n == 0 {
                            Err("one-ide-server exited before reporting connection info".into())
                        } else {
                            serde_json::from_str::<serde_json::Value>(&line)
                                .map_err(|e| format!("invalid server startup payload: {e}"))
                        }
                    });
                let _ = tx.send(res);
                let _ = io::copy(&mut stdout, &mut io::sink());
            });
            let info = match rx.recv_timeout(Duration::from_secs(15)) {
                Ok(Ok(v)) => v,
                Ok(Err(msg)) => {
                    let _ = server.kill();
                    let _ = server.wait();
                    return Err(io::Error::other(msg).into());
                }
                Err(_) => {
                    let _ = server.kill();
                    let _ = server.wait();
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "timed out waiting for one-ide-server to start",
                    )
                    .into());
                }
            };
            app.manage(info);
            app.manage(Sidecar(Mutex::new(Some(server))));
            Ok(())
        })
        .on_window_event(|_win, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::WindowEvent::CloseRequested { api, .. } = _event {
                api.prevent_close();
                let _ = _win.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![connection, reveal_path])
        .build(tauri::generate_context!())
        .expect("One IDE")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => show(app),
            tauri::RunEvent::Exit => shutdown_sidecar(app),
            _ => {}
        });
}
