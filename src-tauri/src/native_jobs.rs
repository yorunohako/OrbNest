use crate::{
    files::{Opened, Result},
    queue::{self, Draft, Job},
    Desktop,
};
use rfd::AsyncFileDialog;
use std::{
    env, fs,
    io::Write,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
};
use tauri::{State, WebviewWindow};

const PRODUCT: &str = "app.orbnest.desktop.v1";

fn data_directory(exe: &Path) -> Result<PathBuf> {
    let parent = exe
        .parent()
        .filter(|p| p.is_absolute())
        .ok_or("无法定位 OrbNest 安装目录")?;
    // Even when the 1.0 executable is copied beside an older installation,
    // its settings, WebView profile and queue must stay separate.
    Ok(parent.join("Data-v1"))
}

// 工作目录会随快捷方式和后台启动方式变化，前台和 worker 均从各自的 EXE 定位数据。
pub(crate) fn profile() -> Result<PathBuf> {
    let base = data_directory(&env::current_exe().map_err(|e| e.to_string())?)?;
    match fs::symlink_metadata(&base) {
        Ok(meta) if !meta.is_dir() || meta.file_attributes() & 0x400 != 0 => {
            return Err("OrbNest 的 Data-v1 必须是本地目录，不能指向链接".into());
        }
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
        _ => {}
    }
    Ok(base)
}

fn checked_runs(base: &Path) -> Result<PathBuf> {
    let runs = base.join("runs");
    crate::solver::local(&runs).map_err(|e| {
        format!(r"作业目录不可用，请将 OrbNest 放在 D:\OrbNest 等简短英文路径。{e}")
    })?;
    Ok(runs)
}

// 旧版目录只检查 queue.json 是否存在。Queue::open 会创建锁文件，绝不对旧目录调用。
fn legacy_queue(local: &Path) -> Option<PathBuf> {
    let runs = local.join(PRODUCT).join("runs");
    (local.is_absolute() && runs.join("queue.json").is_file()).then_some(runs)
}

fn previous_runs() -> Option<PathBuf> {
    env::var_os("LOCALAPPDATA").and_then(|local| legacy_queue(Path::new(&local)))
}

fn installation(exe: &Path) -> bool {
    exe.is_absolute()
        && exe
            .file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("g16.exe"))
        && exe.parent().is_some_and(|dir| {
            ["g16.exe", "l1.exe", "l502.exe"].iter().all(|name| {
                fs::symlink_metadata(dir.join(name))
                    .is_ok_and(|m| m.is_file() && m.file_attributes() & 0x400 == 0)
            })
        })
}
fn executable(base: &Path) -> Result<PathBuf> {
    let settings = base.join("gaussian-path.txt");
    if settings.try_exists().map_err(|e| e.to_string())? {
        return fs::read_to_string(settings)
            .map(PathBuf::from)
            .map_err(|e| e.to_string());
    }
    let mut options = Vec::new();
    if let Some(dir) = env::var_os("GAUSS_EXEDIR") {
        options.extend(env::split_paths(&dir).map(|v| v.join("g16.exe")));
    }
    options.extend(
        [
            r"D:\Gaussian16W\g16.exe",
            r"C:\Gaussian16W\g16.exe",
            r"C:\G16W\g16.exe",
            r"D:\G16W\g16.exe",
        ]
        .map(PathBuf::from),
    );
    Ok(options
        .into_iter()
        .find(|p| installation(p))
        .unwrap_or_default())
}
fn root(state: &Desktop) -> Result<PathBuf> {
    if let Some(dir) = state.test_dir.as_ref() {
        return Ok(dir.join(crate::TEST_PROFILE));
    }
    profile()
}
pub(crate) fn checked_exe(base: &Path) -> Result<PathBuf> {
    let exe = executable(base)?;
    if !installation(&exe) {
        return Err("请先选择本机 Gaussian 16 安装目录下的 g16.exe".into());
    }
    Ok(exe)
}
fn settings_lock(base: &Path) -> Result<fs::File> {
    fs::create_dir_all(base).map_err(|e| e.to_string())?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(base.join("gaussian-settings.lock"))
        .map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    Ok(lock)
}

