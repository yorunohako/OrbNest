#![windows_subsystem = "windows"]
#![allow(non_snake_case)] // OrbNest.exe

mod capacity;
mod files;
mod grid;
mod native_jobs;
mod queue;
mod solver;
mod trash;

use files::{Opened, Recent, Result, Store};
use rfd::AsyncFileDialog;
use std::{fs, io::Write, path::PathBuf, sync::Mutex};
use tauri::{webview::NewWindowResponse, Manager, State, WebviewWindow, WebviewWindowBuilder};

const TEST_PROFILE: &str = "orbnest-test-profile";

struct Desktop {
    store: Mutex<Store>,
    test_dir: Option<PathBuf>,
}

impl Desktop {
    fn store(&self) -> Result<std::sync::MutexGuard<'_, Store>> {
        self.store
            .lock()
            .map_err(|_| "项目存储不可用，请重新打开程序".into())
    }

    fn require_interactive(&self) -> Result<()> {
        if self.test_dir.is_some() {
            return Err("隐藏自测不能打开对话框或控制窗口".into());
        }
        Ok(())
    }
}

#[tauri::command]
async fn open_files(
    window: WebviewWindow,
    state: State<'_, Desktop>,
    kind: String,
    multiple: bool,
) -> Result<Vec<Opened>> {
    state.require_interactive()?;
    let types = files::input_types(&kind)?;
    let dialog = AsyncFileDialog::new().set_parent(&window);
    let selected = if kind == "logFolder" {
        let Some(folder) = dialog
            .set_title("选择 Gaussian 作业目录（含子文件夹）")
            .pick_folder()
            .await
        else {
            return Ok(Vec::new());
        };
        files::collect_logs(folder.path())?
    } else {
        let title = match kind.as_str() {
            "project" => "打开 OrbNest 项目",
            "structure" => "导入 GJF、COM、SDF、MOL 或 XYZ",
            _ => "导入 Gaussian 日志",
        };
        let dialog = dialog.set_title(title).add_filter(title, types);
        let files = if multiple && kind != "project" {
            dialog.pick_files().await.unwrap_or_default()
        } else {
            dialog.pick_file().await.into_iter().collect()
        };
        files.into_iter().map(|f| f.path().to_owned()).collect()
    };
    state.store()?.open_selected(&kind, selected)
}

#[tauri::command]
async fn save_text(
    window: WebviewWindow,
    state: State<'_, Desktop>,
    name: String,
    text: String,
    path: Option<String>,
    new_only: Option<bool>,
) -> Result<Option<files::Saved>> {
    state.require_interactive()?;
    let ext = files::output_type(&name)?;
    let new_only = new_only.unwrap_or(false);
    if new_only && (ext != "orbp" || path.is_some()) {
        return Err("旧项目副本只能另存为新的 .orbp 文件".into());
    }
    if let Some(path) = path {
        if ext != "orbp" {
            return Err("只有项目可原地保存".into());
        }
        return state
            .store()?
            .save_project(&path, &text)
            .map(files::Saved::Path)
            .map(Some);
    }
    let title = match ext {
        "orbp" if new_only => "另存为新的 OrbNest 项目",
        "orbp" => "保存 OrbNest 项目",
        "gjf" => "导出 Gaussian 输入到新文件",
        "sdf" | "mol" | "xyz" => "导出分子结构到新文件",
        _ => "导出 CSV 到新文件",
    };
    let file = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title(title)
        .set_file_name(&name)
        .add_filter(title, &[ext])
        .save_file()
        .await;
    match file {
        Some(file) if ext == "orbp" => state
            .store()?
            .save_new_project(file.path(), &text)
            .map(Some),
        Some(file) => state
            .store()?
            .save_selected(file.path(), ext, &text, new_only)
            .map(files::Saved::Path)
            .map(Some),
        None => Ok(None),
    }
}

#[tauri::command]
async fn save_png(
    window: WebviewWindow,
    state: State<'_, Desktop>,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>> {
    state.require_interactive()?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要 PNG 图像".into());
    };
    files::validate_png(bytes)?;
    let file = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("导出科研图像到新文件")
        .set_file_name("OrbNest.png")
        .add_filter("PNG 图像", &["png"])
        .save_file()
        .await;
    file.map(|f| files::save_png(f.path(), bytes)).transpose()
}

#[tauri::command]
async fn recent_files(state: State<'_, Desktop>) -> Result<Vec<Recent>> {
    state.store()?.recent()
}

#[tauri::command]
async fn forget_recent(state: State<'_, Desktop>, path: String) -> Result<()> {
    state.store()?.forget_recent(&path)
}

#[tauri::command]
async fn open_recent(state: State<'_, Desktop>, path: String) -> Result<Opened> {
    state.store()?.open_recent(&path)
}

#[tauri::command]
async fn accept_project(state: State<'_, Desktop>, path: String, digest: String) -> Result<()> {
    state.store()?.accept_project(&path, &digest)
}

#[tauri::command]
async fn test_project_roundtrip(state: State<'_, Desktop>, text: String) -> Result<String> {
    let profile = state.test_dir.as_ref().map(|root| root.join(TEST_PROFILE));
    files::project_roundtrip(profile.as_deref(), &text)
}

#[tauri::command]
async fn match_logs(
    window: WebviewWindow,
    state: State<'_, Desktop>,
    entries: Vec<(String, String)>,
) -> Result<usize> {
    state.require_interactive()?;
    let Some(folder) = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("选择存放项目原始日志的目录")
        .pick_folder()
        .await
    else {
        return Ok(0);
    };
    let files = files::collect_logs(folder.path())?;
    state.store()?.match_logs(files, entries)
}

