//! queue.lock 保护快照和交接，worker.lock 仅由实际执行者持有。
//! 始终先拿快照锁，再非阻塞地检查执行权。运行 Gaussian 期间释放快照锁。
use crate::{
    capacity::{self, reservation_mib, Capacity},
    solver::{self, CheckpointMode, Resources},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, TryLockError},
    io::{ErrorKind, Read, Write},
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
    pub project_id: Option<String>,
    pub legacy_project_name: Option<String>,
    pub step_id: String,
    pub name: String,
    pub input: String,
    pub after: Option<String>,
    pub seed: Option<String>,
    pub seed_step_id: Option<String>,
    pub restart_from: Option<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_project_name: Option<String>,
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
    pub restart_from: Option<String>,
    #[serde(skip_deserializing)]
    pub checkpoint_ready: bool,
    #[serde(default)]
    pub checkpoint_issue: Option<String>,
    #[serde(skip_deserializing)]
    pub restartable: bool,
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
    seal: Option<Seal>,
    #[serde(default)]
    source: Option<Binding>,
    // Removing the submitted restart must not make its source restartable again.
    #[serde(default)]
    restart_consumed: bool,
    #[serde(default)]
    launch: Option<Launch>,
}

// The selected job and step are frozen together when publishing a batch.
// A sibling may have identical chemistry and still be the wrong source.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Binding {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project_id: Option<String>,
    step_id: String,
    digest: String,
}