fn confirmed_exe(base: &Path, expected: &Path) -> Result<PathBuf> {
    let exe = checked_exe(base)?;
    if exe != expected {
        return Err("Gaussian 安装位置已改变，请关闭提交窗口并重新核对程序路径".into());
    }
    Ok(exe)
}

pub fn run_worker() -> Result<()> {
    let base = profile()?;
    let dir = base.join("runs");
    if !dir.exists() {
        return Err("尚无可执行的 OrbNest 队列".into());
    }
    // An invalid installation must fail queued rows explicitly instead of leaving them pending.
    let exe = checked_exe(&base).unwrap_or_default();
    queue::worker(&dir, &exe)
}
pub fn recover() -> Result<()> {
    let base = profile()?;
    let dir = base.join("runs");
    if dir.exists() {
        queue::resume(&dir)?;
    }
    Ok(())
}

#[derive(serde::Serialize)]
pub struct Environment {
    capacity: crate::capacity::Capacity,
    exe: PathBuf,
    available: bool,
    root: PathBuf,
    #[serde(rename = "legacyRoot")]
    legacy_root: Option<PathBuf>,
    cores: usize,
}
fn describe(base: &Path, legacy_root: Option<PathBuf>) -> Result<Environment> {
    let exe = executable(base)?;
    let available = installation(&exe);
    Ok(Environment {
        capacity: crate::capacity::detect()?,
        exe,
        available,
        root: base.join("runs"),
        legacy_root,
        cores: std::thread::available_parallelism().map_or(1, usize::from),
    })
}