#[tauri::command]
async fn verified_log(
    state: State<'_, Desktop>,
    source: String,
    digest: String,
) -> Result<Option<String>> {
    state.store()?.verified_log(&source, &digest)
}

fn error(e: tauri::Error) -> String {
    e.to_string()
}

#[tauri::command]
fn window_action(window: WebviewWindow, state: State<'_, Desktop>, action: String) -> Result<bool> {
    state.require_interactive()?;
    match action.as_str() {
        "drag" => window.start_dragging(),
        "minimize" => window.minimize(),
        "toggle_maximize" => {
            if window.is_maximized().map_err(error)? {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "toggle_fullscreen" => {
            let next = !window.is_fullscreen().map_err(error)?;
            window.set_fullscreen(next).map_err(error)?;
            return Ok(next);
        }
        "exit_fullscreen" => {
            window.set_fullscreen(false).map_err(error)?;
            return Ok(false);
        }
        "is_fullscreen" => return window.is_fullscreen().map_err(error),
        "is_maximized" => Ok(()),
        "close" => window.close(),
        _ => return Err("不支持的窗口操作".into()),
    }
    .map_err(error)?;
    window.is_maximized().map_err(error)
}

#[tauri::command]
fn close_confirmed(window: WebviewWindow) -> Result<()> {
    if grid::busy() {
        return Err("正在处理电子结构网格，请等待本次转换完成后再关闭。".into());
    }
    window.destroy().map_err(error)
}

#[tauri::command]
fn finish_self_test(
    app: tauri::AppHandle,
    state: State<'_, Desktop>,
    report: serde_json::Value,
) -> Result<()> {
    let root = state.test_dir.as_ref().ok_or("仅限隐藏自测模式")?;
    let output = serde_json::to_vec_pretty(&report).map_err(|e| e.to_string())?;
    let write = fs::File::create_new(root.join("orbnest-self-test.json"))
        .and_then(|mut f| f.write_all(&output));
    let success = report.get("ok").and_then(|v| v.as_bool()) == Some(true) && write.is_ok();
    app.exit(if success { 0 } else { 1 });
    write.map_err(|e| e.to_string())
}

// 若前端模块在启动时已失败，仍可由用户明确确认关闭。
const CLOSE: &str = r#"
    if (typeof window.requestClose === 'function' && typeof window.__orbNestRequestClose === 'function') {
        window.__orbNestRequestClose().catch(console.error)
    } else if (window.confirm('工作台尚未加载完成。确定关闭 OrbNest 吗？')) {
        window.__TAURI__.core.invoke('close_confirmed')
    }
"#;

const TEST_INIT: &str = r#"
    window.__ORBNEST_SELF_TEST__ = true
    window.__ORBNEST_ERRORS__ = []
    window.addEventListener('error', e => window.__ORBNEST_ERRORS__.push(String(e.message || e.target?.src)))
    window.addEventListener('unhandledrejection', e => window.__ORBNEST_ERRORS__.push(String(e.reason)))
    window.addEventListener('securitypolicyviolation', e => window.__ORBNEST_ERRORS__.push(e.violatedDirective + ' ' + e.blockedURI))
    setTimeout(() => window.__TAURI__.core.invoke('finish_self_test',
        { report: {ok:false, timeout:true, errors:window.__ORBNEST_ERRORS__} }), 60000)
"#;

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some("--queue-worker".as_ref()) {
        if native_jobs::run_worker().is_err() {
            std::process::exit(1);
        }
        return;
    }
    tauri::Builder::default()
        .setup(|app| {
            let test_dir = if std::env::args_os().nth(1).as_deref() == Some("--self-test".as_ref())
            {
                Some(std::env::current_dir()?)
            } else {
                None
            };
            let root = match &test_dir {
                Some(path) => path.join(TEST_PROFILE),
                None => native_jobs::profile().map_err(std::io::Error::other)?,
            };
            fs::create_dir_all(&root)?;
            if test_dir.is_none() {
                std::thread::spawn(|| {
                    if let Err(error) = native_jobs::recover() {
                        eprintln!("队列恢复失败 · {error}");
                    }
                });
            }
            app.manage(Desktop {
                store: Mutex::new(Store::new(root.clone())),
                test_dir: test_dir.clone(),
            });
            let config = &app.config().app.windows[0];
            let mut builder = WebviewWindowBuilder::from_config(app, config)?
                .data_directory(root.join("webview"))
                .on_navigation(|url| {
                    url.scheme() == "http"
                        && url.host_str() == Some("tauri.localhost")
                        && url.port().is_none()
                })
                .on_new_window(|_, _| NewWindowResponse::Deny);
            if test_dir.is_some() {
                builder = builder
                    .visible(false)
                    .focused(false)
                    .skip_taskbar(true)
                    .initialization_script(TEST_INIT);
            }
            builder.build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if let Some(view) = window.get_webview_window(window.label()) {
                    let _ = view.eval(CLOSE);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            native_jobs::job_status,
            native_jobs::job_choose,
            native_jobs::job_list,
            native_jobs::job_submit,
            native_jobs::job_cancel,
            native_jobs::job_delete,
            native_jobs::job_delete_many,
            native_jobs::job_read,
            native_jobs::job_log_preview,
            native_jobs::job_restart_preview,
            native_jobs::job_folder,
            open_files,
            save_text,
            save_png,
            grid::choose_grid,
            recent_files,
            forget_recent,
            open_recent,
            accept_project,
            verified_log,
            match_logs,
            window_action,
            close_confirmed,
            test_project_roundtrip,
            finish_self_test
        ])
        .run(tauri::generate_context!())
        .expect("OrbNest 无法启动");
}