impl Binding {
    fn matches_project(
        &self,
        source_title: &str,
        title: &str,
        project_id: &Option<String>,
        legacy_name: Option<&str>,
    ) -> bool {
        match (&self.project_id, project_id, legacy_name) {
            (Some(source), Some(target), None) => source == target,
            (None, None, None) => source_title == title,
            (None, Some(_), Some(original)) => source_title == original,
            _ => false,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Seal {
    job: Binding,
    log_digest: String,
    identity: solver::Identity,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartPreview {
    source_id: String,
    method: String,
    input: String,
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

    fn binding(&self) -> Binding {
        Binding {
            id: self.job.id.clone(),
            project_id: self.job.project_id.clone(),
            step_id: self.job.step_id.clone(),
            digest: self.digest.clone(),
        }
    }

    fn sealed(&self) -> bool {
        self.checkpoint_digest.is_some()
            && self.seal.as_ref().is_some_and(|s| s.job == self.binding())
    }

    fn restartable(&self) -> bool {
        !self.restart_consumed
            && self.sealed()
            && self.job.checkpoint_mode() == CheckpointMode::None
            && matches!(
                self.job.status.as_str(),
                "cancelled" | "failed" | "interrupted"
            )
    }

    fn ready_source(&self) -> bool {
        self.job.status == "succeeded" && self.sealed()
    }
}

impl Job {
    fn checkpoint_mode(&self) -> CheckpointMode {
        if self.restart_from.is_some() {
            CheckpointMode::Restart
        } else if self.seed.is_some() {
            CheckpointMode::Inherit
        } else {
            CheckpointMode::None
        }
    }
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

fn valid_project_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn valid_id(id: &str) -> bool {
    id.strip_prefix("job-")
        .is_some_and(|s| s.len() == 12 && s.bytes().all(|c| c.is_ascii_alphanumeric()))
}

pub fn job_dir(root: &Path, id: &str) -> Result<PathBuf> {
    Queue::open(root)?.find(id)?;
    checked_dir(root, id)
}

pub(crate) fn checked_dir(root: &Path, id: &str) -> Result<PathBuf> {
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

fn verified_file(path: &Path, limit: u64) -> Result<File> {
    if check_path(path, false)? > limit {
        return Err("核验文件超出大小限制".into());
    }
    let file = File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
        .map_err(error)?;
    if file.metadata().map_err(error)?.len() > limit {
        return Err("核验文件超出大小限制".into());
    }
    Ok(file)
}

fn digest_file(file: &mut File) -> Result<String> {
    let mut digest = Sha256::new();
    if std::io::copy(file, &mut digest).map_err(error)? == 0 {
        return Err("来源文件为空".into());
    }
    Ok(format!("{:x}", digest.finalize()))
}

pub(crate) fn verified_source(root: &Path, id: &str) -> Result<File> {
    let digest = Queue::open(root)?
        .rows
        .into_iter()
        .find(|r| r.job.id == id)
        .ok_or("找不到该作业")?
        .digest;
    checked_source(root, id, &digest)
}

fn checked_source(root: &Path, id: &str, digest: &str) -> Result<File> {
    let mut file = verified_file(&checked_dir(root, id)?.join("source.gjf"), MAX_INPUT)?;
    if digest_file(&mut file)? != digest {
        return Err("原始输入已改变，不能从该文件重建草稿".into());
    }
    Ok(file)
}

fn checkpoint_digest(root: &Path, id: &str) -> Result<String> {
    let path = checkpoint(root, id)?;
    digest_file(&mut verified_file(&path, u64::MAX)?)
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

// v5 already binds unfinished jobs to their directory. Retain its format
// until a submission upgrades the queue. A v5 writer would discard v6 IDs.
const BOUND_SCHEMA: u32 = 5;
const SCHEMA: u32 = 6;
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
                if !matches!(snapshot.schema, 3 | 4 | BOUND_SCHEMA | SCHEMA) {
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
                .filter(|p| schema >= BOUND_SCHEMA && p.is_absolute())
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

    fn prepare_save(&self) -> Result<NamedTempFile> {
        let mut tmp = NamedTempFile::new_in(self.root).map_err(error)?;
        let bytes = if self.schema == 2 {
            serde_json::to_vec(&self.rows)
        } else {
            serde_json::to_vec(&Snapshot {
                schema: self.schema,
                root: (self.schema >= BOUND_SCHEMA).then(|| self.root.to_owned()),
                rows: &self.rows,
            })
        }
        .map_err(error)?;
        tmp.write_all(&bytes).map_err(error)?;
        tmp.as_file().sync_all().map_err(error)?;
        Ok(tmp)
    }

    fn save(&self) -> Result<()> {
        self.prepare_save()?
            .persist(self.root.join("queue.json"))
            .map_err(error)?;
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
        let (ready, changed) = self.ready();
        if changed && retry {
            self.save()?;
        }
        let Some(i) = ready.first().copied() else {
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

    // Propagate terminal failures before looking at capacity. An order edge
    // needs only process success; inheritance additionally needs a sealed result.
    fn ready(&mut self) -> (Vec<usize>, bool) {
        let mut changed = false;
        loop {
            let states: HashMap<_, _> = self.rows.iter().map(|r| (&r.job.id, r)).collect();
            let mut blocked = Vec::new();
            let mut ready = Vec::new();
            for (i, row) in self
                .rows
                .iter()
                .enumerate()
                .filter(|(_, r)| r.job.status == "queued")
            {
                let waiting = || -> Result<bool> {
                    let mut pending = false;
                    if let Some(id) = &row.job.after {
                        let parent = states.get(id).ok_or("等待的上游作业不存在")?;
                        match parent.job.status.as_str() {
                            "succeeded" => {}
                            "queued" | "running" => pending = true,
                            _ => {
                                return Err(format!(
                                    "等待的作业「{}」未成功，未运行本步",
                                    parent.job.name
                                ))
                            }
                        }
                    }
                    if row.job.seed.is_some() && row.job.restart_from.is_some() {
                        return Err("不能同时继承和续算".into());
                    }
                    if let Some(id) = row.job.seed.as_ref().or(row.job.restart_from.as_ref()) {
                        let source = states.get(id).ok_or("找不到原检查点作业")?;
                        let binding = source.binding();
                        if row.source.as_ref() != Some(&binding)
                            || !binding.matches_project(
                                &source.job.project,
                                &row.job.project,
                                &row.job.project_id,
                                row.job.legacy_project_name.as_deref(),
                            )
                            || source.exe != row.exe
                        {
                            return Err("检查点来源与入队时的项目、步骤或输入不符".into());
                        }
                        if row.job.restart_from.is_some() {
                            if !source.restartable()
                                || row.job.legacy_project_name.is_some()
                                || source.job.step_id != row.job.step_id
                                || row.job.after.is_some()
                            {
                                return Err("原始作业无法续算，请从末态新建草稿".into());
                            }
                        } else if matches!(source.job.status.as_str(), "queued" | "running") {
                            pending = true;
                        } else if !source.ready_source() {
                            let reason = source
                                .job
                                .checkpoint_issue
                                .as_deref()
                                .unwrap_or("作业未成功或缺少检查点核验记录");
                            return Err(format!("不能继承「{}」。{reason}", source.job.name));
                        }
                    } else if row.source.is_some() {
                        return Err("入队时的来源信息已改变".into());
                    }
                    Ok(pending)
                };
                match waiting() {
                    Ok(false) => ready.push(i),
                    Ok(true) => {}
                    Err(reason) => blocked.push((i, reason)),
                }
            }
            if blocked.is_empty() {
                // A corrupted queued cycle cannot become runnable by waiting.
                if ready.is_empty() && !self.rows.iter().any(|r| r.job.status == "running") {
                    for row in self.rows.iter_mut().filter(|r| r.job.status == "queued") {
                        row.job
                            .finish("blocked", "队列依赖形成循环，请核对并重新提交");
                        changed = true;
                    }
                }
                return (ready, changed);
            }
            changed = true;
            for (i, reason) in blocked {
                self.rows[i].job.finish("blocked", &reason);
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
    let used: HashSet<_> = state
        .rows
        .iter()
        .filter_map(|r| r.job.restart_from.clone())
        .collect();
    state
        .rows
        .into_iter()
        .map(|r| {
            let restartable = r.restartable() && !used.contains(&r.job.id);
            let ready = r.ready_source();
            let mut job = r.job;
            job.checkpoint_ready = ready;
            job.restartable = restartable;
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

// Compute the order from the saved graph, not the visible row order. A source
// may be referenced by both an ordering edge and a checkpoint binding.
fn deletion_order(rows: &[Record], positions: &HashMap<&str, usize>) -> Result<Vec<usize>> {
    let mut dependents = vec![0usize; positions.len()];
    let mut parents = vec![Vec::new(); positions.len()];
    let mut found = 0;
    for row in rows {
        let selected = positions.get(row.job.id.as_str());
        if selected.is_some() {
            found += 1;
            if row.job.pid.is_some()
                || !matches!(
                    row.job.status.as_str(),
                    "succeeded" | "failed" | "cancelled" | "interrupted" | "blocked"
                )
            {
                return Err("仅可删除已结束的作业记录，请等待排队或运行中的作业结束".into());
            }
        }
        for parent in row
            .parents()
            .chain(&row.job.restart_from)
            .chain(row.source.iter().map(|s| &s.id))
        {
            let Some(&source) = positions.get(parent.as_str()) else {
                continue;
            };
            let Some(&child) = selected else {
                return Err(format!(
                    "下游作业「{}」（{}）仍在引用所选记录。请先删除下游记录，或在结束后一起选择。",
                    row.job.name, row.job.id
                ));
            };
            dependents[source] += 1;
            parents[child].push(source);
        }
    }
    if found != positions.len() {
        return Err("找不到所选作业记录，请刷新任务中心".into());
    }
    let mut order: Vec<_> = (0..found).filter(|&i| dependents[i] == 0).collect();
    for i in 0..found {
        let &child = order.get(i).ok_or("选中的任务存在循环依赖，已停止删除")?;
        for &parent in &parents[child] {
            dependents[parent] -= 1;
            if dependents[parent] == 0 {
                order.push(parent);
            }
        }
    }
    Ok(order)
}

fn forget_records(rows: &mut Vec<Record>, selected: impl Fn(&str) -> bool) {
    let mut consumed = HashSet::new();
    rows.retain(|r| {
        if !selected(&r.job.id) {
            return true;
        }
        if let Some(parent) = &r.job.restart_from {
            consumed.insert(parent.clone());
        }
        false
    });
    for r in rows {
        if consumed.contains(&r.job.id) {
            r.restart_consumed = true;
        }
    }
}

fn verify_recycle_source(root: &Path, id: &str, digest: &str) -> Result<()> {
    // Drop the read handle before the shell moves the directory.
    checked_source(root, id, digest)
        .map(drop)
        .map_err(|e| format!("无法核实作业目录，已保留文件和记录。可改选仅删除记录。{e}"))
}

// A missing directory can finish an interrupted removal. Never start recycling
// a directory that was missing at preflight, even if it subsequently appears.
fn recycle_plan(state: &Queue, positions: &HashMap<&str, usize>) -> Result<Vec<Option<String>>> {
    let mut digests = vec![None; positions.len()];
    let selected: HashSet<_> = positions.keys().map(|s| s.to_ascii_lowercase()).collect();
    let mut seen = HashSet::new();
    for row in &state.rows {
        let id = row.job.id.as_str();
        let folded = id.to_ascii_lowercase();
        if selected.contains(&folded) && !seen.insert(folded) {
            return Err("作业目录与另一条记录重名，不能回收文件".into());
        }
        let Some(&index) = positions.get(id) else {
            continue;
        };
        let dir = state.root.join(id);
        solver::local(&dir)?;
        match fs::symlink_metadata(&dir) {
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(error(e)),
            Ok(_) => {
                verify_recycle_source(state.root, id, &row.digest)?;
                crate::trash::check_job(state.root, id)?;
                digests[index] = Some(row.digest.clone());
            }
        }
    }
    Ok(digests)
}

/// Keep the queue lock through validation and publication. Never recover,
/// cancel or wake jobs here, even if their owning worker has disappeared.
pub(crate) fn delete_many(
    root: &Path,
    ids: &[String],
    delete_files: bool,
    mut recycle: impl FnMut(&Path, &str) -> Result<()>,
) -> Result<()> {
    let mut done = 0;
    let result: Result<()> = (|| {
        if ids.is_empty() {
            return Err("请先选择要删除的任务记录".into());
        }
        let mut positions = HashMap::new();
        for (i, id) in ids.iter().enumerate() {
            if !valid_id(id) || positions.insert(id.as_str(), i).is_some() {
                return Err("作业编号无效或重复，请刷新任务中心".into());
            }
        }
        let mut state = Queue::open(root)?;
        let order = deletion_order(&state.rows, &positions)?;
        if !delete_files {
            forget_records(&mut state.rows, |id| positions.contains_key(id));
            return state.save();
        }
        let digests = recycle_plan(&state, &positions)?;
        // The shell cannot roll back a group of moves. Publish each completed
        // removal before attempting the next one, downstream jobs first.
        for index in order {
            let id = ids[index].as_str();
            forget_records(&mut state.rows, |key| key == id);
            let next = state.prepare_save()?;
            if let Some(digest) = &digests[index] {
                verify_recycle_source(root, id, digest)?;
                recycle(root, id).map_err(|e| format!("作业 {id} 回收失败。{e}"))?;
            }
            next.persist(root.join("queue.json")).map_err(|e| {
                if digests[index].is_some() {
                    format!(
                        "作业 {id} 的目录已移入回收站，记录仍保留。请从回收站还原目录，或改选仅删除记录重试。{e}"
                    )
                } else {
                    error(e)
                }
            })?;
            done += 1;
        }
        Ok(())
    })();
    result.map_err(|e| {
        if ids.len() > 1 {
            format!("已删除 {done} 条记录，未删除 {} 条。{e}", ids.len() - done)
        } else {
            e
        }
    })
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
        return Err("自动分配内存每项至少需要 512 MB".into());
    }
    if request.memory_bytes == 0 || reservation_mib(request.memory_bytes) > cap.memory_mib {
        return Err(format!(
            "单项内存加进程开销不能超过总预算 {} MB",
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

fn check_original(root: &Path, row: &Record) -> Result<String> {
    let dir = checked_dir(root, &row.job.id)?;
    let input = runtime_input(&dir, row)?;
    let seal = row.seal.as_ref().ok_or("缺少已核验的作业记录")?;
    if !row.sealed() || Some(solver::resources(&input)?) != row.job.resources {
        return Err("原始作业或资源记录已改变".into());
    }
    check_execution_copy(&dir, &input, row.job.checkpoint_mode())?;
    if digest_file(&mut verified_file(&dir.join("output.log"), u64::MAX)?)? != seal.log_digest {
        return Err("原作业日志已改变，请从核实过的结构新建草稿".into());
    }
    let expected = row
        .checkpoint_digest
        .as_deref()
        .ok_or("缺少原始检查点摘要")?;
    if checkpoint_digest(root, &row.job.id)? != expected {
        return Err("原始检查点已改变，请从末态新建草稿".into());
    }
    Ok(input)
}

fn restart_source<'a>(rows: &'a [Record], id: &str) -> Result<&'a Record> {
    if rows
        .iter()
        .any(|r| r.job.restart_from.as_deref() == Some(id))
    {
        return Err("该作业已提交过续算，请在任务中心核对，勿重复提交".into());
    }
    rows.iter()
        .find(|r| r.job.id == id && r.restartable())
        .ok_or("仅能从已停止且有核验记录的常规 Opt 手动续算，请从末态新建草稿".into())
}

pub(crate) fn restart_preview(root: &Path, id: &str) -> Result<RestartPreview> {
    // Hash the original outside the queue lock, keeping unrelated cancellations responsive.
    let row = restart_source(&Queue::open(root)?.rows, id)?.clone();
    let (method, input) = solver::restart_deck(&check_original(root, &row)?)?;
    Ok(RestartPreview {
        source_id: id.to_owned(),
        method,
        input,
    })
}

fn publish(root: &Path, exe: &Path, batch: Vec<Draft>, wake: bool) -> Result<Vec<Job>> {
    if batch.is_empty()
        || batch.len() > 256
        || batch.iter().map(|d| d.input.len()).sum::<usize>() > MAX_BATCH
    {
        return Err("每批须包含 1 至 256 项，输入合计不超过 128 MB".into());
    }
    if !exe.is_absolute() {
        return Err("Gaussian 路径必须为绝对路径".into());
    }
    if let Some(restart) = batch.iter().find(|d| d.restart_from.is_some()) {
        if batch.len() != 1
            || restart.seed.is_some()
            || restart.seed_step_id.is_some()
            || restart.after.is_some()
            || restart.manual_allocation.is_some()
            || restart.allocation.is_some()
        {
            return Err("实验续算须单独确认并沿用原作业资源，不能指定其他依赖".into());
        }
        let preview = restart_preview(root, restart.restart_from.as_deref().unwrap())?;
        if restart.input != preview.input {
            return Err("续算输入已改变，请重新预览".into());
        }
    }
    let cap = capacity::detect()?;
    let mut state = Queue::open(root)?;
    if state.schema != SCHEMA && state.claim()?.is_none() {
        return Err("旧版队列仍在运行。请等待后台作业结束后再用新版提交。".into());
    }
    state.recover()?;
    let history: HashMap<_, _> = state.rows.iter().map(|r| (r.job.id.as_str(), r)).collect();
    let mut ids = HashMap::new();
    let mut bindings = HashMap::new();
    let mut dirs = Vec::new();
    for d in &batch {
        if [&d.key, &d.project, &d.step_id, &d.name]
            .into_iter()
            .chain(&d.legacy_project_name)
            .any(|s| s.trim().is_empty() || s.len() > 4096)
        {
            return Err("作业名称、项目和标识不能为空或超过 4096 字节".into());
        }
        if d.project_id
            .as_deref()
            .is_some_and(|id| !valid_project_id(id))
        {
            return Err("项目标识格式无效，请重新打开项目".into());
        }
        if d.legacy_project_name.is_some()
            && (d.seed_step_id.is_none()
                || !d.seed.as_deref().is_some_and(|id| history.contains_key(id)))
        {
            return Err("使用旧版检查点须明确选择历史任务及来源步骤".into());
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
        let binding = Binding {
            id: id.clone(),
            project_id: d.project_id.clone(),
            step_id: d.step_id.clone(),
            digest: format!("{:x}", Sha256::digest(d.input.as_bytes())),
        };
        bindings.insert(d.key.clone(), (d.project.clone(), binding));
        ids.insert(d.key.clone(), id);
        dirs.push(dir);
    }

    let mut records = Vec::new();
    for (mut d, dir) in batch.into_iter().zip(&dirs) {
        let after = d
            .after
            .map(|key| ids.get(&key).cloned().ok_or("本批找不到依赖作业"))
            .transpose()?;
        let (source, mode) = if let Some(id) = &d.restart_from {
            // Repeat eligibility/uniqueness under queue.lock after the preview hash.
            let original = restart_source(&state.rows, id)?;
            let binding = original.binding();
            if !binding.matches_project(&original.job.project, &d.project, &d.project_id, None)
                || original.job.step_id != d.step_id
                || original.exe != exe
                || Some(solver::resources(&d.input)?) != original.job.resources
            {
                return Err("续算的项目、步骤、程序位置或资源与原作业不一致".into());
            }
            d.max_parallel = original.job.max_parallel;
            d.allocation = original.job.allocation;
            d.manual_allocation = original.job.manual_allocation;
            (Some(binding), CheckpointMode::Restart)
        } else if let Some(key) = &d.seed {
            let (project, binding) = if let Some((project, binding)) = bindings.get(key) {
                (project, binding.clone())
            } else {
                let row = history
                    .get(key.as_str())
                    .filter(|r| r.ready_source() && r.exe == exe)
                    .ok_or("请选择本批作业或本版已核验成功的历史检查点")?;
                checkpoint(root, key)?;
                solver::check_inheritance(&d.input, &row.seal.as_ref().unwrap().identity)?;
                (&row.job.project, row.binding())
            };
            if !binding.matches_project(
                project,
                &d.project,
                &d.project_id,
                d.legacy_project_name.as_deref(),
            ) || d
                .seed_step_id
                .as_ref()
                .is_some_and(|s| s != &binding.step_id)
            {
                return Err("所选检查点与预期项目或来源步骤不一致，请核对分支".into());
            }
            (Some(binding), CheckpointMode::Inherit)
        } else {
            if d.seed_step_id.is_some() {
                return Err("来源步骤缺少对应检查点".into());
            }
            (None, CheckpointMode::None)
        };
        let seed = d.seed.map(|_| source.as_ref().unwrap().id.clone());
        if d.input.len() as u64 > MAX_INPUT {
            return Err("单份输入不能超过 64 MB".into());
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
            .and_then(|_| solver::validate_request(exe, dir.path(), input, mode))
            .map_err(|e| format!("{}。{e}", d.name))?;
        let mut file = File::create_new(dir.path().join("source.gjf")).map_err(error)?;
        file.write_all(d.input.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(error)?;
        records.push(Record {
            exe: exe.into(),
            digest: bindings[&d.key].1.digest.clone(),
            checkpoint_digest: None,
            seal: None,
            source,
            restart_consumed: false,
            launch: None,
            job: Job {
                id: ids[&d.key].clone(),
                project: d.project,
                project_id: d.project_id,
                legacy_project_name: d.legacy_project_name,
                step_id: d.step_id,
                name: d.name,
                status: "queued".into(),
                message: if seed.is_some() {
                    "等待上游成功并核验检查点".into()
                } else if after.is_some() {
                    "等待上游正常结束，将使用本步输入".into()
                } else if d.restart_from.is_some() {
                    "等待使用原始检查点副本续算".into()
                } else {
                    "等待运行".into()
                },
                created: now(),
                started: None,
                finished: None,
                pid: None,
                after,
                seed,
                restart_from: d.restart_from,
                checkpoint_ready: false,
                checkpoint_issue: None,
                restartable: false,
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
        let job = state.find(&self.job.id)?;
        job.pid = Some(pid);
        job.message = "正在计算".into();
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
            seed.map(|(path, digest)| (path, digest, task.job.checkpoint_mode())),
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
    let mut input = String::new();
    verified_file(&source, MAX_INPUT)?
        .read_to_string(&mut input)
        .map_err(error)?;
    if format!("{:x}", Sha256::digest(input.as_bytes())) != row.digest {
        return Err("输入文件已改变，请重新提交".into());
    }
    match resource_override(row.job.allocation, row.job.manual_allocation)? {
        Some(allocation) => solver::with_resources(&input, allocation),
        None => Ok(input),
    }
}

fn check_execution_copy(dir: &Path, input: &str, mode: CheckpointMode) -> Result<()> {
    let expected = solver::execution_copy(dir, input, mode)?;
    let mut actual = String::new();
    verified_file(&dir.join("input.gjf"), 2 * MAX_INPUT + 4096)?
        .read_to_string(&mut actual)
        .map_err(error)?;
    if expected != actual {
        return Err("实际运行输入与原始作业不一致".into());
    }
    Ok(())
}

fn seal_result(
    task: &Task,
    row: &Record,
    input: &str,
    parent: Option<&Record>,
    stopped: bool,
) -> Result<(String, Seal)> {
    let mode = row.job.checkpoint_mode();
    let mut chk = verified_file(&checkpoint(task.root, &row.job.id)?, u64::MAX)?;
    check_execution_copy(&task.dir, input, mode)?;
    let log = verified_file(&task.dir.join("output.log"), u64::MAX)?;
    let (identity, log_digest) = solver::review_log(
        &task.dir,
        &row.exe,
        input,
        log,
        mode,
        parent.and_then(|r| r.seal.as_ref()).map(|s| &s.identity),
        stopped,
    )?;
    let seal = Seal {
        job: row.binding(),
        log_digest,
        identity,
    };
    Ok((digest_file(&mut chk)?, seal))
}

// The process outcome controls ordering. Only a verified receipt can release
// inheritance or enable a manually confirmed restart of a stopped optimization.
enum Completion {
    Blocked(String),
    Ran {
        result: Result<()>,
        receipt: Result<(String, Seal)>,
    },
}
type Outcome = Result<Completion>;

fn checked_parent(root: &Path, row: &Record, input: &str, source: &Record) -> Result<PathBuf> {
    let original = check_original(root, source)?;
    match row.job.checkpoint_mode() {
        CheckpointMode::Restart => {
            if solver::restart_deck(&original)?.1 != input {
                return Err("续算输入与原始任务不符".into());
            }
        }
        CheckpointMode::Inherit => {
            solver::check_inheritance(
                input,
                &source.seal.as_ref().ok_or("上游缺少核验记录")?.identity,
            )?;
        }
        CheckpointMode::None => return Err("独立计算不应指定检查点".into()),
    }
    checkpoint(root, &source.job.id)
}

fn execute(
    root: &Path,
    exe: &Path,
    row: &Record,
    parent: Option<&Record>,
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
    let task = Task {
        root,
        job: &row.job,
        dir,
    };
    if task.cancelled() {
        return Err("已取消".into());
    }
    let path = match parent
        .map(|p| checked_parent(root, row, &input, p))
        .transpose()
    {
        Ok(path) => path,
        Err(e) => {
            return Ok(Completion::Blocked(format!(
                "来源复核失败，未启动计算。{e}"
            )))
        }
    };
    let seed = path
        .as_deref()
        .zip(parent.and_then(|p| p.checkpoint_digest.as_deref()));
    if seed.is_some() != (row.job.checkpoint_mode() != CheckpointMode::None) {
        return Ok(Completion::Blocked(
            "检查点与原作业不对应，未启动计算".into(),
        ));
    }
    if task.cancelled() {
        return Err("已取消".into());
    }
    let result = run(&task, &input, seed);
    let receipt = if result.is_err() && Queue::open(root)?.find(&row.job.id)?.pid.is_none() {
        Err("未确认 Gaussian 已启动，不能使用残留文件续算".into())
    } else {
        seal_result(&task, row, &input, parent, result.is_err())
    };
    Ok(Completion::Ran { result, receipt })
}

fn finish(state: &mut Queue, id: &str, result: Outcome) -> Result<()> {
    let completed = state
        .rows
        .iter_mut()
        .find(|r| r.job.id == id && r.job.status == "running")
        .ok_or("找不到正在执行的作业")?;
    let job = &mut completed.job;
    let cancelled = state
        .root
        .join(id)
        .join("cancel.flag")
        .try_exists()
        .map_err(error)?;
    match result {
        Ok(Completion::Ran { result, receipt }) => {
            match receipt {
                Ok((digest, seal)) if !cancelled || result.is_err() => {
                    completed.checkpoint_digest = Some(digest);
                    completed.seal = Some(seal);
                }
                Ok(_) => job.checkpoint_issue = Some("计算完成后已取消，不能续算".into()),
                Err(e) => job.checkpoint_issue = Some(e),
            }
            match result {
                Ok(()) if cancelled => job.finish(
                    "cancelled",
                    "计算已结束，收尾时已取消。保留原始输出，依赖步骤不再运行",
                ),
                Ok(()) => {
                    let message = job
                        .checkpoint_issue
                        .as_ref()
                        .map(|e| format!("Gaussian 正常结束，检查点不可继承。{e}"));
                    job.finish(
                        "succeeded",
                        message.as_deref().unwrap_or("Gaussian 正常结束"),
                    );
                }
                Err(e) if cancelled || e == "已取消" => {
                    job.finish("cancelled", "已取消，保留原始输出")
                }
                Err(e) => job.finish("failed", &e),
            }
        }
        _ if cancelled => job.finish("cancelled", "已取消，未启动计算"),
        Ok(Completion::Blocked(reason)) => {
            job.started = None;
            job.finish("blocked", &reason);
        }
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
            let (ready, blocked) = state.ready();
            dirty |= blocked;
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
                    job.message = if job.checkpoint_mode() == CheckpointMode::None {
                        "正在计算".into()
                    } else {
                        "正在核对原始文件并准备检查点副本".into()
                    };
                    job.started = Some(now());
                    let parent = state.rows[i]
                        .source
                        .as_ref()
                        .and_then(|b| state.rows.iter().find(|r| r.job.id == b.id).cloned());
                    starts.push((state.rows[i].clone(), parent));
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
            for (row, parent) in starts {
                let send = tx.clone();
                let id = row.job.id.clone();
                let spawned = thread::Builder::new().spawn_scoped(scope, move || {
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        execute(root, exe, &row, parent.as_ref(), run)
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
            project_id: None,
            legacy_project_name: None,
            step_id: key.into(),
            name: key.into(),
            input: WATER.into(),
            after: after.map(String::from),
            seed: None,
            seed_step_id: None,
            restart_from: None,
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

    fn delete(
        root: &Path,
        id: &str,
        delete_files: bool,
        recycle: impl FnMut(&Path, &str) -> Result<()>,
    ) -> Result<()> {
        delete_many(root, &[id.to_owned()], delete_files, recycle)
    }

    #[test]
    fn delete_many_records_checks_the_whole_selection_and_preserves_other_tasks() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut child = with_seed("child", "parent");
        child.after = Some("parent".into());
        let jobs = enqueue(
            root,
            &exe,
            vec![
                child,
                draft("other", None),
                draft("parent", None),
                draft("leaf", Some("child")),
            ],
        )
        .unwrap();
        let [child, other, parent, leaf] = [0, 1, 2, 3].map(|i| jobs[i].id.clone());
        cancel(root, &parent).unwrap();
        let before = fs::read(root.join("queue.json")).unwrap();
        let remove =
            |ids: &[String]| delete_many(root, ids, false, |_, _| panic!("unexpected recycle"));
        for invalid in [
            vec![],
            vec![leaf.clone(), leaf.clone()],
            vec![leaf.clone(), "../other".into()],
            vec![leaf.clone(), "job-MISSING00000".into()],
            vec![leaf.clone(), other.clone()],
        ] {
            assert!(remove(&invalid).is_err());
        }
        let err = remove(&[parent.clone(), child.clone()]).unwrap_err();
        assert!(err.contains(&leaf) && err.contains("已删除 0 条记录，未删除 2 条"));
        assert_eq!(fs::read(root.join("queue.json")).unwrap(), before);
        let batch = [parent, leaf, child];
        remove(&batch).unwrap();
        let rows = list(root).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, other);
        assert_eq!(rows[0].status, "queued");
        for id in &batch {
            assert!(root.join(id).join("source.gjf").is_file());
        }
    }

    #[test]
    fn delete_many_rejects_the_batch_before_recycling_a_single_directory() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let jobs = enqueue(root, &exe, vec![draft("a", None), draft("b", None)]).unwrap();
        let ids = [jobs[0].id.clone(), jobs[1].id.clone()];
        for id in &ids {
            cancel(root, id).unwrap();
        }
        let before = fs::read(root.join("queue.json")).unwrap();
        let refuse = || {
            let err =
                delete_many(root, &ids, true, |_, _| panic!("unexpected recycle")).unwrap_err();
            assert!(err.contains("已删除 0 条记录，未删除 2 条"), "{err}");
            assert_eq!(fs::read(root.join("queue.json")).unwrap(), before);
        };
        let source = root.join(&ids[1]).join("source.gjf");
        fs::write(&source, "changed").unwrap();
        refuse();
        fs::write(&source, WATER).unwrap();
        let extra = root.join(&ids[1]).join("project.orbp");
        fs::write(&extra, "keep").unwrap();
        refuse();
        assert_eq!(fs::read_to_string(extra).unwrap(), "keep");
        assert!(root.join(&ids[0]).is_dir());
    }

    #[test]
    fn delete_many_recycles_children_first_and_stops_on_shell_refusal() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let jobs = enqueue(
            root,
            &exe,
            vec![
                draft("parent", None),
                draft("leaf", Some("child")),
                with_seed("child", "parent"),
            ],
        )
        .unwrap();
        let ids = [0, 1, 2].map(|i| jobs[i].id.clone());
        cancel(root, &ids[0]).unwrap();
        let mut visited = Vec::new();
        let err = delete_many(root, &ids, true, |base, id| {
            visited.push(id.to_owned());
            if id == ids[2] {
                return Err("fixture refusal".into());
            }
            fs::rename(base.join(id), base.join("mock-recycled")).map_err(error)
        })
        .unwrap_err();
        assert!(err.contains("已删除 1 条记录，未删除 2 条"));
        assert!(err.contains("fixture refusal") && err.contains(&ids[2]));
        assert_eq!(visited, [ids[1].clone(), ids[2].clone()]);
        let rows = list(root).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, ids[0]);
        assert_eq!(rows[1].id, ids[2]);
        for row in rows {
            assert!(root.join(row.id).join("source.gjf").is_file());
        }
        assert!(root.join("mock-recycled/source.gjf").is_file());
    }

    #[test]
    fn delete_many_rechecks_a_later_source_after_the_shell_returns() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let jobs = enqueue(root, &exe, vec![draft("a", None), draft("b", None)]).unwrap();
        let ids = [jobs[0].id.clone(), jobs[1].id.clone()];
        for id in &ids {
            cancel(root, id).unwrap();
        }
        let other = root.join(&ids[1]).join("source.gjf");
        let err = delete_many(root, &ids, true, |base, id| {
            assert_eq!(id, ids[0]);
            fs::rename(base.join(id), base.join("mock-recycled")).map_err(error)?;
            fs::write(&other, "new input").map_err(error)
        })
        .unwrap_err();
        assert!(err.contains("已删除 1 条记录，未删除 1 条"), "{err}");
        assert_eq!(fs::read_to_string(other).unwrap(), "new input");
        assert_eq!(list(root).unwrap()[0].id, ids[1]);
    }

    #[test]
    fn delete_record_rechecks_exact_id_status_and_dependencies_under_lock() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut same = draft("other", None);
        same.name = "parent".into();
        let jobs = enqueue(
            root,
            &exe,
            vec![
                draft("parent", None),
                draft("wait", Some("parent")),
                with_seed("inherit", "parent"),
                same,
            ],
        )
        .unwrap();
        let remove = |id: &str| {
            delete(root, id, false, |_, _| {
                panic!("record-only delete touched files")
            })
        };
        let parent = &jobs[0].id;
        let other = &jobs[3].id;
        assert!(remove(parent).is_err());
        assert!(remove("parent").is_err());
        drain(root, &exe, |task, input, _| {
            assert!(remove(&task.job.id).is_err());
            if &task.job.id == parent {
                water_files(task, input, NORMAL)
            } else {
                Ok(())
            }
        })
        .unwrap();
        let denied = remove(parent).unwrap_err();
        assert!(denied.contains("wait") && denied.contains(&jobs[1].id));
        remove(&jobs[1].id).unwrap();
        let denied = remove(parent).unwrap_err();
        assert!(denied.contains("inherit") && denied.contains(&jobs[2].id));
        remove(&jobs[2].id).unwrap();
        let dir = root.join(parent);
        let contents = ["source.gjf", "input.gjf", "output.log", "state.chk"]
            .map(|name| (name, fs::read(dir.join(name)).unwrap()));
        remove(parent).unwrap();
        assert!(remove(parent).is_err());
        let remaining = list(root).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(&remaining[0].id, other);
        assert!(job_dir(root, parent).is_err());
        assert!(enqueue(root, &exe, vec![with_seed("reuse", parent)]).is_err());
        for (name, bytes) in contents {
            assert_eq!(fs::read(dir.join(name)).unwrap(), bytes);
        }
    }

    #[test]
    fn delete_files_keeps_history_on_refusal_and_commits_only_after_recycling() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let id = enqueue(root, &exe, vec![draft("a", None)])
            .unwrap()
            .remove(0)
            .id;
        let queue = root.join("queue.json");
        let dir = root.join(&id);
        let recycled = root.join("mock-recycled");
        let never = |_: &Path, _: &str| -> Result<()> { panic!("unexpected recycle") };
        assert!(delete(root, &id, true, never).is_err());
        cancel(root, &id).unwrap();
        let before = fs::read(&queue).unwrap();
        assert!(delete(root, "../other", true, never).is_err());
        fs::write(dir.join("source.gjf"), "unrelated").unwrap();
        assert!(delete(root, &id, true, never).is_err());
        fs::write(dir.join("source.gjf"), WATER).unwrap();
        assert!(
            delete(root, &id, true, |_, _| Err("fixture refusal".into()))
                .unwrap_err()
                .contains("fixture refusal")
        );
        assert_eq!(fs::read(&queue).unwrap(), before);
        assert!(dir.is_dir());
        delete(root, &id, true, |base, selected| {
            assert_eq!(base, root);
            assert_eq!(selected, id);
            assert_eq!(fs::read(&queue).unwrap(), before);
            fs::rename(base.join(selected), &recycled).map_err(error)
        })
        .unwrap();
        assert!(list(root).unwrap().is_empty());
        assert!(recycled.join("source.gjf").exists());
        assert!(delete(root, &id, true, never).is_err());
    }

    #[test]
    fn delete_missing_directory_can_finish_an_interrupted_removal() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let jobs = enqueue(
            root,
            &exe,
            vec![draft("failed", None), draft("downstream", Some("failed"))],
        )
        .unwrap();
        drain(root, &exe, |_, _, _| Err("mock failure".into())).unwrap();
        let never = |_: &Path, _: &str| -> Result<()> { panic!("unexpected recycle") };
        assert!(delete(root, &jobs[0].id, true, never).is_err());
        delete(root, &jobs[1].id, false, never).unwrap();
        let id = &jobs[0].id;
        // Deny replacement only after the simulated recycle, as a competing
        // reader can do on Windows. The persisted record must remain intact.
        let mut reader = None;
        let result = delete(root, id, true, |base, selected| {
            fs::rename(base.join(selected), base.join("mock-recycled")).map_err(error)?;
            reader = Some(
                File::options()
                    .read(true)
                    .share_mode(FILE_SHARE_READ)
                    .open(base.join("queue.json"))
                    .map_err(error)?,
            );
            Ok(())
        });
        drop(reader);
        assert!(result.unwrap_err().contains("回收站"));
        assert_eq!(list(root).unwrap()[0].id, *id);
        delete(root, id, true, never).unwrap();
        assert!(list(root).unwrap().is_empty());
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
        let submitted = enqueue(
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
        let remove = |id: &str| delete(root, id, false, |_, _| panic!("unexpected recycle"));
        let before = fs::read(root.join("queue.json")).unwrap();
        assert!(remove(&submitted[0].id).is_err());
        assert_eq!(fs::read(root.join("queue.json")).unwrap(), before);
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
        remove(&rows[1].id).unwrap();
        remove(&rows[0].id).unwrap();
        assert_eq!(list(root).unwrap()[0].id, rows[2].id);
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

    // No process or Gaussian installation is involved. Reproduce the archived runtime
    // deck, log and opaque checkpoint left by one isolated water calculation.
    fn water_files(task: &Task, input: &str, end: &str) -> Result<()> {
        let dir = &task.dir;
        let mode = task.job.checkpoint_mode();
        let deck = solver::execution_copy(dir, input, mode)?;
        fs::write(dir.join("input.gjf"), deck).map_err(error)?;
        let route = input.lines().find(|s| s.starts_with('#')).unwrap();
        let log = format!(
            " %chk={}\n {route}\n -----------\n Charge = 0 Multiplicity = 1\n NAtoms= 3\n\
             Standard orientation:\n --------\n Center Atomic Atomic Coordinates (Angstroms)\n\
             Number Number Type X Y Z\n --------\n 1 8 0 0.0 0.0 0.0\n 2 1 0 0.0 0.0 1.0\n\
             3 1 0 0.0 1.0 0.0\n --------\n SCF Done: E(RHF) = -74.0 A.U.\n {end}\n",
            dir.join("state.chk").display()
        );
        fs::write(dir.join("output.log"), log).map_err(error)?;
        fs::write(dir.join("state.chk"), b"upstream").map_err(error)
    }
    const NORMAL: &str = "Normal termination of Gaussian 16";
    const PROJECT_ID: &str = "74a25b43-ce62-4907-b383-b2da224ea68b";
    const COPY_ID: &str = "badbab44-7182-4127-a641-db344fbee632";

    #[test]
    fn checkpoint_identity_survives_rename_and_excludes_same_title_copies() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut parent = draft("parent", None);
        parent.project_id = Some("bad-project-id".into());
        assert!(enqueue(root, &exe, vec![parent.clone()]).is_err());
        parent.project_id = Some(PROJECT_ID.into());
        let mut child = with_seed("child", "parent");
        child.seed_step_id = Some("parent".into());
        child.project_id = Some(COPY_ID.into());
        assert!(enqueue(root, &exe, vec![parent.clone(), child.clone()]).is_err());
        let id = enqueue(root, &exe, vec![parent]).unwrap().remove(0).id;
        drain(root, &exe, |task, input, _| {
            water_files(task, input, NORMAL)
        })
        .unwrap();
        let published = list(root).unwrap().remove(0);
        assert_eq!(published.project_id.as_deref(), Some(PROJECT_ID));
        assert!(published.checkpoint_ready);
        child.seed = Some(id);
        assert!(enqueue(root, &exe, vec![child.clone()]).is_err());
        child.project_id = None;
        assert!(enqueue(root, &exe, vec![child.clone()]).is_err());
        child.project_id = Some(PROJECT_ID.into());
        child.project = "已更名".into();
        enqueue(root, &exe, vec![child.clone()]).unwrap();
        drain(root, &exe, |task, input, seed| {
            assert!(seed.is_some());
            water_files(
                task,
                input,
                &format!("The wavefunction is stable.\n {NORMAL}"),
            )
        })
        .unwrap();
        assert_eq!(list(root).unwrap()[1].status, "succeeded");
        enqueue(root, &exe, vec![child]).unwrap();
        {
            let mut queue = Queue::open(root).unwrap();
            queue.rows[0].job.project_id = Some(COPY_ID.into());
            queue.save().unwrap();
        }
        drain(root, &exe, |_, _, _| panic!("changed project was used")).unwrap();
        let jobs = list(root).unwrap();
        assert!(!jobs[0].checkpoint_ready);
        assert_eq!(jobs[2].status, "blocked");
    }

    #[test]
    fn v5_work_stays_bound_until_a_new_submission_and_legacy_selection_is_explicit() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let path = root.join("queue.json");
        let id = enqueue(root, &exe, vec![draft("old", None)])
            .unwrap()
            .remove(0)
            .id;
        let read =
            || serde_json::from_slice::<serde_json::Value>(&fs::read(&path).unwrap()).unwrap();
        let mut snapshot = read();
        snapshot["schema"] = 5.into();
        fs::write(&path, serde_json::to_vec(&snapshot).unwrap()).unwrap();
        let owner = Queue::open(root).unwrap().claim().unwrap().unwrap();
        let mut child = with_seed("child", &id);
        child.project_id = Some(PROJECT_ID.into());
        let mut new_job = draft("new", None);
        new_job.project_id = child.project_id.clone();
        assert!(enqueue(root, &exe, vec![new_job]).is_err());
        assert_eq!(list(root).unwrap()[0].status, "queued");
        assert_eq!(read(), snapshot);
        drop(owner);
        drain(root, &exe, |task, input, _| {
            water_files(task, input, NORMAL)
        })
        .unwrap();
        let completed = read();
        assert_eq!(completed["schema"], 5);
        assert_eq!(completed["root"], snapshot["root"]);
        assert!(list(root).unwrap()[0].checkpoint_ready);
        assert!(enqueue(root, &exe, vec![child.clone()]).is_err());
        child.legacy_project_name = Some("项目".into());
        assert!(enqueue(root, &exe, vec![child.clone()]).is_err());
        child.seed_step_id = Some("sibling".into());
        assert!(enqueue(root, &exe, vec![child.clone()]).is_err());
        child.seed_step_id = Some("old".into());
        child.legacy_project_name = Some("同名副本".into());
        assert!(enqueue(root, &exe, vec![child.clone()]).is_err());
        assert_eq!(read(), completed);
        child.legacy_project_name = Some("项目".into());
        child.project = "迁移后改名".into();
        enqueue(root, &exe, vec![child]).unwrap();
        assert_eq!(read()["schema"], SCHEMA);
        drain(root, &exe, |task, input, seed| {
            assert!(seed.is_some());
            water_files(
                task,
                input,
                &format!("The wavefunction is stable.\n {NORMAL}"),
            )
        })
        .unwrap();
        let jobs = list(root).unwrap();
        assert_eq!(jobs[1].status, "succeeded");
        assert_eq!(jobs[1].project_id.as_deref(), Some(PROJECT_ID));
        assert_eq!(jobs[1].legacy_project_name.as_deref(), Some("项目"));
        assert_eq!(jobs[0].project_id, None);
    }

    #[test]
    fn large_log_is_reviewed_and_sealed_through_the_last_byte() {
        use std::io::{Seek, SeekFrom};
        let (tmp, exe) = setup();
        let root = tmp.path();
        enqueue(root, &exe, vec![draft("water", None)]).unwrap();
        let tail = format!(" NAtoms= 3\r\n {NORMAL}\r\n");
        drain(root, &exe, |task, input, _| {
            water_files(task, input, "")?;
            let mut log = File::options()
                .append(true)
                .open(task.dir.join("output.log"))
                .unwrap();
            let block = ("x".repeat(1022) + "\r\n").repeat(64);
            for _ in 0..1024 {
                log.write_all(block.as_bytes()).unwrap();
            }
            log.write_all(tail.as_bytes()).unwrap();
            assert!(log.metadata().unwrap().len() > MAX_INPUT);
            Ok(())
        })
        .unwrap();
        let row = Queue::open(root).unwrap().rows.remove(0);
        assert!(row.sealed(), "{:?}", row.job.checkpoint_issue);
        let input = check_original(root, &row).unwrap();
        let task = Task {
            root,
            job: &row.job,
            dir: root.join(&row.job.id),
        };
        // Keep length and the normal termination marker intact, but contradict the
        // submitted geometry after the old file-size limit.
        let mut log = File::options()
            .write(true)
            .open(task.dir.join("output.log"))
            .unwrap();
        log.seek(SeekFrom::End(-(tail.len() as i64))).unwrap();
        log.write_all(tail.replace("NAtoms= 3", "NAtoms= 4").as_bytes())
            .unwrap();
        drop(log);
        assert!(check_original(root, &row)
            .unwrap_err()
            .contains("日志已改变"));
        let issue = seal_result(&task, &row, &input, None, false).err().unwrap();
        assert!(issue.contains("原子数"), "{issue}");
    }

    #[test]
    fn windows_opt_freq_releases_stability_only_after_the_verified_second_step() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut parent = draft("opt", None);
        parent.input = WATER.replace(" SP", " Opt Freq");
        let mut child = with_seed("stable", "opt");
        child.after = Some("opt".into());
        enqueue(root, &exe, vec![parent, child]).unwrap();
        drain(root, &exe, |task, input, seed| {
            if task.job.name == "opt" {
                assert!(seed.is_none());
                water_files(task, input, &format!("Optimization completed.\n {NORMAL}"))?;
                let path = task.dir.join("output.log");
                let first = fs::read_to_string(&path).unwrap();
                let (_, geometry) = first.split_once(" Charge =").unwrap();
                let (geometry, _) = geometry.split_once(" Optimization completed.").unwrap();
                let log = format!(
                    "{first} (Enter {})\n Link1:  Proceeding to internal job step number  2.\n \
                     #P Geom=AllCheck Guess=TCheck SCRF=Check GenChk RHF/STO-3G Freq\n \
                     -----------\n Charge ={geometry} Frequencies -- 200 500 3000\n {NORMAL}\n",
                    exe.with_file_name("l1.exe").display()
                );
                fs::write(path, log.replace('\n', "\r\n")).map_err(error)
            } else {
                assert_eq!(fs::read(seed.unwrap().0).unwrap(), b"upstream");
                water_files(
                    task,
                    input,
                    &format!("The wavefunction is stable.\n {NORMAL}"),
                )
            }
        })
        .unwrap();
        let jobs = list(root).unwrap();
        for job in jobs {
            assert_eq!(job.status, "succeeded", "{}", job.message);
            assert!(job.checkpoint_ready, "{:?}", job.checkpoint_issue);
        }
    }

    #[test]
    fn order_only_uses_own_deck_even_when_unconverged_source_blocks_inheritance() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut opt = draft("opt", None);
        opt.input = WATER.replace(" SP", " Opt");
        let order = draft("order", Some("opt"));
        let seed = with_seed("seed", "opt");
        let dependent = draft("next", Some("seed"));
        enqueue(root, &exe, vec![opt, order, seed, dependent]).unwrap();
        drain(root, &exe, |task, input, seed| {
            assert!(seed.is_none());
            match task.job.name.as_str() {
                "opt" => water_files(task, input, &format!("Optimization stopped.\n {NORMAL}")),
                "order" => {
                    assert_eq!(input, WATER);
                    Ok(())
                }
                _ => panic!("unverified checkpoint was used"),
            }
        })
        .unwrap();
        let jobs = list(root).unwrap();
        assert_eq!(
            jobs.iter().map(|j| j.status.as_str()).collect::<Vec<_>>(),
            ["succeeded", "succeeded", "blocked", "blocked"]
        );
        assert!(jobs[2].message.contains("收敛"));
        assert!(jobs[2].started.is_none());
        assert!(verified_source(root, &jobs[2].id).is_ok());
        fs::write(root.join(&jobs[2].id).join("source.gjf"), WATER).unwrap();
        assert!(verified_source(root, &jobs[2].id).is_err());
    }

    #[test]
    fn minimum_and_transition_state_require_different_complete_spectra() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut drafts = vec![];
        for (name, opt) in [
            ("minimum", "Opt"),
            ("saddle", "Opt=TS"),
            ("bad-min", "Opt"),
            ("bad-ts", "Opt=(TS,CalcFC)"),
            ("short", "Opt"),
            ("wrong", "Opt"),
        ] {
            let mut d = draft(name, None);
            d.input = WATER.replace(" SP", &format!(" {opt} Freq"));
            drafts.push(d);
        }
        enqueue(root, &exe, drafts).unwrap();
        drain(root, &exe, |task, input, _| {
            let freqs = match task.job.name.as_str() {
                "saddle" | "bad-min" => "-220 880 3300",
                "short" => "880 3300",
                _ => "220 880 3300",
            };
            water_files(
                task,
                input,
                &format!("Optimization completed.\n Frequencies -- {freqs}\n {NORMAL}"),
            )?;
            if task.job.name == "wrong" {
                let path = task.dir.join("output.log");
                let log = fs::read_to_string(&path).unwrap().replace("1 8 0", "1 6 0");
                fs::write(path, log).unwrap();
            }
            Ok(())
        })
        .unwrap();
        let jobs = list(root).unwrap();
        assert!(jobs.iter().all(|j| j.status == "succeeded"));
        assert_eq!(
            jobs.iter().map(|j| j.checkpoint_ready).collect::<Vec<_>>(),
            [true, true, false, false, false, false]
        );
    }

    #[test]
    fn wrong_sibling_or_modified_upstream_is_never_dispatched() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut child = with_seed("child", "other");
        child.seed_step_id = Some("parent".into());
        assert!(enqueue(
            root,
            &exe,
            vec![draft("parent", None), draft("other", None), child]
        )
        .is_err());
        let jobs = enqueue(
            root,
            &exe,
            vec![
                draft("parent", None),
                draft("other", None),
                with_seed("child", "parent"),
            ],
        )
        .unwrap();
        let path = root.join("queue.json");
        let mut snapshot: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        snapshot["rows"][2]["job"]["seed"] = jobs[1].id.clone().into();
        fs::write(path, serde_json::to_vec(&snapshot).unwrap()).unwrap();
        drain(root, &exe, |task, input, seed| {
            assert!(seed.is_none());
            water_files(task, input, NORMAL)
        })
        .unwrap();
        assert_eq!(list(root).unwrap()[2].status, "blocked");
        let parent = &jobs[0].id;
        enqueue(root, &exe, vec![with_seed("later", parent)]).unwrap();
        fs::write(root.join(parent).join("output.log"), NORMAL).unwrap();
        drain(root, &exe, |_, _, _| panic!("changed provenance")).unwrap();
        assert_eq!(list(root).unwrap()[3].status, "blocked");
    }

    #[test]
    fn stopped_opt_restart_rechecks_source_and_runs_once_only_after_confirmation() {
        let (tmp, exe) = setup();
        let root = tmp.path();
        let mut d = draft("opt", None);
        d.project_id = Some(PROJECT_ID.into());
        d.input = WATER.replace(" SP", " Opt NoSymm");
        let original = enqueue(root, &exe, vec![d.clone()]).unwrap().remove(0);
        drain(root, &exe, |task, input, _| {
            task.started(1001)?;
            water_files(
                task,
                input,
                "Berny optimization.\n Step number 2 out of a maximum of 20",
            )?;
            cancel(root, &task.job.id)?;
            Err("已取消".into())
        })
        .unwrap();
        let id = &original.id;
        assert!(list(root).unwrap()[0].restartable);
        let preview = restart_preview(root, id).unwrap();
        assert!(preview.input.contains("Opt=Restart"));
        assert!(!preview.input.contains("water"));
        assert_eq!(list(root).unwrap().len(), 1);
        d.restart_from = Some(id.clone());
        d.input = preview.input.clone();
        d.project_id = Some(COPY_ID.into());
        assert!(enqueue(root, &exe, vec![d.clone()]).is_err());
        d.project_id = Some(PROJECT_ID.into());
        d.project = "项目已更名".into();
        let mut forged = d.clone();
        forged.input = forged.input.replace("hf/", "b3lyp/");
        assert!(enqueue(root, &exe, vec![forged]).is_err());
        let chk = root.join(id).join("state.chk");
        fs::write(&chk, b"replaced").unwrap();
        assert!(restart_preview(root, id).is_err());
        assert!(enqueue(root, &exe, vec![d.clone()]).is_err());
        fs::write(&chk, b"upstream").unwrap();
        enqueue(root, &exe, vec![d.clone()]).unwrap();
        assert!(enqueue(root, &exe, vec![d]).is_err());
        assert!(!list(root).unwrap()[0].restartable);
        drain(root, &exe, |task, input, seed| {
            assert_eq!(seed.unwrap().0, chk.as_path());
            assert_eq!(input, preview.input);
            water_files(task, input, &format!("Optimization completed.\n {NORMAL}"))
        })
        .unwrap();
        drain(root, &exe, |_, _, _| panic!("ran twice")).unwrap();
        let rows = list(root).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].status, "cancelled");
        assert_eq!(rows[1].status, "succeeded");
        assert_eq!(rows[1].restart_from.as_ref(), Some(id));
        assert_eq!(fs::read(&chk).unwrap(), b"upstream");
        let remove = |id: &str| delete(root, id, false, |_, _| panic!("unexpected recycle"));
        assert!(remove(id).unwrap_err().contains(&rows[1].id));
        remove(&rows[1].id).unwrap();
        assert!(!list(root).unwrap()[0].restartable);
        assert!(restart_preview(root, id).is_err());
        remove(id).unwrap();
        assert!(list(root).unwrap().is_empty());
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
        drain(root, &exe, |task, input, seed| {
            match task.job.name.as_str() {
                "a" => {
                    assert!(seed.is_none());
                    water_files(task, input, NORMAL)
                }
                "b" => {
                    let expected = format!("{:x}", Sha256::digest(b"upstream"));
                    assert_eq!(seed, Some((source.as_path(), expected.as_str())));
                    fs::write(&failed, b"partial").unwrap();
                    Err("failure".into())
                }
                _ => panic!("failed seed used automatically"),
            }
        })
        .unwrap();
        assert_eq!(list(root).unwrap()[2].status, "blocked");
        assert!(enqueue(root, &exe, vec![with_seed("retry", &jobs[0].id)]).is_err());
        let retry = with_seed("retry", &jobs[1].id);
        enqueue(root, &exe, vec![retry.clone()]).unwrap();
        fs::write(&source, b"replaced").unwrap();
        drain(root, &exe, |_, _, _| panic!("replaced checkpoint used")).unwrap();
        assert_eq!(list(root).unwrap()[3].status, "blocked");
        assert!(list(root).unwrap()[3].message.contains("检查点已改变"));
        enqueue(root, &exe, vec![retry.clone()]).unwrap();
        fs::write(&source, b"").unwrap();
        drain(root, &exe, |_, _, _| panic!("empty checkpoint")).unwrap();
        assert_eq!(list(root).unwrap()[4].status, "blocked");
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
        assert_eq!(rows[1].status, "blocked");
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
        assert_eq!(latest["schema"], SCHEMA);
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
        assert_eq!(current["schema"], SCHEMA);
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
        assert_eq!(upgraded["schema"], SCHEMA);
        let after = list(root).unwrap();
        assert_eq!(after.len(), 2);
        assert_eq!(after[0].id, jobs[0].id);
        assert_eq!(after[0].status, "succeeded");
        fs::write(&path, br#"{"schema":7,"rows":[]}"#).unwrap();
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
            serde_json::json!({"schema":4,"root":root,"rows":rows}),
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