#[tauri::command]
pub async fn job_status(state: State<'_, Desktop>) -> Result<Environment> {
    let legacy = if state.test_dir.is_none() {
        previous_runs()
    } else {
        None
    };
    describe(&root(&state)?, legacy)
}
#[tauri::command]
pub async fn job_choose(window: WebviewWindow, state: State<'_, Desktop>) -> Result<Environment> {
    state.require_interactive()?;
    let base = profile()?;
    if let Some(choice) = AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("选择 Gaussian 16 的 g16.exe")
        .add_filter("Gaussian 16", &["exe"])
        .pick_file()
        .await
    {
        let file = choice.path();
        if !installation(file) {
            return Err("安装目录不完整，请选择 g16.exe，并核对 l1.exe 和 l502.exe".into());
        }
        let _settings = settings_lock(&base)?;
        if queue::list(&base.join("runs"))?
            .iter()
            .any(|j| matches!(j.status.as_str(), "queued" | "running"))
        {
            return Err("已有计算正在等待或运行，完成后再更改安装位置".into());
        }
        let mut temp = tempfile::NamedTempFile::new_in(&base).map_err(|e| e.to_string())?;
        temp.write_all(file.to_str().ok_or("路径无法识别")?.as_bytes())
            .map_err(|e| e.to_string())?;
        temp.persist(base.join("gaussian-path.txt"))
            .map_err(|e| e.to_string())?;
    }
    describe(&base, previous_runs())
}
#[tauri::command]
pub async fn job_list(state: State<'_, Desktop>) -> Result<Vec<Job>> {
    let dir = root(&state)?.join("runs");
    if state.test_dir.is_some() {
        queue::list(&dir)
    } else {
        queue::list_active(&dir)
    }
}
#[tauri::command]
pub async fn job_submit(
    state: State<'_, Desktop>,
    batch: Vec<Draft>,
    expected_exe: String,
) -> Result<Vec<Job>> {
    state.require_interactive()?;
    let base = profile()?;
    let runs = checked_runs(&base)?;
    let _settings = settings_lock(&base)?;
    let exe = confirmed_exe(&base, Path::new(&expected_exe))?;
    queue::submit(&runs, &exe, batch)
}
#[tauri::command]
pub async fn job_restart_preview(
    state: State<'_, Desktop>,
    id: String,
) -> Result<queue::RestartPreview> {
    let runs = checked_runs(&root(&state)?)?;
    tauri::async_runtime::spawn_blocking(move || queue::restart_preview(&runs, &id))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn job_cancel(state: State<'_, Desktop>, id: String) -> Result<()> {
    state.require_interactive()?;
    queue::cancel(&profile()?.join("runs"), &id)
}
#[tauri::command]
pub async fn job_delete(state: State<'_, Desktop>, id: String, delete_files: bool) -> Result<()> {
    job_delete_many(state, vec![id], delete_files).await
}
#[tauri::command]
pub async fn job_delete_many(
    state: State<'_, Desktop>,
    ids: Vec<String>,
    delete_files: bool,
) -> Result<()> {
    state.require_interactive()?;
    let runs = checked_runs(&profile()?)?;
    tauri::async_runtime::spawn_blocking(move || {
        queue::delete_many(&runs, &ids, delete_files, crate::trash::recycle_job)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn job_read(state: State<'_, Desktop>, id: String, kind: String) -> Result<Opened> {
    let runs = root(&state)?.join("runs");
    let dir = queue::job_dir(&runs, &id)?;
    let (mode, name) = match kind.as_str() {
        "log" => ("log", "output.log"),
        "input" => ("structure", "input.gjf"),
        "source" => ("structure", "source.gjf"),
        _ => return Err("不支持的作业文件".into()),
    };
    // Hold the verified handle without write/delete sharing through the Store read.
    let _source = (kind == "source")
        .then(|| queue::verified_source(&runs, &id))
        .transpose()?;
    let data = state.store()?.open_selected(mode, vec![dir.join(name)])?;
    data.into_iter().next().ok_or("作业文件不可读".into())
}
#[tauri::command]
pub async fn job_log_preview(state: State<'_, Desktop>, id: String) -> Result<Opened> {
    let runs = root(&state)?.join("runs");
    tauri::async_runtime::spawn_blocking(move || {
        let dir = queue::job_dir(&runs, &id)?;
        crate::files::preview_job_log(&dir)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn job_folder(state: State<'_, Desktop>, id: String) -> Result<()> {
    state.require_interactive()?;
    let dir = queue::job_dir(&profile()?.join("runs"), &id)?;
    let explorer =
        PathBuf::from(env::var_os("SystemRoot").ok_or("无法定位系统目录")?).join("explorer.exe");
    Command::new(explorer)
        .arg(dir)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
pub(crate) fn test_workdir() -> tempfile::TempDir {
    let root = env::var_os("ORBNEST_TEST_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir);
    let dir = tempfile::Builder::new()
        .prefix("orb-")
        .tempdir_in(root)
        .expect("set ORBNEST_TEST_ROOT to a writable local directory");
    crate::solver::local(dir.path()).expect("use a short ASCII path for ORBNEST_TEST_ROOT");
    dir
}

#[cfg(test)]
pub(crate) fn test_g16() -> PathBuf {
    let exe = PathBuf::from(env::var_os("ORBNEST_TEST_G16").expect("set ORBNEST_TEST_G16"));
    crate::solver::local(&exe).expect("use a short ASCII path for ORBNEST_TEST_G16");
    assert!(installation(&exe), "ORBNEST_TEST_G16 must point to g16.exe");
    exe
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installation_owns_its_queue_regardless_of_working_directory() {
        assert_eq!(
            data_directory(Path::new(r"D:\OrbNest\OrbNest.exe")).unwrap(),
            Path::new(r"D:\OrbNest\Data-v1")
        );
        assert_eq!(
            data_directory(Path::new(r"E:\工具\测试 副本\OrbNest.exe")).unwrap(),
            Path::new(r"E:\工具\测试 副本\Data-v1")
        );
        assert!(data_directory(Path::new("OrbNest.exe")).is_err());
        let exe = env::current_exe().unwrap();
        assert_eq!(profile().unwrap(), exe.parent().unwrap().join("Data-v1"));
        assert!(checked_runs(Path::new(r"C:\中文目录\Data-v1"))
            .unwrap_err()
            .contains(r"D:\OrbNest"));
    }

    #[test]
    fn v1_beside_old_executable_never_uses_its_settings_cache_or_pending_queue() {
        let sandbox = test_workdir();
        let app = sandbox.path().join("OrbNest");
        let old = app.join("Data");
        let pending = old.join("runs");
        fs::create_dir_all(&pending).unwrap();
        fs::create_dir(old.join("webview")).unwrap();
        fs::write(old.join("gaussian-path.txt"), "old location").unwrap();
        fs::write(pending.join("queue.json"), b"old pending work").unwrap();
        let legacy = sandbox.path().join(r"app.orbnest.desktop\runs");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("queue.json"), b"old profile work").unwrap();
        assert_eq!(legacy_queue(sandbox.path()), None);

        let base = data_directory(&app.join("OrbNest.exe")).unwrap();
        assert_eq!(base, app.join("Data-v1"));
        assert!(!base.join("webview").exists());
        assert!(!base.join("gaussian-path.txt").exists());
        let runs = checked_runs(&base).unwrap();
        assert!(queue::list(&runs).unwrap().is_empty());
        assert!(runs.join("queue.lock").is_file());
        assert_eq!(
            fs::read(old.join("gaussian-path.txt")).unwrap(),
            b"old location"
        );
        assert_eq!(
            fs::read(pending.join("queue.json")).unwrap(),
            b"old pending work"
        );
        assert_eq!(fs::read_dir(pending).unwrap().count(), 1);
        assert_eq!(fs::read_dir(legacy).unwrap().count(), 1);
    }

    #[test]
    fn legacy_queue_is_reported_without_opening_or_updating_it() {
        let temp = tempfile::tempdir().unwrap();
        let old = temp.path().join(PRODUCT).join("runs");
        let base = temp.path().join("OrbNest").join("Data-v1");
        fs::create_dir_all(&old).unwrap();
        assert_eq!(legacy_queue(temp.path()), None);
        fs::write(old.join("queue.json"), "old queue, do not migrate").unwrap();
        let env = describe(&base, legacy_queue(temp.path())).unwrap();
        assert_eq!(env.root, base.join("runs"));
        assert_eq!(env.legacy_root.as_deref(), Some(old.as_path()));
        assert_eq!(
            serde_json::to_value(&env).unwrap()["legacyRoot"],
            old.to_str().unwrap()
        );
        assert!(!base.exists());
        assert_eq!(
            fs::read_to_string(old.join("queue.json")).unwrap(),
            "old queue, do not migrate"
        );
        assert_eq!(fs::read_dir(old).unwrap().count(), 1);
    }

    #[test]
    fn separate_installations_keep_settings_and_queues_separate() {
        let temp = tempfile::tempdir().unwrap();
        let a = data_directory(&temp.path().join(r"A\OrbNest.exe")).unwrap();
        let b = data_directory(&temp.path().join(r"B\OrbNest.exe")).unwrap();
        for root in [&a, &b] {
            fs::create_dir_all(root).unwrap();
            fs::write(
                root.join("gaussian-path.txt"),
                root.join("g16.exe").to_str().unwrap(),
            )
            .unwrap();
            assert_eq!(executable(root).unwrap(), root.join("g16.exe"));
        }
        assert!(queue::list(&a.join("runs")).unwrap().is_empty());
        assert!(!b.join("runs").exists());
        assert_eq!(describe(&b, None).unwrap().root, b.join("runs"));
        assert_eq!(describe(&a, None).unwrap().legacy_root, None);
    }

    #[test]
    fn copied_installation_does_not_inherit_the_original_pending_work() {
        let sandbox = test_workdir();
        let original = data_directory(&sandbox.path().join(r"Original\OrbNest.exe")).unwrap();
        let runs = checked_runs(&original).unwrap();
        let exe = sandbox.path().join("g16.exe");
        fs::write(&exe, b"not an executable").unwrap();
        let deck = "%nprocshared=1\n%mem=256MB\n# hf/sto-3g\n\nTest\n\n0 1\nHe 0 0 0\n\n";
        let mut drafts = integration_batch(&std::array::from_fn(|_| deck.to_owned()));
        let jobs = queue::enqueue(&runs, &exe, vec![drafts.remove(2)]).unwrap();
        let snapshot = fs::read(runs.join("queue.json")).unwrap();
        for install in ["Copy", "中文目录"] {
            let copy = data_directory(&sandbox.path().join(install).join("OrbNest.exe")).unwrap();
            let other = copy.join("runs");
            let job = other.join(&jobs[0].id);
            fs::create_dir_all(&job).unwrap();
            fs::write(other.join("queue.json"), &snapshot).unwrap();
            fs::write(job.join("source.gjf"), deck).unwrap();
            // list 走与恢复、主动轮询和 worker 相同的队列打开检查，但测试不启动后台进程。
            let warning = queue::list(&other).err().expect("副本中的待办必须暂停");
            assert!(warning.contains("目录"), "{warning}");
            assert_eq!(fs::read(other.join("queue.json")).unwrap(), snapshot);
            assert_eq!(fs::read_to_string(job.join("source.gjf")).unwrap(), deck);
            assert!(!job.join("input.gjf").exists());
        }
        assert_eq!(queue::list(&runs).unwrap()[0].status, "queued");
        assert_eq!(fs::read(runs.join("queue.json")).unwrap(), snapshot);
    }

    #[test]
    fn isolation_batch_preserves_original_resources_and_both_workflows() {
        let source = "%nprocshared=1\n%mem=256MB\n# hf/sto-3g\n\nTest\n\n0 1\nHe 0 0 0\n\n";
        let batch = integration_batch(&std::array::from_fn(|_| source.to_owned()));
        assert_eq!(batch.len(), 8);
        for (i, draft) in batch.iter().enumerate() {
            assert_eq!(draft.max_parallel, Some(2));
            assert_eq!(draft.manual_allocation.is_some(), i < 2);
            assert_eq!(draft.allocation.is_some(), i >= 2);
            let request = draft.manual_allocation.or(draft.allocation).unwrap();
            let runtime = crate::solver::with_resources(&draft.input, request).unwrap();
            assert_eq!(crate::solver::resources(&runtime).unwrap(), request);
            assert_eq!(request.cores, if i < 2 { 4 } else { 1 });
            assert_eq!(request.memory_bytes, 512 << 20);
            assert_eq!(draft.input, source);
        }
        assert_eq!(batch[3].after.as_deref(), Some("basis"));
        assert_eq!(batch[5].seed.as_deref(), Some("optfreq"));
    }

    #[test]
    fn refuse_unrelated_executables() {
        assert!(!installation(Path::new("g16.exe")));
        assert!(!installation(&env::current_exe().unwrap()));
        let base = tempfile::tempdir().unwrap();
        fs::write(base.path().join("gaussian-path.txt"), "g16w.exe").unwrap();
        assert!(checked_exe(base.path()).is_err());
    }

    #[test]
    fn require_the_reviewed_installation() {
        let base = tempfile::tempdir().unwrap();
        let lock = settings_lock(base.path()).unwrap();
        let another = fs::File::open(base.path().join("gaussian-settings.lock")).unwrap();
        assert!(another.try_lock().is_err());
        drop(lock);
        another.try_lock().unwrap();
        for name in ["g16.exe", "l1.exe", "l502.exe"] {
            fs::write(base.path().join(name), []).unwrap();
        }
        let exe = base.path().join("g16.exe");
        fs::write(base.path().join("gaussian-path.txt"), exe.to_str().unwrap()).unwrap();
        assert_eq!(confirmed_exe(base.path(), &exe).unwrap(), exe);
        assert!(confirmed_exe(base.path(), &base.path().join("other/g16.exe")).is_err());
    }

    fn integration_batch(decks: &[String; 6]) -> Vec<Draft> {
        use crate::solver::Resources;
        let make = |key: &str, deck: &str, seed: Option<String>, manual: bool| Draft {
            manual_allocation: manual.then_some(Resources {
                cores: 4,
                memory_bytes: 512 << 20,
            }),
            allocation: (!manual).then_some(Resources {
                cores: 1,
                memory_bytes: 512 << 20,
            }),
            max_parallel: Some(2),
            key: key.into(),
            project: "OrbNest isolation".into(),
            project_id: None,
            legacy_project_name: None,
            step_id: key.into(),
            name: key.into(),
            input: deck.into(),
            after: seed.clone(),
            seed_step_id: seed.clone(),
            restart_from: None,
            seed,
        };
        vec![
            make("manual-opt", &decks[2], None, true),
            make("manual-scan", &decks[4], None, true),
            make("basis", &decks[0], None, false),
            make("read", &decks[1], Some("basis".into()), false),
            make("optfreq", &decks[2], None, false),
            make("stable", &decks[3], Some("optfreq".into()), false),
            make("scan", &decks[4], None, false),
            make("nbo", &decks[5], None, false),
        ]
    }

    // 排队时间可能早于实际创建进程。只查本次临时队列中两项手动作业的进程。
    fn simultaneous_manual_pids(rows: &[Job]) -> Option<[u32; 2]> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::{
            Foundation::WAIT_TIMEOUT,
            System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
        };
        let process = |name: &str| {
            let pid = rows
                .iter()
                .find(|j| j.name == name && j.status == "running")?
                .pid?;
            // 仅请求等待权限，非空句柄交给 OwnedHandle 关闭。
            let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
            (!handle.is_null()).then(|| (pid, unsafe { OwnedHandle::from_raw_handle(handle) }))
        };
        let (a, first) = process("manual-opt")?;
        let (b, second) = process("manual-scan")?;
        let running =
            |h: &OwnedHandle| unsafe { WaitForSingleObject(h.as_raw_handle(), 0) == WAIT_TIMEOUT };
        (a != b && running(&first) && running(&second)).then_some([a, b])
    }

    // Explicit local integration only. Never use the regular user's queue as a test target.
    #[test]
    #[ignore = "runs Gaussian jobs with ORBNEST_TEST_G16 and ORBNEST_TEST_BINARY"]
    fn isolated_real_calculation() {
        use std::os::windows::process::CommandExt;
        let binary =
            PathBuf::from(env::var_os("ORBNEST_TEST_BINARY").expect("set ORBNEST_TEST_BINARY"));
        assert!(binary.is_absolute() && binary.is_file());
        let exe = test_g16();
        let sandbox = test_workdir().keep();
        let app = sandbox.join("OrbNest");
        fs::create_dir(&app).unwrap();
        let program = app.join("OrbNest.exe");
        fs::copy(binary, &program).unwrap();
        let base = data_directory(&program).unwrap();
        let dir = checked_runs(&base).unwrap();
        assert_eq!(dir, sandbox.join(r"OrbNest\Data-v1\runs"));
        // The worker reads only the isolated installation's settings.
        fs::create_dir_all(&base).unwrap();
        fs::write(base.join("gaussian-path.txt"), exe.to_str().unwrap()).unwrap();
        assert_eq!(checked_exe(&base).unwrap(), exe);
        println!("isolated job root: {}", dir.display());
        let recipe = "../tests/water-workflow.mjs";
        let generated = Command::new("node").arg(recipe).output().unwrap();
        assert!(generated.status.success());
        let decks: [String; 6] = serde_json::from_slice(&generated.stdout).unwrap();
        let batch = integration_batch(&decks);
        let jobs = queue::enqueue(&dir, &exe, batch.clone()).unwrap();
        let mut child = Command::new(program)
            .arg("--queue-worker")
            .env("LOCALAPPDATA", &sandbox)
            .current_dir(&sandbox)
            .creation_flags(0x08000000)
            .spawn()
            .unwrap();
        let start = std::time::Instant::now();
        let mut overlap = None;
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                assert!(status.success());
                break;
            }
            if start.elapsed().as_secs() > 120 {
                for j in &jobs {
                    let _ = queue::cancel(&dir, &j.id);
                }
                panic!("test over 120s; cancellation requested")
            }
            if overlap.is_none() {
                overlap = simultaneous_manual_pids(&queue::list(&dir).unwrap());
                if let Some(pids) = overlap {
                    println!(
                        "two manual jobs alive after {:?}: {pids:?}",
                        start.elapsed()
                    );
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let results = queue::list(&dir).unwrap();
        assert_eq!(results.len(), jobs.len());
        for j in &results {
            println!(
                "{} {} {} {} {:?}–{:?} pid={:?}",
                j.id, j.name, j.status, j.message, j.started, j.finished, j.pid
            );
        }
        for j in &results {
            assert_eq!(j.status, "succeeded");
            let path = queue::job_dir(&dir, &j.id).unwrap();
            assert!(path.join("scratch").is_dir());
            let input = fs::read_to_string(path.join("input.gjf")).unwrap();
            let original = fs::read_to_string(path.join("source.gjf")).unwrap();
            let draft = batch.iter().find(|d| d.key == j.name).unwrap();
            assert_eq!(original, draft.input);
            assert_eq!(j.manual_allocation, draft.manual_allocation);
            assert_eq!(j.allocation, draft.allocation);
            let expected = draft.manual_allocation.or(draft.allocation).unwrap();
            assert_eq!(j.resources, Some(expected));
            assert_eq!(crate::solver::resources(&input).unwrap(), expected);
            let source = crate::solver::resources(&original).unwrap();
            assert_eq!((source.cores, source.memory_bytes), (1, 256 << 20));
            let log = fs::read_to_string(path.join("output.log")).unwrap();
            if j.name == "scan" {
                assert!(log.matches("SCF Done:").count() >= 2);
            }
            if j.name == "nbo" {
                assert!(log.to_lowercase().contains("wiberg bond index"));
            }
            let energy = log.lines().find(|line| line.contains("SCF Done:")).unwrap();
            println!("{}", energy);
            assert!(path.join("state.chk").metadata().unwrap().len() > 0);
            assert!(log
                .trim_end()
                .lines()
                .last()
                .unwrap()
                .contains("Normal termination of Gaussian 16"));
        }
        let mut peak = 0;
        for job in &results {
            let at = job.started.unwrap();
            let count = results
                .iter()
                .filter(|other| other.started.unwrap() <= at && at < other.finished.unwrap())
                .count();
            peak = peak.max(count);
            if let Some(after) = &job.after {
                let parent = results.iter().find(|p| p.id == *after).unwrap();
                assert!(parent.finished.unwrap() <= at);
            }
        }
        assert_eq!(peak, 2);
        assert!(overlap.is_some(), "未观察到两项手动作业的进程同时运行");
        let job = |name: &str| results.iter().find(|j| j.name == name).unwrap();
        let a = job("manual-opt");
        let b = job("manual-scan");
        assert!(
            a.started.unwrap().max(b.started.unwrap())
                < a.finished.unwrap().min(b.finished.unwrap())
        );
        let file = |key: &str, name: &str| queue::job_dir(&dir, &job(key).id).unwrap().join(name);
        for (from, to) in [("basis", "read"), ("optfreq", "stable")] {
            assert_eq!(
                fs::read(file(from, "state.chk")).unwrap(),
                fs::read(file(to, "seed.chk")).unwrap()
            );
        }
        let checked = Command::new("node")
            .arg(recipe)
            .arg(file("optfreq", "output.log"))
            .arg(file("stable", "output.log"))
            .status()
            .unwrap();
        assert!(checked.success());
    }
}
