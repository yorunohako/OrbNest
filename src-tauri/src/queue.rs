//! queue.lock 保护快照和交接，worker.lock 仅由实际执行者持有。
//! 始终先拿快照锁，再非阻塞地检查执行权。运行 Gaussian 期间释放快照锁。
use crate::{
    capacity::{self, reservation_mib, Capacity},
    solver::{self, Resources},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, TryLockError},
    io::{ErrorKind, Write},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tempfile::{Builder, NamedTempFile};
use windows_sys::Win32::{
    Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE},
    System::Threading::CREATE_NO_WINDOW,
};

type Result<T> = std::result::Result<T, String>;
const MAX_INPUT: u64 = 64 * 1024 * 1024;
const MAX_BATCH: usize = 128 * 1024 * 1024;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub key: String,
    pub project: String,
    pub step_id: String,
    pub name: String,
    pub input: String,
    pub after: Option<String>,
    pub seed: Option<String>,
    #[serde(default)]
    pub allocation: Option<Resources>,
    #[serde(default)]
    pub manual_allocation: Option<Resources>,
    #[serde(default)]
    pub max_parallel: Option<usize>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub project: String,
    pub step_id: String,
    pub name: String,
    pub status: String,
    pub message: String,
    pub created: u64,
    pub started: Option<u64>,
    pub finished: Option<u64>,
    pub pid: Option<u32>,
    pub after: Option<String>,
    pub seed: Option<String>,
    #[serde(default)]
    pub allocation: Option<Resources>,
    #[serde(default)]
    pub manual_allocation: Option<Resources>,
    #[serde(default)]
    pub max_parallel: Option<usize>,
    #[serde(default)]
    pub resources: Option<Resources>,
    #[serde(skip_deserializing)]
    pub cancel_requested: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct Record {
    job: Job,
    exe: PathBuf,
    digest: String,
    checkpoint_digest: Option<String>,
    #[serde(default)]
    launch: Option<Launch>,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Launch {
    at: u64,
    retry: bool,
}

impl Record {
    fn parents(&self) -> impl Iterator<Item = &String> {
        self.job.after.iter().chain(self.job.seed.iter())
    }
}

impl Job {
    fn finish(&mut self, status: &str, message: &str) {
        self.status = status.into();
        self.message = message.into();
        self.pid = None;
        self.finished = Some(now());
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn error(e: impl std::fmt::Display) -> String {
    format!("本地队列读写失败。{e}")
}

fn check_path(path: &Path, dir: bool) -> Result<u64> {
    let meta = fs::symlink_metadata(path).map_err(error)?;
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (dir && !meta.is_dir())
        || (!dir && !meta.is_file())
    {
        return Err("队列不接受链接或类型不符的文件".into());
    }
    Ok(meta.len())
}

fn valid_id(id: &str) -> bool {
    id.strip_prefix("job-")
        .is_some_and(|s| s.len() == 12 && s.bytes().all(|c| c.is_ascii_alphanumeric()))
}

pub fn job_dir(root: &Path, id: &str) -> Result<PathBuf> {
    Queue::open(root)?.find(id)?;
    checked_dir(root, id)
}

fn checked_dir(root: &Path, id: &str) -> Result<PathBuf> {
    if !valid_id(id) {
        return Err("无效的作业编号".into());
    }
    let dir = root.join(id);
    check_path(&dir, true)?;
    Ok(dir)
}

fn checkpoint(root: &Path, id: &str) -> Result<PathBuf> {
    let path = checked_dir(root, id)?.join("state.chk");
    if check_path(&path, false)? == 0 {
        return Err("来源检查点为空".into());
    }
    Ok(path)
}

fn checkpoint_digest(root: &Path, id: &str) -> Result<String> {
    let path = checkpoint(root, id)?;
    let mut source = File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
        .map_err(error)?;
    let mut digest = Sha256::new();
    if std::io::copy(&mut source, &mut digest).map_err(error)? == 0 {
        return Err("来源检查点为空".into());
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn lock_file(path: PathBuf) -> Result<File> {
    // 持锁时禁止替换锁文件，避免第二个进程锁住另一个文件。
    File::options()
        .read(true)
        .write(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(error)
}

fn spawn_worker() -> Result<()> {
    Command::new(std::env::current_exe().map_err(error)?)
        .arg("--queue-worker")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("无法启动后台队列。{e}"))?;
    Ok(())
}

// 0.2 是数组，0.3 不认识手动预设。旧历史可读，首次提交才升级。
const SCHEMA: u32 = 4;
#[derive(Serialize, Deserialize)]
struct Snapshot<T> {
    schema: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    root: Option<PathBuf>,
    rows: T,
}

struct Queue<'a> {
    root: &'a Path,
    _guard: File,
    rows: Vec<Record>,
    schema: u32,
}

impl<'a> Queue<'a> {
    fn open(root: &'a Path) -> Result<Self> {
        if !root.is_absolute() {
            return Err("队列需要本机绝对路径".into());
        }
        fs::create_dir_all(root).map_err(error)?;
        check_path(root, true)?;
        let guard = lock_file(root.join("queue.lock"))?;
        guard.lock().map_err(error)?;
        let path = root.join("queue.json");
        let mut schema = SCHEMA;
        let mut recorded_root = None;
        let rows: Vec<Record> = if path.try_exists().map_err(error)? {
            check_path(&path, false)?;
            let bytes = fs::read(path).map_err(error)?;
            if bytes.trim_ascii_start().starts_with(b"[") {
                schema = 2;
                serde_json::from_slice(&bytes).map_err(error)?
            } else {
                let snapshot: Snapshot<Vec<Record>> =
                    serde_json::from_slice(&bytes).map_err(error)?;
                if !matches!(snapshot.schema, 3 | SCHEMA) {
                    return Err("队列格式版本不支持，请使用匹配的 OrbNest 版本".into());
                }
                schema = snapshot.schema;
                recorded_root = snapshot.root;
                snapshot.rows
            }
        } else {
            Vec::new()
        };
        let mut ids = HashSet::new();
        if rows
            .iter()
            .any(|row| !valid_id(&row.job.id) || !ids.insert(&row.job.id))
        {
            return Err("队列编号损坏，已停止调度".into());
        }
        // 不同目录的锁互相独立。必须在恢复、唤醒和取消之前核对未完成作业的归属。
        if rows
            .iter()
            .any(|r| matches!(r.job.status.as_str(), "queued" | "running"))
        {
            let original = recorded_root
                .filter(|p| schema == SCHEMA && p.is_absolute())
                .ok_or("未完成队列已暂停，缺少原作业目录记录。请保留队列文件，回到原位置用创建该队列的 OrbNest 版本处理。")?;
            if original != root {
                return Err(format!(
                    r"作业目录已移动或复制，未完成队列已暂停。请从原位置打开 OrbNest（原作业目录为 {}）。如需新建队列，请在 D:\OrbNest 等简短英文路径使用独立目录。已复制的待办任务不会自动恢复。",
                    original.display()
                ));
            }
            solver::local(root).map_err(|e| format!(r"作业目录不可用，未完成队列已暂停。请从原位置打开，或在 D:\OrbNest 等简短英文路径新建独立队列。{e}"))?;
        }
        Ok(Self {
            root,
            _guard: guard,
            rows,
            schema,
        })
    }

    fn save(&self) -> Result<()> {
        let mut tmp = NamedTempFile::new_in(self.root).map_err(error)?;
        let bytes = if self.schema == 2 {
            serde_json::to_vec(&self.rows)
        } else {
            serde_json::to_vec(&Snapshot {
                schema: self.schema,
                root: (self.schema == SCHEMA).then(|| self.root.to_owned()),
                rows: &self.rows,
            })
        }
        .map_err(error)?;
        tmp.write_all(&bytes).map_err(error)?;
        tmp.as_file().sync_all().map_err(error)?;
        tmp.persist(self.root.join("queue.json")).map_err(error)?;
        Ok(())
    }

    fn claim(&self) -> Result<Option<File>> {
        let file = lock_file(self.root.join("worker.lock"))?;
        match file.try_lock() {
            Ok(()) => Ok(Some(file)),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(e)) => Err(error(e)),
        }
    }

    fn wake(&mut self, retry: bool, launch: impl FnOnce() -> Result<()>) -> Result<()> {
        if !self.rows.iter().any(|r| r.job.status == "queued") || self.claim()?.is_none() {
            return Ok(());
        }
        let Some(i) = self.ready().first().copied() else {
            return Ok(());
        };
        let at = now();
        // 给予刚启动的进程 5 秒取得锁。多窗口共享一次自动唤醒机会，
        // 直到至少一项执行完毕，或用户主动重开工作台、提交下一批。
        if retry {
            if let Some(last) = self.rows.iter().find_map(|r| r.launch) {
                if at.checked_sub(last.at).is_some_and(|ms| ms < 5000) {
                    return Ok(());
                }
                if last.retry {
                    self.rows[i].job.message =
                        "后台未能恢复，请重新打开 OrbNest 以继续排队作业".into();
                    return Ok(());
                }
            }
        }
        for r in &mut self.rows {
            r.launch = None;
        }
        self.rows[i].launch = Some(Launch { at, retry });
        if retry {
            // 即便进程创建失败也记住此次重试；普通提交仅在创建成功后提交快照。
            self.save()?;
        }
        launch()
    }

    fn find(&mut self, id: &str) -> Result<&mut Job> {
        self.rows
            .iter_mut()
            .find(|r| r.job.id == id)
            .map(|r| &mut r.job)
            .ok_or_else(|| "找不到该作业".into())
    }

    fn recover(&mut self) -> Result<()> {
        if !self.rows.iter().any(|r| r.job.status == "running") || self.claim()?.is_none() {
            return Ok(());
        }
        for row in &mut self.rows {
            if row.job.status == "running" {
                row.job.finish(
                    "interrupted",
                    "后台进程已退出，未自动重算。请检查原始输出。",
                );
            }
        }
        self.ready();
        self.save()
    }

    // 即使先提交子步骤，也要先传播所有失败，再按入队次序挑选可执行作业。
    fn ready(&mut self) -> Vec<usize> {
        loop {
            let states: HashMap<_, _> = self
                .rows
                .iter()
                .map(|r| (&r.job.id, r.job.status.as_str()))
                .collect();
            let mut blocked = Vec::new();
            let mut ready = Vec::new();
            for (i, row) in self
                .rows
                .iter()
                .enumerate()
                .filter(|(_, r)| r.job.status == "queued")
            {
                if row.parents().all(|id| states.get(id) == Some(&"succeeded")) {
                    ready.push(i);
                } else if row.parents().any(|id| {
                    !matches!(states.get(id), Some(&("succeeded" | "queued" | "running")))
                }) {
                    blocked.push(i);
                }
            }
            if blocked.is_empty() {
                return ready;
            }
            for i in blocked {
                self.rows[i]
                    .job
                    .finish("blocked", "依赖作业未成功，此步骤未运行");
            }
        }
    }
}

pub fn list(root: &Path) -> Result<Vec<Job>> {
    let mut state = Queue::open(root)?;
    state.recover()?;
    jobs(state)
}

pub fn list_active(root: &Path) -> Result<Vec<Job>> {
    active_poll(root, spawn_worker)
}

fn active_poll(root: &Path, launch: impl FnOnce() -> Result<()>) -> Result<Vec<Job>> {
    let mut state = Queue::open(root)?;
    state.recover()?;
    state.wake(true, launch)?;
    jobs(state)
}

fn jobs(state: Queue<'_>) -> Result<Vec<Job>> {
    let root = state.root;
    state
        .rows
        .into_iter()
        .map(|r| {
            let mut job = r.job;
            if job.status == "running" {
                job.cancel_requested = checked_dir(root, &job.id)?
                    .join("cancel.flag")
                    .try_exists()
                    .map_err(error)?;
                if job.cancel_requested {
                    job.message = "已请求取消，等待计算进程退出".into();
                }
            }
            Ok(job)
        })
        .collect()
}

pub fn resume(root: &Path) -> Result<()> {
    let mut state = Queue::open(root)?;
    state.recover()?;
    if state.rows.iter().any(|r| r.job.status == "queued") {
        state.wake(false, spawn_worker)?;
        state.save()?;
    }
    Ok(())
}

pub fn cancel(root: &Path, id: &str) -> Result<()> {
    let mut state = Queue::open(root)?;
    state.recover()?;
    let job = state.find(id)?;
    match job.status.as_str() {
        "queued" => {
            job.finish("cancelled", "已取消，未运行");
            state.ready();
            state.save()
        }
        "running" => match File::create_new(checked_dir(root, id)?.join("cancel.flag")) {
            Ok(_) => Ok(()),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(()),
            Err(e) => Err(error(e)),
        },
        _ => Err("该作业已结束".into()),
    }
}

pub fn submit(root: &Path, exe: &Path, batch: Vec<Draft>) -> Result<Vec<Job>> {
    publish(root, exe, batch, true)
}

/// 仅供隔离自测，在调用方显式运行 worker 前不启动进程。
#[cfg(test)]
pub fn enqueue(root: &Path, exe: &Path, batch: Vec<Draft>) -> Result<Vec<Job>> {
    publish(root, exe, batch, false)
}

fn validate_size(request: Resources, automatic: bool, cap: Capacity) -> Result<()> {
    let max = if automatic { cap.cores } else { cap.logical };
    if request.cores == 0 || request.cores > max {
        return Err(format!("核数应在 1 至 {max} 之间"));
    }
    if automatic && request.memory_bytes < capacity::MIN_JOB_MIB << 20 {
        return Err("自动分配内存每项至少需要 512 MiB".into());
    }
    if request.memory_bytes == 0 || reservation_mib(request.memory_bytes) > cap.memory_mib {
        return Err(format!(
            "单项内存加进程开销不能超过总预算 {} MiB",
            cap.memory_mib
        ));
    }
    Ok(())
}

fn resource_override(
    auto: Option<Resources>,
    manual: Option<Resources>,
) -> Result<Option<Resources>> {
    if auto.is_some() && manual.is_some() {
        return Err("不能同时指定自动分配和手动预设".into());
    }
    Ok(auto.or(manual))
}

fn publish(root: &Path, exe: &Path, batch: Vec<Draft>, wake: bool) -> Result<Vec<Job>> {
    if batch.is_empty()
        || batch.len() > 256
        || batch.iter().map(|d| d.input.len()).sum::<usize>() > MAX_BATCH
    {
        return Err("每批须包含 1 至 256 项，输入合计不超过 128 MiB".into());
    }
    if !exe.is_absolute() {
        return Err("Gaussian 路径必须为绝对路径".into());
    }
    let cap = capacity::detect()?;
    let mut state = Queue::open(root)?;
    if state.schema != SCHEMA && state.claim()?.is_none() {
        return Err("旧版队列仍在运行。请等待后台作业结束后再用新版提交。".into());
    }
    state.recover()?;
    let history: HashMap<_, _> = state.rows.iter().map(|r| (r.job.id.as_str(), r)).collect();
    let mut ids = HashMap::new();
    let mut dirs = Vec::new();
    for d in &batch {
        if [&d.key, &d.project, &d.step_id, &d.name]
            .iter()
            .any(|s| s.trim().is_empty() || s.len() > 4096)
        {
            return Err("作业名称、项目和标识不能为空或超过 4096 字节".into());
        }
        if history.contains_key(d.key.as_str()) || ids.contains_key(&d.key) {
            return Err("本批次含重复或歧义的作业标识".into());
        }
        let dir = Builder::new()
            .prefix("job-")
            .rand_bytes(12)
            .tempdir_in(root)
            .map_err(error)?;
        let id = dir
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        if history.contains_key(id.as_str()) {
            return Err("作业编号已存在".into());
        }
        ids.insert(d.key.clone(), id);
        dirs.push(dir);
    }

    let mut records = Vec::new();
    for (d, dir) in batch.into_iter().zip(&dirs) {
        let after = d
            .after
            .map(|key| ids.get(&key).cloned().ok_or("本批找不到依赖作业"))
            .transpose()?;
        let seed = match d.seed {
            None => None,
            Some(key) if ids.contains_key(&key) => Some(ids[&key].clone()),
            Some(id) => {
                if !history
                    .get(id.as_str())
                    .is_some_and(|r| r.job.status == "succeeded" && r.checkpoint_digest.is_some())
                {
                    return Err("请使用本批任务或已成功且有检查点摘要的历史计算".into());
                }
                checkpoint(root, &id)?;
                Some(id)
            }
        };
        if d.input.len() as u64 > MAX_INPUT {
            return Err("单份输入不能超过 64 MiB".into());
        }
        if d.max_parallel == Some(0) {
            return Err("并行上限必须为正数".into());
        }
        let runtime = resource_override(d.allocation, d.manual_allocation)?
            .map(|allocation| solver::with_resources(&d.input, allocation))
            .transpose()?;
        let input = runtime.as_deref().unwrap_or(&d.input);
        let request = solver::resources(input)?;
        validate_size(request, d.allocation.is_some(), cap)
            .and_then(|_| solver::validate_request(exe, dir.path(), input, seed.is_some()))
            .map_err(|e| format!("{}。{e}", d.name))?;
        let mut file = File::create_new(dir.path().join("source.gjf")).map_err(error)?;
        file.write_all(d.input.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(error)?;
        records.push(Record {
            exe: exe.into(),
            digest: format!("{:x}", Sha256::digest(d.input.as_bytes())),
            checkpoint_digest: None,
            launch: None,
            job: Job {
                id: ids[&d.key].clone(),
                project: d.project,
                step_id: d.step_id,
                name: d.name,
                status: "queued".into(),
                message: if after.is_some()
                    || seed
                        .as_ref()
                        .is_some_and(|id| !history.contains_key(id.as_str()))
                {
                    "等待依赖作业成功".into()
                } else {
                    "等待运行".into()
                },
                created: now(),
                started: None,
                finished: None,
                pid: None,
                after,
                seed,
                allocation: d.allocation,
                manual_allocation: d.manual_allocation,
                max_parallel: d.max_parallel,
                resources: Some(request),
                cancel_requested: false,
            },
        });
    }
    let mut pending: HashSet<_> = records.iter().map(|r| &r.job.id).collect();
    while !pending.is_empty() {
        let before = pending.len();
        for row in &records {
            if row.parents().all(|id| !pending.contains(id)) {
                pending.remove(&row.job.id);
            }
        }
        if pending.len() == before {
            return Err("本批作业存在循环依赖".into());
        }
    }
    let jobs = records.iter().map(|r| r.job.clone()).collect();
    state.rows.extend(records);
    state.schema = SCHEMA;
    if wake {
        state.wake(false, spawn_worker)?;
    }
    state.save()?;
    for dir in dirs {
        let _ = dir.keep();
    }
    Ok(jobs)
}

struct Task<'a> {
    root: &'a Path,
    job: &'a Job,
    dir: PathBuf,
}

impl Task<'_> {
    fn started(&self, pid: u32) -> Result<()> {
        let mut state = Queue::open(self.root)?;
        state.find(&self.job.id)?.pid = Some(pid);
        state.save()
    }

    fn cancelled(&self) -> bool {
        self.dir.join("cancel.flag").exists()
    }
}

pub fn worker(root: &Path, exe: &Path) -> Result<()> {
    drain(root, exe, |task, input, seed| {
        solver::run(
            exe,
            &task.dir,
            input,
            seed,
            |pid| task.started(pid),
            || task.cancelled(),
        )
    })
}

fn drain(
    root: &Path,
    exe: &Path,
    run: impl Fn(&Task, &str, Option<(&Path, &str)>) -> Result<()> + Sync,
) -> Result<()> {
    schedule(root, exe, capacity::detect, run)
}

fn runtime_input(dir: &Path, row: &Record) -> Result<String> {
    let source = dir.join("source.gjf");
    if check_path(&source, false)? > MAX_INPUT {
        return Err("输入文件过大".into());
    }
    let input = fs::read_to_string(source).map_err(error)?;
    if format!("{:x}", Sha256::digest(input.as_bytes())) != row.digest {
        return Err("输入文件已改变，请重新提交".into());
    }
    match resource_override(row.job.allocation, row.job.manual_allocation)? {
        Some(allocation) => solver::with_resources(&input, allocation),
        None => Ok(input),
    }
}

// 计算正常结束与检查点能否继续使用分别记录。大文件摘要不占用队列锁。
type Outcome = Result<Result<String>>;

fn execute(
    root: &Path,
    exe: &Path,
    row: &Record,
    expected: Option<&str>,
    run: &impl Fn(&Task, &str, Option<(&Path, &str)>) -> Result<()>,
) -> Outcome {
    if row.exe != exe {
        return Err("Gaussian 路径与提交时不符，请核对设置并重新提交".into());
    }
    let dir = checked_dir(root, &row.job.id)?;
    let input = runtime_input(&dir, row)?;
    if Some(solver::resources(&input)?) != row.job.resources {
        return Err("运行副本的资源请求与排队记录不符，请重新提交".into());
    }
    let seed = row
        .job
        .seed
        .as_ref()
        .map(|id| checkpoint(root, id))
        .transpose()?;
    let task = Task {
        root,
        job: &row.job,
        dir,
    };
    if task.cancelled() {
        return Err("已取消".into());
    }
    let seed = match seed.as_deref() {
        Some(path) => Some((
            path,
            expected.ok_or("来源检查点缺少原始摘要，不能用于续算")?,
        )),
        None => None,
    };
    run(&task, &input, seed)?;
    Ok(checkpoint_digest(root, &row.job.id))
}

fn finish(state: &mut Queue, id: &str, result: Outcome) -> Result<()> {
    let completed = state
        .rows
        .iter_mut()
        .find(|r| r.job.id == id && r.job.status == "running")
        .ok_or("找不到正在执行的作业")?;
    let job = &mut completed.job;
    match result {
        // Gaussian 已退出而检查点摘要仍在生成时，取消请求仍可能被受理。
        Ok(_)
            if state
                .root
                .join(id)
                .join("cancel.flag")
                .try_exists()
                .map_err(error)? =>
        {
            job.finish(
                "cancelled",
                "计算已结束，收尾时已取消。保留原始输出，依赖步骤不再运行",
            );
        }
        Ok(Ok(digest)) => {
            completed.checkpoint_digest = Some(digest);
            job.finish("succeeded", "Gaussian 正常结束");
        }
        Ok(Err(e)) => job.finish(
            "succeeded",
            &format!("Gaussian 正常结束，检查点无法用于续算。{e}"),
        ),
        Err(e) if e == "已取消" => job.finish("cancelled", &e),
        Err(e) => job.finish("failed", &e),
    }
    for r in &mut state.rows {
        r.launch = None;
    }
    Ok(())
}

struct Budget {
    running: usize,
    limit: usize,
    used_cores: usize,
    core_limit: usize,
    auto_limit: usize,
    memory: u64,
}

impl Budget {
    fn new(rows: &[Record], cap: Capacity) -> Self {
        let mut budget = Self {
            running: 0,
            limit: cap.parallel,
            used_cores: 0,
            core_limit: cap.physical,
            auto_limit: cap.cores,
            memory: cap.memory_mib.min(cap.available_mib),
        };
        for r in rows.iter().filter(|r| r.job.status == "running") {
            budget.running += 1;
            budget.limit = budget.limit.min(r.job.max_parallel.unwrap_or(cap.parallel));
            if let Some(request) = r.job.resources {
                budget.used_cores = budget.used_cores.saturating_add(request.cores);
                if r.job.allocation.is_some() {
                    budget.core_limit = cap.cores;
                }
                // 不能区分在跑项的实际占用和其他程序的占用，保守地保留整份申请。
                budget.memory = budget
                    .memory
                    .saturating_sub(reservation_mib(request.memory_bytes));
            } else {
                budget.limit = 1;
            }
        }
        budget
    }

    fn admit(
        &mut self,
        request: Resources,
        limit: Option<usize>,
        automatic: bool,
    ) -> std::result::Result<(), &'static str> {
        let limit = self.limit.min(limit.unwrap_or(self.limit));
        if self.running >= limit {
            return Err("等待并行名额");
        }
        // 仅手动请求可占满物理核心；若超物理核数，必须独占。自动项无论先后均保留一核。
        let core_limit = if automatic {
            self.auto_limit
        } else {
            self.core_limit
        };
        if self.running > 0 && request.cores > core_limit.saturating_sub(self.used_cores) {
            return Err("等待可用核数");
        }
        let memory = reservation_mib(request.memory_bytes);
        if memory > self.memory {
            return Err("等待可用内存，资源释放后自动继续");
        }
        self.limit = limit;
        self.running += 1;
        self.core_limit = core_limit;
        self.used_cores += request.cores;
        self.memory -= memory;
        Ok(())
    }
}

fn request(root: &Path, row: &mut Record, cap: Capacity) -> Result<Resources> {
    if row.job.max_parallel == Some(0) {
        return Err("无效的并行上限".into());
    }
    let resources = match row.job.resources {
        Some(resources) => resources,
        None => {
            // 0.2 的作业按旧约定独占。首次就绪时从归档原文取得实际用量。
            let dir = checked_dir(root, &row.job.id)?;
            let resources = solver::resources(&runtime_input(&dir, row)?)?;
            row.job.resources = Some(resources);
            row.job.max_parallel = Some(1);
            resources
        }
    };
    validate_size(resources, row.job.allocation.is_some(), cap)?;
    Ok(resources)
}

fn schedule(
    root: &Path,
    exe: &Path,
    detect: impl Fn() -> Result<Capacity>,
    run: impl Fn(&Task, &str, Option<(&Path, &str)>) -> Result<()> + Sync,
) -> Result<()> {
    let mut state = Queue::open(root)?;
    state.recover()?;
    let mut owner = state.claim()?;
    if owner.is_none() {
        return Ok(());
    }
    // 出错时先释放快照锁，让存活线程能登记 PID，再等待线程退出，最后释放执行权。
    thread::scope(|scope| {
        let run = &run;
        let mut state = state;
        let (tx, rx) = mpsc::channel::<(String, Outcome)>();
        let mut completion = None;
        let mut delay = 1;
        loop {
            let mut dirty = false;
            for (id, outcome) in completion.take().into_iter().chain(rx.try_iter()) {
                finish(&mut state, &id, outcome)?;
                dirty = true;
            }
            let ready = state.ready();
            let mut starts = Vec::new();
            let mut running = state.rows.iter().any(|r| r.job.status == "running");
            let capacity = if ready.is_empty() {
                None
            } else {
                match detect() {
                    Ok(cap) => Some(cap),
                    Err(e) => {
                        let reason = format!("等待资源检测。{e}");
                        for &i in &ready {
                            if state.rows[i].job.message != reason {
                                state.rows[i].job.message = reason.clone();
                                dirty = true;
                            }
                        }
                        // 先保存本轮终态。仍有活跃计算时继续收取结果，停止发新作业。
                        if !running {
                            if dirty {
                                state.save()?;
                            }
                            return Err(e);
                        }
                        None
                    }
                }
            };
            if let Some(cap) = capacity {
                let mut budget = Budget::new(&state.rows, cap);
                for i in ready {
                    let row = &mut state.rows[i];
                    dirty |= row.job.resources.is_none();
                    let request = match request(root, row, cap) {
                        Ok(request) => request,
                        Err(e) => {
                            row.job.finish("failed", &e);
                            dirty = true;
                            continue;
                        }
                    };
                    let job = &mut row.job;
                    if let Err(reason) =
                        budget.admit(request, job.max_parallel, job.allocation.is_some())
                    {
                        if job.message != reason {
                            job.message = reason.into();
                            dirty = true;
                        }
                        continue;
                    }
                    job.status = "running".into();
                    job.message = "正在计算".into();
                    job.started = Some(now());
                    let expected = state.rows[i].job.seed.as_ref().and_then(|id| {
                        state
                            .rows
                            .iter()
                            .find(|r| r.job.id == *id && r.job.status == "succeeded")
                            .and_then(|r| r.checkpoint_digest.clone())
                    });
                    starts.push((state.rows[i].clone(), expected));
                    dirty = true;
                }
                running = budget.running > 0;
            }
            if dirty {
                state.ready();
                state.save()?;
            }
            if !running && !state.rows.iter().any(|r| r.job.status == "queued") {
                // 持 queue.lock 交接，后续提交必能唤起下一位执行者。
                drop(owner.take());
                return Ok(());
            }
            drop(state);
            if dirty {
                delay = 1;
            }
            for (row, expected) in starts {
                let send = tx.clone();
                let id = row.job.id.clone();
                let spawned = thread::Builder::new().spawn_scoped(scope, move || {
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        execute(root, exe, &row, expected.as_deref(), run)
                    }))
                    .unwrap_or_else(|_| Err("作业线程意外退出，请核对原始输出".into()));
                    let _ = send.send((row.job.id, result));
                });
                if let Err(e) = spawned {
                    tx.send((id, Err(format!("无法启动作业线程。{e}"))))
                        .map_err(error)?;
                }
            }
            // 完成通知立即唤醒。没有进展时退避，仍能看到新提交或资源恢复。
            match rx.recv_timeout(Duration::from_secs(delay)) {
                Ok(result) => completion = Some(result),
                Err(mpsc::RecvTimeoutError::Timeout) => delay = (delay * 2).min(5),
                Err(e) => return Err(error(e)),
            }
            state = Queue::open(root)?;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    const WATER: &str = "%nprocshared=1\n%mem=256MB\n#p HF/STO-3G SP\n\nwater\n\n0 1\nO 0 0 0\nH 0 0 1\nH 0 1 0\n\n";

    fn draft(key: &str, after: Option<&str>) -> Draft {
        Draft {
            key: key.into(),
            project: "项目".into(),
            step_id: key.into(),
            name: key.into(),
            input: WATER.into(),
            after: after.map(String::from),
            seed: None,
            allocation: None,
            manual_allocation: None,
            max_parallel: None,
        }
    }

    fn setup() -> (TempDir, PathBuf) {
        let root = crate::native_jobs::test_workdir();
        let exe = root.path().join("g16.exe");
        fs::write(&exe, b"fixture only").unwrap();
        (root, exe)
    }

    #[test]
    fn batch_is_all_or_nothing() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let a = draft("a", None);
        let mut bad = draft("b", None);
        bad.input.clear();
        assert!(enqueue(root, &exe, vec![a.clone(), bad]).is_err());
        assert!(enqueue(root, &exe, vec![a.clone(), a.clone()]).is_err());
        assert!(enqueue(
            root,
            &exe,
            vec![draft("b", Some("a")), draft("a", Some("b"))]
        )
        .is_err());
        assert!(enqueue(root, &exe, vec![draft("b", Some("unknown"))]).is_err());
        let mut seed = draft("b", None);
        seed.seed = Some("../outside".into());
        assert!(enqueue(root, &exe, vec![a, seed]).is_err());
        assert!(list(root).unwrap().is_empty());
        assert!(!fs::read_dir(root)
            .unwrap()
            .any(|e| e.unwrap().path().is_dir()));
        assert!(job_dir(root, "..").is_err());
        assert!(job_dir(root, r"C:\").is_err());
    }

    #[test]
    fn concurrent_submissions_and_workers_execute_each_job_once() {
        use std::sync::{Barrier, Mutex};
        let (tmp, exe) = setup();
        let root = tmp.path();
        let start = Barrier::new(8);
        let executions = Mutex::new(Vec::new());
        let launch = |i: usize| {
            start.wait();
            let mut request = draft(&i.to_string(), None);
            request.max_parallel = Some(1);
            enqueue(root, &exe, vec![request]).unwrap();
            drain(root, &exe, |task, _, _| {
                let mut entries = executions.try_lock().expect("concurrent calculations");
                entries.push(task.job.name.clone());
                std::thread::sleep(std::time::Duration::from_millis(2));
                Ok(())
            })
            .unwrap();
        };
        std::thread::scope(|s| {
            for i in 0..8 {
                let run = &launch;
                s.spawn(move || run(i));
            }
        });
        let mut names = executions.into_inner().unwrap();
        names.sort();
        assert_eq!(names, ["0", "1", "2", "3", "4", "5", "6", "7"]);
        assert!(list(root).unwrap().iter().all(|j| j.status == "succeeded"));
    }

    #[test]
    fn dependency_failure_does_not_stop_other_branches() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let a = draft("a", None);
        let b = draft("b", Some("a"));
        let c = draft("c", Some("b"));
        let d = draft("d", None);
        let ids = enqueue(root, &exe, vec![c, b, a, d]).unwrap();
        assert_eq!(ids[0].after.as_ref(), Some(&ids[1].id));
        drain(root, &exe, |task, input, _| {
            assert_eq!(input, WATER);
            match task.job.name.as_str() {
                "a" => Err("expected failure".into()),
                "d" => Ok(()),
                _ => panic!("blocked job ran"),
            }
        })
        .unwrap();
        let rows = list(root).unwrap();
        let statuses: Vec<_> = rows.iter().map(|j| j.status.as_str()).collect();
        assert_eq!(statuses, ["blocked", "blocked", "failed", "succeeded"]);
        assert!(rows.iter().all(|j| j.finished.is_some()));
        assert!(rows[0].started.is_none());
        assert!(cancel(root, &ids[3].id).is_err());
    }

    #[test]
    fn one_owner_can_cancel_append_and_drain_without_restarting() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let jobs = enqueue(root, &exe, vec![draft("a", None), draft("b", None)]).unwrap();
        cancel(root, &jobs[1].id).unwrap();
        drain(root, &exe, |task, _, _| {
            if task.job.name == "c" {
                return Ok(());
            }
            assert_eq!(task.job.name, "a");
            task.started(444)?;
            drain(root, &exe, |_, _, _| panic!("second worker"))?;
            assert_eq!(list(root)?[0].pid, Some(444));
            cancel(root, &jobs[0].id)?;
            assert!(task.cancelled());
            assert!(list(root)?[0].cancel_requested);
            enqueue(root, &exe, vec![draft("c", None)])?;
            Err("已取消".into())
        })
        .unwrap();
        let jobs = list(root).unwrap();
        assert_eq!(jobs[0].status, "cancelled");
        assert_eq!(jobs[1].status, "cancelled");
        assert_eq!(jobs[2].status, "succeeded");
        assert!(jobs.iter().all(|j| j.pid.is_none()));
        drain(root, &exe, |_, _, _| panic!("job ran twice")).unwrap();
    }

    #[test]
    fn abandoned_running_job_is_never_launched_again() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        enqueue(
            root,
            &exe,
            vec![draft("a", None), draft("b", Some("a")), draft("c", None)],
        )
        .unwrap();
        {
            let mut state = Queue::open(root).unwrap();
            state.rows[0].job.status = "running".into();
            state.rows[0].job.pid = Some(123);
            state.save().unwrap();
        }
        drain(root, &exe, |task, _, _| {
            assert_eq!(task.job.name, "c");
            Ok(())
        })
        .unwrap();
        let rows = list(root).unwrap();
        assert_eq!(rows[0].status, "interrupted");
        assert!(rows[0].pid.is_none());
        assert_eq!(rows[1].status, "blocked");
        assert_eq!(rows[2].status, "succeeded");
    }

    #[test]
    fn changed_input_or_executable_is_not_run() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let id = enqueue(root, &exe, vec![draft("a", None)])
            .unwrap()
            .remove(0)
            .id;
        fs::write(job_dir(root, &id).unwrap().join("source.gjf"), "changed").unwrap();
        drain(root, &exe, |_, _, _| panic!("changed input")).unwrap();
        enqueue(root, &exe, vec![draft("b", None)]).unwrap();
        drain(root, &root.join("other").join("g16.exe"), |_, _, _| {
            panic!("changed exe")
        })
        .unwrap();
        assert!(list(root).unwrap().iter().all(|job| job.status == "failed"));
        let rows = list(root).unwrap();
        assert!(rows[0].message.contains("输入文件已改变"));
        assert!(rows[1].message.contains("路径与提交时不符"));
    }

    #[test]
    fn only_registered_jobs_can_be_opened_and_bad_state_is_preserved() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let unregistered = "job-a1b2c3d4e5f6";
        fs::create_dir(root.join(unregistered)).unwrap();
        assert!(job_dir(root, unregistered).is_err());
        fs::write(root.join("queue.json"), b"[broken").unwrap();
        assert!(list(root).is_err());
        assert!(enqueue(root, &exe, vec![draft("x", None)]).is_err());
        assert_eq!(fs::read(root.join("queue.json")).unwrap(), b"[broken");
    }

    fn with_seed(key: &str, source: &str) -> Draft {
        let mut d = draft(key, None);
        d.input = "%oldchk=parent.chk\n%chk=stable.chk\n#p HF/STO-3G Stable=Opt Geom=AllCheck Guess=Read\n\n".into();
        d.seed = Some(source.into());
        d
    }

    #[test]
    fn checkpoint_requires_a_success_and_carries_original_digest() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let jobs = enqueue(
            root,
            &exe,
            vec![with_seed("b", "a"), draft("a", None), with_seed("c", "b")],
        )
        .unwrap();
        let source = job_dir(root, &jobs[1].id).unwrap().join("state.chk");
        let failed = job_dir(root, &jobs[0].id).unwrap().join("state.chk");
        assert!(enqueue(root, &exe, vec![with_seed("retry", &jobs[0].id)]).is_err());
        drain(root, &exe, |task, _, seed| match task.job.name.as_str() {
            "a" => {
                assert!(seed.is_none());
                fs::write(&source, b"upstream").unwrap();
                Ok(())
            }
            "b" => {
                let expected = format!("{:x}", Sha256::digest(b"upstream"));
                assert_eq!(seed, Some((source.as_path(), expected.as_str())));
                fs::write(&failed, b"partial").unwrap();
                Err("failure".into())
            }
            _ => panic!("failed seed used automatically"),
        })
        .unwrap();
        assert_eq!(list(root).unwrap()[2].status, "blocked");
        assert!(enqueue(root, &exe, vec![with_seed("retry", &jobs[0].id)]).is_err());
        let retry = with_seed("retry", &jobs[1].id);
        enqueue(root, &exe, vec![retry.clone()]).unwrap();
        fs::write(&source, b"replaced").unwrap();
        drain(root, &exe, |_, _, seed| {
            let (path, expected) = seed.unwrap();
            assert_eq!(path, source);
            assert_eq!(expected, format!("{:x}", Sha256::digest(b"upstream")));
            assert_ne!(
                expected,
                format!("{:x}", Sha256::digest(fs::read(path).unwrap()))
            );
            Err("检查点已被替换".into())
        })
        .unwrap();
        assert_eq!(list(root).unwrap()[3].status, "failed");
        enqueue(root, &exe, vec![retry.clone()]).unwrap();
        fs::write(&source, b"").unwrap();
        drain(root, &exe, |_, _, _| panic!("empty checkpoint")).unwrap();
        assert_eq!(list(root).unwrap()[4].status, "failed");
        assert!(enqueue(root, &exe, vec![retry]).is_err());
    }

    #[test]
    fn active_poll_recovers_only_ready_jobs_and_bounds_repeated_crashes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (tmp, exe) = setup();
        let root = tmp.path();
        let wakeups = AtomicUsize::new(0);
        let launch = || {
            wakeups.fetch_add(1, Ordering::SeqCst);
            Ok(())
        };
        enqueue(
            root,
            &exe,
            vec![
                draft("dead", None),
                draft("blocked", Some("dead")),
                draft("ready", None),
            ],
        )
        .unwrap();
        {
            let mut state = Queue::open(root).unwrap();
            state.rows[0].job.status = "running".into();
            state.save().unwrap();
        }
        let rows = active_poll(root, launch).unwrap();
        assert_eq!(rows[0].status, "interrupted");
        assert_eq!(rows[1].status, "blocked");
        assert_eq!(rows[2].status, "queued");
        assert_eq!(wakeups.load(Ordering::SeqCst), 1);
        for _ in 0..3 {
            active_poll(root, launch).unwrap();
        }
        assert_eq!(wakeups.load(Ordering::SeqCst), 1);
        drain(root, &exe, |task, _, _| {
            if task.job.name == "ready" {
                enqueue(root, &exe, vec![draft("next", None)])?;
            } else {
                assert_eq!(task.job.name, "next");
            }
            active_poll(root, launch)?;
            Ok(())
        })
        .unwrap();
        active_poll(root, launch).unwrap();
        assert_eq!(wakeups.load(Ordering::SeqCst), 1);
        assert!(list(root).unwrap()[2..]
            .iter()
            .all(|job| job.status == "succeeded"));
    }

    #[test]
    fn retry_is_shared_even_when_process_creation_fails() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        enqueue(root, &exe, vec![draft("a", None)]).unwrap();
        {
            let mut state = Queue::open(root).unwrap();
            state.wake(false, || Ok(())).unwrap();
            state.save().unwrap();
        }
        active_poll(root, || panic!("initial worker still starting")).unwrap();
        let expire = || {
            let mut state = Queue::open(root).unwrap();
            state.rows[0].launch.as_mut().unwrap().at = 0;
            state.save().unwrap();
        };
        expire();
        assert_eq!(
            active_poll(root, || Err("creation failed".into()))
                .err()
                .as_deref(),
            Some("creation failed")
        );
        expire();
        let rows = active_poll(root, || panic!("unbounded retry")).unwrap();
        assert!(rows[0].message.contains("重新打开"));
        assert_eq!(rows[0].status, "queued");
    }

    #[test]
    fn missing_checkpoint_cannot_be_added_to_successful_history_later() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let jobs = enqueue(root, &exe, vec![draft("a", None), with_seed("b", "a")]).unwrap();
        drain(root, &exe, |task, _, _| {
            assert_eq!(task.job.name, "a");
            Ok(())
        })
        .unwrap();
        let rows = list(root).unwrap();
        assert_eq!(rows[0].status, "succeeded");
        assert!(rows[0].message.contains("检查点"));
        assert_eq!(rows[1].status, "failed");
        fs::write(
            job_dir(root, &jobs[0].id).unwrap().join("state.chk"),
            b"added later",
        )
        .unwrap();
        assert!(enqueue(root, &exe, vec![with_seed("retry", &jobs[0].id)]).is_err());
    }

    fn machine(available_mib: u64) -> Capacity {
        Capacity {
            physical: 5,
            logical: 8,
            cores: 4,
            parallel: 4,
            total_mib: 8192,
            free_mib: available_mib + 2048,
            memory_mib: 6144,
            available_mib,
        }
    }

    fn eight_core_machine() -> Capacity {
        Capacity {
            physical: 8,
            logical: 16,
            cores: 7,
            ..machine(4096)
        }
    }

    #[test]
    fn two_explicit_four_core_jobs_use_eight_physical_cores_together() {
        assert_manual_pair(false);
        assert_manual_pair(true);
    }

    fn assert_manual_pair(preset: bool) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (tmp, exe) = setup();
        let root = tmp.path();
        let request = Resources {
            cores: 4,
            memory_bytes: 512 << 20,
        };
        let mut left = draft("left", None);
        if preset {
            left.manual_allocation = Some(request);
        } else {
            left.input = WATER
                .replace("shared=1", "shared=4")
                .replace("256MB", "512MB");
        }
        left.max_parallel = Some(2);
        let mut right = left.clone();
        right.key = "right".into();
        right.name = "right".into();
        let original = left.input.clone();
        let jobs = enqueue(root, &exe, vec![left, right]).unwrap();
        let entered = AtomicUsize::new(0);
        schedule(
            root,
            &exe,
            || Ok(eight_core_machine()),
            |_, input, _| {
                assert_eq!(solver::resources(input)?, request);
                entered.fetch_add(1, Ordering::SeqCst);
                let started = std::time::Instant::now();
                while entered.load(Ordering::SeqCst) < 2 {
                    assert!(started.elapsed().as_secs() < 4, "4+4 did not overlap");
                    thread::sleep(Duration::from_millis(5));
                }
                Ok(())
            },
        )
        .unwrap();
        assert!(list(root).unwrap().iter().all(|j| j.status == "succeeded"));
        for job in jobs {
            assert_eq!(job.resources, Some(request));
            assert_eq!(job.manual_allocation, preset.then_some(request));
            assert_eq!(job.allocation, None);
            let source = job_dir(root, &job.id).unwrap().join("source.gjf");
            assert_eq!(fs::read_to_string(source).unwrap(), original);
        }
    }

    #[test]
    fn automatic_requests_reserve_one_core_in_either_order_and_across_dispatches() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let cap = eight_core_machine();
        let four = Resources {
            cores: 4,
            memory_bytes: 512 << 20,
        };
        let three = Resources { cores: 3, ..four };
        enqueue(root, &exe, vec![draft("active", None)]).unwrap();
        let mut state = Queue::open(root).unwrap();
        state.rows[0].job.status = "running".into();
        state.rows[0].job.resources = Some(four);
        for prior_auto in [false, true] {
            state.rows[0].job.allocation = prior_auto.then_some(four);
            let mut fresh = Budget::new(&[], cap);
            fresh.admit(four, None, prior_auto).unwrap();
            let existing = Budget::new(&state.rows, cap);
            for mut budget in [fresh, existing] {
                assert!(budget.admit(four, None, !prior_auto).is_err());
                budget.admit(three, None, !prior_auto).unwrap();
                assert!(budget
                    .admit(Resources { cores: 1, ..four }, None, false)
                    .is_err());
            }
        }
        let mut budget = Budget::new(&[], cap);
        budget.admit(four, None, true).unwrap();
        assert!(budget.admit(four, None, true).is_err());
        let mut budget = Budget::new(&[], cap);
        budget.admit(four, Some(1), false).unwrap();
        assert!(budget.admit(four, None, false).is_err());
    }

    #[test]
    fn manual_preset_and_automatic_allocation_are_mutually_exclusive() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut item = draft("preset", None);
        item.manual_allocation = Some(Resources {
            cores: 1,
            memory_bytes: 512 << 20,
        });
        item.allocation = item.manual_allocation;
        assert!(enqueue(root, &exe, vec![item]).is_err());
        assert!(list(root).unwrap().is_empty());
    }

    #[test]
    fn schema_three_history_is_preserved_until_a_new_preset_is_submitted() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let id = enqueue(root, &exe, vec![draft("old", None)]).unwrap()[0]
            .id
            .clone();
        let path = root.join("queue.json");
        cancel(root, &id).unwrap();
        let mut snapshot: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        snapshot["schema"] = 3.into();
        snapshot.as_object_mut().unwrap().remove("root");
        snapshot["rows"][0]["job"]
            .as_object_mut()
            .unwrap()
            .remove("manualAllocation");
        fs::write(&path, serde_json::to_vec(&snapshot).unwrap()).unwrap();
        let owner = Queue::open(root).unwrap().claim().unwrap().unwrap();
        let mut item = draft("preset", None);
        item.manual_allocation = Some(Resources {
            cores: 1,
            memory_bytes: 512 << 20,
        });
        assert!(enqueue(root, &exe, vec![item.clone()]).is_err());
        assert!(cancel(root, &id).is_err());
        let read =
            || serde_json::from_slice::<serde_json::Value>(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(read()["schema"], 3);
        drop(owner);
        enqueue(root, &exe, vec![item]).unwrap();
        let latest = read();
        assert_eq!(latest["schema"], 4);
        assert_eq!(latest["rows"][0]["job"]["id"], id);
        assert_eq!(latest["rows"][0]["job"]["status"], "cancelled");
        assert_eq!(
            latest["rows"][1]["job"]["manualAllocation"]["memoryBytes"],
            512 << 20
        );
    }

    #[test]
    fn automatic_allocation_edits_only_runtime_and_prevents_impossible_requests() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut a = draft("a", None);
        a.max_parallel = Some(0);
        assert!(enqueue(root, &exe, vec![a.clone()]).is_err());
        a.max_parallel = Some(1);
        a.allocation = Some(Resources {
            cores: 1,
            memory_bytes: 511 << 20,
        });
        assert!(enqueue(root, &exe, vec![a.clone()]).is_err());
        a.allocation = Some(Resources {
            cores: 1,
            memory_bytes: 512 << 20,
        });
        let jobs = enqueue(root, &exe, vec![a.clone()]).unwrap();
        assert_eq!(jobs[0].resources, a.allocation);
        assert_eq!(
            fs::read_to_string(job_dir(root, &jobs[0].id).unwrap().join("source.gjf")).unwrap(),
            WATER
        );
        schedule(
            root,
            &exe,
            || Ok(machine(1024)),
            |_, input, _| {
                assert_eq!(solver::resources(input)?, a.allocation.unwrap());
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(list(root).unwrap()[0].status, "succeeded");
    }

    #[test]
    fn parallel_slots_share_capacity_but_cancel_and_block_independently() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (tmp, exe) = setup();
        let root = tmp.path();
        let jobs = enqueue(
            root,
            &exe,
            vec![
                draft("a", None),
                draft("b", None),
                draft("c", Some("a")),
                draft("d", Some("b")),
            ],
        )
        .unwrap();
        let entered = AtomicUsize::new(0);
        schedule(
            root,
            &exe,
            || Ok(machine(1024)),
            |task, _, _| {
                if task.job.name == "d" {
                    assert_eq!(list(root)?[1].status, "succeeded");
                    return Ok(());
                }
                assert!(matches!(task.job.name.as_str(), "a" | "b"));
                entered.fetch_add(1, Ordering::SeqCst);
                let start = std::time::Instant::now();
                while entered.load(Ordering::SeqCst) < 2 {
                    assert!(
                        start.elapsed().as_secs() < 4,
                        "independent tasks serialized"
                    );
                    std::thread::sleep(Duration::from_millis(5));
                }
                if task.job.name == "a" {
                    cancel(root, &jobs[0].id)?;
                    assert!(task.cancelled());
                    return Err("已取消".into());
                }
                assert!(!task.cancelled());
                Ok(())
            },
        )
        .unwrap();
        let rows = list(root).unwrap();
        assert_eq!(
            rows.iter().map(|j| j.status.as_str()).collect::<Vec<_>>(),
            ["cancelled", "succeeded", "blocked", "succeeded"]
        );
    }

    #[test]
    fn temporarily_low_memory_does_not_hide_or_block_smaller_ready_jobs() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut large = draft("large", None);
        large.input = WATER.replace("256MB", "768MB");
        enqueue(root, &exe, vec![large, draft("small", None)]).unwrap();
        let available = AtomicU64::new(512);
        schedule(
            root,
            &exe,
            || Ok(machine(available.load(Ordering::SeqCst))),
            |task, _, _| {
                let jobs = list(root)?;
                if task.job.name == "small" {
                    assert_eq!(jobs[0].status, "queued");
                    assert!(jobs[0].message.contains("内存"));
                    available.store(1024, Ordering::SeqCst);
                } else {
                    assert_eq!(jobs[1].status, "succeeded");
                }
                Ok(())
            },
        )
        .unwrap();
        assert!(list(root).unwrap().iter().all(|j| j.status == "succeeded"));
    }

    #[test]
    fn bound_job_without_resource_metadata_is_exclusive_and_its_source_is_preserved() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        enqueue(root, &exe, vec![draft("old", None), draft("new", None)]).unwrap();
        let path = root.join("queue.json");
        let mut json: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        for k in ["allocation", "resources", "maxParallel"] {
            json["rows"][0]["job"].as_object_mut().unwrap().remove(k);
        }
        fs::write(path, serde_json::to_vec(&json).unwrap()).unwrap();
        assert_eq!(list(root).unwrap()[0].resources, None);
        schedule(
            root,
            &exe,
            || Ok(machine(4096)),
            |task, input, _| {
                let rows = list(root)?;
                assert_eq!(rows.iter().filter(|j| j.status == "running").count(), 1);
                if task.job.name == "old" {
                    assert_eq!(task.job.max_parallel, Some(1));
                    assert_eq!(task.job.resources, Some(solver::resources(WATER)?));
                    assert_eq!(input, WATER);
                    assert_eq!(rows[1].status, "queued");
                } else {
                    assert_eq!(rows[0].status, "succeeded");
                }
                Ok(())
            },
        )
        .unwrap();
        assert!(list(root).unwrap().iter().all(|j| j.status == "succeeded"));
    }

    #[test]
    fn memory_reservations_are_respected_after_external_pressure() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        enqueue(root, &exe, vec![draft("a", None)]).unwrap();
        let mut state = Queue::open(root).unwrap();
        state.rows[0].job.status = "running".into();
        state.rows[0].job.resources = Some(Resources {
            cores: 1,
            memory_bytes: 3584 << 20,
        });
        let request = Resources {
            cores: 1,
            memory_bytes: 1792 << 20,
        };
        let mut budget = Budget::new(&state.rows, machine(6144));
        assert!(budget.admit(request, None, false).is_ok());
        let mut budget = Budget::new(&state.rows, machine(2048));
        assert!(budget.admit(request, None, false).is_err());
        state.rows[0].job.status = "succeeded".into();
        let mut budget = Budget::new(&state.rows, machine(2048));
        assert!(budget.admit(request, None, false).is_ok());
    }

    #[test]
    fn limits_apply_across_batches_and_manual_logical_cores_run_alone() {
        let cap = machine(4096);
        let mut budget = Budget::new(&[], cap);
        let normal = solver::resources(WATER).unwrap();
        assert!(budget.admit(normal, None, false).is_ok());
        assert!(budget.admit(normal, Some(1), false).is_err());
        assert!(budget.admit(normal, Some(2), false).is_ok());
        assert!(budget.admit(normal, None, false).is_err());
        let heavy = Resources {
            cores: 7,
            memory_bytes: 512 << 20,
        };
        assert!(validate_size(heavy, false, cap).is_ok());
        assert!(validate_size(heavy, true, cap).is_err());
        assert!(validate_size(Resources { cores: 9, ..heavy }, false, cap).is_err());
        assert!(validate_size(
            Resources {
                memory_bytes: 5889 << 20,
                ..heavy
            },
            false,
            cap
        )
        .is_err());
        let mut budget = Budget::new(&[], cap);
        assert!(budget.admit(heavy, None, false).is_ok());
        assert!(budget.admit(normal, None, false).is_err());
    }

    #[test]
    fn interrupted_parallel_jobs_are_not_retried_and_free_slots_for_independent_jobs() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        enqueue(
            root,
            &exe,
            vec![
                draft("a", None),
                draft("b", None),
                draft("c", Some("b")),
                draft("other", None),
            ],
        )
        .unwrap();
        {
            let mut state = Queue::open(root).unwrap();
            for row in &mut state.rows[..2] {
                row.job.status = "running".into();
                row.job.pid = Some(321);
            }
            state.save().unwrap();
        }
        schedule(
            root,
            &exe,
            || Ok(machine(4096)),
            |task, _, _| {
                assert_eq!(task.job.name, "other");
                Ok(())
            },
        )
        .unwrap();
        let rows = list(root).unwrap();
        assert_eq!(
            rows.iter().map(|j| j.status.as_str()).collect::<Vec<_>>(),
            ["interrupted", "interrupted", "blocked", "succeeded"]
        );
        assert!(rows.iter().all(|j| j.pid.is_none()));
    }

    #[test]
    fn low_memory_wait_rechecks_capacity_and_resumes_without_a_new_submission() {
        use std::cell::Cell;
        let (tmp, exe) = setup();
        let root = tmp.path();
        enqueue(root, &exe, vec![draft("single", None)]).unwrap();
        let calls = Cell::new(0);
        schedule(
            root,
            &exe,
            || {
                calls.set(calls.get() + 1);
                Ok(machine(if calls.get() == 1 { 0 } else { 1024 }))
            },
            |_, _, _| Ok(()),
        )
        .unwrap();
        assert_eq!(calls.get(), 2);
        assert_eq!(list(root).unwrap()[0].status, "succeeded");
    }

    #[test]
    fn capacity_detection_error_does_not_discard_completed_work() {
        use std::cell::Cell;
        let (tmp, exe) = setup();
        let root = tmp.path();
        enqueue(
            root,
            &exe,
            vec![draft("first", None), draft("later", Some("first"))],
        )
        .unwrap();
        let first = Cell::new(true);
        let result = schedule(
            root,
            &exe,
            || {
                if first.replace(false) {
                    Ok(machine(1024))
                } else {
                    Err("capacity unavailable".into())
                }
            },
            |_, _, _| Ok(()),
        );
        assert!(result.is_err());
        let jobs = list(root).unwrap();
        assert_eq!(jobs[0].status, "succeeded");
        assert_eq!(jobs[1].status, "queued");
        assert!(jobs[1].message.contains("capacity unavailable"));
    }

    #[test]
    fn accepted_late_cancel_prevents_dependency_launch() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let rows = enqueue(
            root,
            &exe,
            vec![draft("parent", None), draft("child", Some("parent"))],
        )
        .unwrap();
        schedule(
            root,
            &exe,
            || Ok(machine(1024)),
            |task, _, _| {
                fs::write(task.dir.join("state.chk"), b"completed checkpoint").unwrap();
                cancel(root, &rows[0].id)?;
                Ok(())
            },
        )
        .unwrap();
        let jobs = list(root).unwrap();
        assert_eq!(jobs[0].status, "cancelled");
        assert_eq!(jobs[1].status, "blocked");
        assert!(jobs[1].started.is_none());
        assert!(job_dir(root, &rows[0].id)
            .unwrap()
            .join("state.chk")
            .is_file());
    }

    #[test]
    fn legacy_worker_excludes_new_submissions_and_only_first_new_batch_upgrades() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let path = root.join("queue.json");
        let jobs = enqueue(root, &exe, vec![draft("old", None)]).unwrap();
        schedule(root, &exe, || Ok(machine(4096)), |_, _, _| Ok(())).unwrap();
        let current: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(current["schema"], 4);
        let mut old = current["rows"].clone();
        for key in ["resources", "allocation", "maxParallel"] {
            old[0]["job"].as_object_mut().unwrap().remove(key);
        }
        fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();
        let owner = Queue::open(root).unwrap().claim().unwrap().unwrap();
        assert!(enqueue(root, &exe, vec![draft("new", None)]).is_err());
        active_poll(root, || panic!("legacy worker active")).unwrap();
        resume(root).unwrap();
        assert_eq!(list(root).unwrap().len(), 1);
        assert!(serde_json::from_slice::<Vec<Record>>(&fs::read(&path).unwrap()).is_ok());
        drop(owner);
        enqueue(root, &exe, vec![draft("new", None)]).unwrap();
        let bytes = fs::read(&path).unwrap();
        assert!(serde_json::from_slice::<Vec<Record>>(&bytes).is_err());
        let upgraded: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(upgraded["schema"], 4);
        let after = list(root).unwrap();
        assert_eq!(after.len(), 2);
        assert_eq!(after[0].id, jobs[0].id);
        assert_eq!(after[0].status, "succeeded");
        fs::write(&path, br#"{"schema":5,"rows":[]}"#).unwrap();
        assert!(list(root).is_err());
    }

    #[test]
    fn copied_queue_cannot_start_cancel_or_recover_unfinished_work() {
        for status in ["queued", "running"] {
            let (tmp, exe) = setup();
            let root = tmp.path();
            let id = enqueue(root, &exe, vec![draft("original", None)]).unwrap()[0]
                .id
                .clone();
            if status == "running" {
                let mut state = Queue::open(root).unwrap();
                state.rows[0].job.status = "running".into();
                state.save().unwrap();
            }
            let copy = crate::native_jobs::test_workdir();
            let other = copy.path();
            let bytes = fs::read(root.join("queue.json")).unwrap();
            fs::write(other.join("queue.json"), &bytes).unwrap();
            fs::create_dir(other.join(&id)).unwrap();
            fs::write(other.join(&id).join("source.gjf"), WATER).unwrap();
            let reason = list(other).err().expect("copied work must be paused");
            assert!(reason.contains("移动或复制") && reason.contains("原位置"));
            assert!(active_poll(other, || panic!("copied queue woke a worker")).is_err());
            assert!(drain(other, &exe, |_, _, _| panic!("copied job ran")).is_err());
            assert!(cancel(other, &id).is_err());
            assert!(enqueue(other, &exe, vec![draft("other", None)]).is_err());
            assert!(!other.join(&id).join("cancel.flag").exists());
            assert_eq!(fs::read(other.join("queue.json")).unwrap(), bytes);
            assert_eq!(fs::read(root.join("queue.json")).unwrap(), bytes);
        }
    }

    #[test]
    fn unbound_queues_do_not_recover_or_gain_ownership_by_being_read() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        enqueue(root, &exe, vec![draft("old", None)]).unwrap();
        let path = root.join("queue.json");
        let mut snapshot: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        snapshot.as_object_mut().unwrap().remove("root");
        let rows = &snapshot["rows"];
        for input in [
            snapshot.clone(),
            serde_json::json!({"schema":3,"rows":rows}),
            rows.clone(),
        ] {
            let bytes = serde_json::to_vec(&input).unwrap();
            fs::write(&path, &bytes).unwrap();
            let reason = list(root).err().expect("unbound work must be paused");
            assert!(reason.contains("未完成队列已暂停"));
            assert!(active_poll(root, || panic!("missing binding")).is_err());
            assert_eq!(fs::read(&path).unwrap(), bytes);
        }
        let unsupported = root.join("中文目录");
        fs::create_dir(&unsupported).unwrap();
        snapshot["root"] = serde_json::json!(unsupported);
        let bytes = serde_json::to_vec(&snapshot).unwrap();
        let path = unsupported.join("queue.json");
        fs::write(&path, &bytes).unwrap();
        let reason = active_poll(&unsupported, || panic!("unsupported path"))
            .err()
            .unwrap();
        assert!(reason.contains("作业目录不可用") && reason.contains(r"D:\OrbNest"));
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn completed_copy_remains_readable_and_can_bind_a_new_submission() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let id = enqueue(root, &exe, vec![draft("old", None)]).unwrap()[0]
            .id
            .clone();
        cancel(root, &id).unwrap();
        let copy = crate::native_jobs::test_workdir();
        let path = copy.path().join("queue.json");
        let bytes = fs::read(root.join("queue.json")).unwrap();
        fs::write(&path, &bytes).unwrap();
        assert_eq!(
            active_poll(copy.path(), || panic!("history woke a worker")).unwrap()[0].id,
            id
        );
        assert_eq!(fs::read(&path).unwrap(), bytes);
        enqueue(copy.path(), &exe, vec![draft("new", None)]).unwrap();
        let snapshot: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(snapshot["root"], serde_json::json!(copy.path()));
        let rows = list(copy.path()).unwrap();
        assert_eq!(rows[0].status, "cancelled");
        assert_eq!(rows[1].status, "queued");
        assert_eq!(fs::read(root.join("queue.json")).unwrap(), bytes);
    }
}
