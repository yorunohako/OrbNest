use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

pub type Result<T> = std::result::Result<T, String>;
const MAX_FILE: u64 = 64 * 1024 * 1024;
const MAX_BATCH: u64 = 128 * 1024 * 1024;
const LOG_PREVIEW_BYTES: u64 = 1024 * 1024;
const MAX_FILES: usize = 256;
const TOO_MANY: &str = "请分批导入，每批不超过 256 个文件和 128 MB";

#[derive(Serialize)]
pub struct Opened {
    name: String,
    path: String,
    text: String,
}

#[derive(Serialize)]
pub struct Recent {
    name: String,
    path: String,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Saved {
    Path(String),
    Project {
        path: String,
        name: String,
        warning: Option<String>,
    },
}

#[derive(Deserialize)]
struct ProjectHeader {
    version: f64,
}

#[derive(Default, Serialize, Deserialize)]
struct Preferences {
    recent: Vec<String>,
    logs: HashMap<String, String>,
}

pub struct Store {
    prefs: PathBuf,
    // 读取候选项目时尚未通过前端验证，也可能取消切换。只暂存最近一次的路径和摘要。
    pending: Option<(String, String)>,
    // 只允许向当前活动文件原地保存。切换成功后撤销旧文件的写权限。
    writable: Option<(String, String)>,
}

pub fn input_types(kind: &str) -> Result<&'static [&'static str]> {
    match kind {
        "project" => Ok(&["orbp"]),
        "structure" => Ok(&["gjf", "com", "sdf", "mol", "xyz"]),
        "log" | "logFolder" => Ok(&["log", "out"]),
        _ => Err("不支持的文件类型".into()),
    }
}

pub fn output_type(name: &str) -> Result<&'static str> {
    if !name
        .chars()
        .any(|c| c.is_control() || r#"\/:*?"<>|"#.contains(c))
    {
        for ext in ["orbp", "gjf", "csv", "sdf", "mol", "xyz"] {
            if has_ext(Path::new(name), ext) {
                return Ok(ext);
            }
        }
    }
    Err("保存名称应为单个 .orbp、.gjf、.csv、.sdf、.mol 或 .xyz 文件名".into())
}

fn has_ext(path: &Path, ext: &str) -> bool {
    path.extension()
        .is_some_and(|s| s.eq_ignore_ascii_case(ext))
}

fn sha(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn name(path: &Path) -> Result<String> {
    path.file_name()
        .and_then(|s| s.to_str())
        .map(str::to_owned)
        .ok_or_else(|| "无法识别文件名".into())
}

fn reparse(meta: &fs::Metadata) -> bool {
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

// 权限记录使用本地绝对路径。保存时父目录必须仍指向同一位置，不跟随终端链接。
fn normalize(path: &Path) -> Result<String> {
    let base = path
        .parent()
        .ok_or("文件缺少目录")?
        .canonicalize()
        .map_err(error)?;
    let base = base.to_str().ok_or("无法识别目录名")?;
    let base = base.strip_prefix(r"\\?\").unwrap_or(base);
    if base.as_bytes().get(1) != Some(&b':') {
        return Err("请使用本机文件".into());
    }
    let file = name(path)?;
    if file.contains(':') || fs::symlink_metadata(path).is_ok_and(|m| reparse(&m)) {
        return Err("不支持链接文件或备用数据流".into());
    }
    Ok(Path::new(base).join(file).to_string_lossy().into_owned())
}

fn open_regular(path: &str) -> Result<(fs::File, fs::Metadata)> {
    let path_ref = Path::new(path);
    if normalize(path_ref)? != path {
        return Err("目录已改变，请重新选择文件".into());
    }
    let file = fs::File::options()
        .read(true)
        .custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path_ref)
        .map_err(error)?;
    let meta = file.metadata().map_err(error)?;
    if !meta.is_file() || reparse(&meta) {
        return Err("请选择本机普通文件".into());
    }
    Ok((file, meta))
}

fn read_text(path: &str, strip_bom: bool) -> Result<String> {
    let (file, meta) = open_regular(path)?;
    if meta.len() > MAX_FILE {
        return Err("请选择不超过 64 MB 的普通文件".into());
    }
    let mut text = String::new();
    file.take(MAX_FILE + 1)
        .read_to_string(&mut text)
        .map_err(|e| format!("请检查文件是否可读且为 UTF-8 文本。{e}"))?;
    if text.len() as u64 > MAX_FILE {
        return Err("单个文件超过 64 MB".into());
    }
    if strip_bom && text.starts_with('\u{feff}') {
        text.remove(0);
    }
    Ok(text)
}

fn charge_log(size: u64, remaining: &mut u64) -> Result<()> {
    if size > MAX_BATCH {
        return Err("单份日志超过 128 MB，无法导入或核验全文。队列作业仍可预览日志末尾".into());
    }
    *remaining = remaining.checked_sub(size).ok_or(TOO_MANY)?;
    Ok(())
}

// Full reads and folder matching share UTF-8 validation and the BOM-free digest.
// Matching needs only the digest, so retain at most one block in that case.
fn scan_log(
    mut file: fs::File,
    meta: &fs::Metadata,
    mut output: Option<&mut String>,
) -> Result<String> {
    let mut digest = Sha256::new();
    let mut block = vec![0; 64 * 1024];
    let mut left = meta.len();
    let mut carry = 0;
    while left > 0 {
        let end = (carry + left as usize).min(block.len());
        file.read_exact(&mut block[carry..end])
            .map_err(|e| format!("日志读取不完整，请重新读取。{e}"))?;
        let mut bytes = &block[..end];
        if left == meta.len() {
            bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        }
        left -= (end - carry) as u64;
        // Only a split character at a non-final boundary can wait for another block.
        let text = std::str::from_utf8(bytes)
            .or_else(|e| {
                if e.error_len().is_none() && left > 0 {
                    std::str::from_utf8(&bytes[..e.valid_up_to()])
                } else {
                    Err(e)
                }
            })
            .map_err(|e| format!("请检查日志是否为完整的 UTF-8 文本。{e}"))?;
        digest.update(text.as_bytes());
        if let Some(out) = &mut output {
            out.push_str(text);
        }
        carry = bytes.len() - text.len();
        block.copy_within(end - carry..end, 0);
    }
    let after = file.metadata().map_err(error)?;
    if after.len() != meta.len() || after.last_write_time() != meta.last_write_time() {
        return Err("读取期间日志已改变，请重新读取".into());
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn read_log(path: &str, remaining: &mut u64) -> Result<(String, String)> {
    let (file, meta) = open_regular(path)?;
    charge_log(meta.len(), remaining)?;
    let mut text = String::with_capacity(meta.len() as usize);
    let digest = scan_log(file, &meta, Some(&mut text))?;
    Ok((text, digest))
}

// Queue display only. A preview never grants or refreshes permission to read a log.
pub(super) fn preview_job_log(dir: &Path) -> Result<Opened> {
    let path = normalize(&dir.join("output.log"))?;
    let (mut file, meta) = open_regular(&path)?;
    let size = meta.len();
    let start = size.saturating_sub(LOG_PREVIEW_BYTES);
    file.seek(SeekFrom::Start(start)).map_err(error)?;
    let mut tail = vec![0; (size - start) as usize];
    file.read_exact(&mut tail).map_err(error)?;
    let mut bytes = tail.as_slice();
    let mut text = String::new();
    if start > 0 {
        text = format!(
            "【仅预览末尾 1 MB，原日志 {:.2} MB（{size} 字节）】\n",
            size as f64 / (1024.0 * 1024.0)
        );
        // A seek into a UTF-8 character can leave up to three continuation bytes.
        let skip = bytes
            .iter()
            .take(3)
            .take_while(|&&b| b & 0xc0 == 0x80)
            .count();
        bytes = &bytes[skip..];
    } else {
        bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    }
    text.push_str(std::str::from_utf8(bytes).map_err(|e| format!("日志预览需要 UTF-8 文本。{e}"))?);
    Ok(Opened {
        name: "output.log".into(),
        path,
        text,
    })
}

fn write_text(path: &Path, text: &str, replace: bool) -> Result<()> {
    write_bytes(path, text.as_bytes(), replace)
}

pub fn validate_png(bytes: &[u8]) -> Result<()> {
    if bytes.len() > 16 * 1024 * 1024
        || bytes.len() < 45
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
        || !bytes.ends_with(b"\0\0\0\0IEND\xaeB\x60\x82")
    {
        return Err("请导出不超过 16 MB 的 PNG 图像".into());
    }
    Ok(())
}

pub fn save_png(path: &Path, bytes: &[u8]) -> Result<String> {
    validate_png(bytes)?;
    if !has_ext(path, "png") {
        return Err("请选择新的 .png 文件".into());
    }
    let normalized = normalize(path)?;
    write_bytes(Path::new(&normalized), bytes, false)?;
    Ok(normalized)
}

fn write_bytes(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    if bytes.len() as u64 > MAX_FILE {
        return Err("单个文件超过 64 MB".into());
    }
    let mut tmp = NamedTempFile::new_in(path.parent().ok_or("文件缺少目录")?).map_err(error)?;
    tmp.write_all(bytes).map_err(error)?;
    tmp.as_file().sync_all().map_err(error)?;
    if replace {
        tmp.persist(path).map_err(error)?;
    } else {
        tmp.persist_noclobber(path)
            .map_err(|e| format!("请导出到新文件。{e}"))?;
    }
    Ok(())
}

pub fn collect_logs(folder: &Path) -> Result<Vec<PathBuf>> {
    let mut todo = vec![folder.to_owned()];
    let mut logs = Vec::new();
    let mut visited = 0;
    while let Some(dir) = todo.pop() {
        if reparse(&fs::symlink_metadata(&dir).map_err(error)?) {
            continue;
        }
        for entry in fs::read_dir(&dir).map_err(error)? {
            visited += 1;
            if visited > 16384 {
                return Err("子目录和文件过多，请选择较小的作业目录".into());
            }
            let entry = entry.map_err(error)?;
            let meta = entry.metadata().map_err(error)?;
            if reparse(&meta) {
                continue;
            }
            let path = entry.path();
            if meta.is_dir() {
                todo.push(path);
            } else if meta.is_file() && input_types("log")?.iter().any(|e| has_ext(&path, e)) {
                logs.push(path);
                if logs.len() > MAX_FILES {
                    return Err(TOO_MANY.into());
                }
            }
        }
    }
    if logs.is_empty() {
        return Err("所选文件夹中没有 LOG 或 OUT 文件".into());
    }
    logs.sort();
    Ok(logs)
}

impl Store {
    pub fn new(root: PathBuf) -> Self {
        Self {
            prefs: root.join("preferences.json"),
            pending: None,
            writable: None,
        }
    }

    fn load(&self) -> Result<Preferences> {
        match fs::File::open(&self.prefs) {
            Ok(file) => serde_json::from_reader(file.take(MAX_FILE)).map_err(error),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Preferences::default()),
            Err(e) => Err(error(e)),
        }
    }

    fn persist(&self, data: &Preferences) -> Result<()> {
        fs::create_dir_all(self.prefs.parent().unwrap()).map_err(error)?;
        write_text(
            &self.prefs,
            &serde_json::to_string(data).map_err(error)?,
            true,
        )
    }

    fn remember_path(&self, path: &str) -> Result<()> {
        let mut data = self.load()?;
        data.recent.retain(|p| p != path);
        data.recent.insert(0, path.to_owned());
        data.recent.truncate(20);
        self.persist(&data)
    }

    fn register(&mut self, path: &str, writable_digest: Option<String>) -> Result<()> {
        self.remember_path(path)?;
        self.writable = writable_digest.map(|digest| (path.to_owned(), digest));
        Ok(())
    }

    pub fn accept_project(&mut self, path: &str, digest: &str) -> Result<()> {
        if !self
            .pending
            .as_ref()
            .is_some_and(|(p, d)| p == path && d == digest)
        {
            return Err("候选项目已失效，请重新打开".into());
        }
        self.pending = None;
        let text = read_text(path, true)?;
        if sha(&text) != digest {
            return Err("项目在确认前已发生更改，请重新打开".into());
        }
        // 旧项目仍可从最近列表打开，但即使前端误传旧路径也不能原地写入。
        let writable =
            serde_json::from_str::<ProjectHeader>(&text).is_ok_and(|header| header.version == 3.0);
        self.register(path, writable.then(|| digest.to_owned()))
    }

    pub fn recent(&self) -> Result<Vec<Recent>> {
        let mut data = self.load()?;
        let previous = std::mem::take(&mut data.recent);
        let count = previous.len();
        let mut entries = Vec::new();
        for path in previous {
            let p = Path::new(&path);
            // 先核实父目录仍在原位置。盘符离线、目录不可达或链接变化只暂时隐藏。
            if has_ext(p, "orbp") && normalize(p).as_ref() == Ok(&path) {
                if fs::File::open(p)
                    .and_then(|f| f.metadata())
                    .is_ok_and(|m| m.is_file() && m.len() <= MAX_FILE)
                {
                    entries.push(Recent {
                        name: name(p)?,
                        path: path.clone(),
                    });
                } else {
                    // Windows 打开目录和被占用的文件都可能报拒绝访问，须核对类型。
                    match fs::symlink_metadata(p) {
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                        Ok(m) if m.is_dir() && !reparse(&m) => continue,
                        _ => {}
                    }
                }
            }
            data.recent.push(path);
        }
        if data.recent.len() != count {
            self.persist(&data)?;
        }
        Ok(entries)
    }

    pub fn forget_recent(&mut self, path: &str) -> Result<()> {
        let mut data = self.load()?;
        let count = data.recent.len();
        data.recent.retain(|p| p != path);
        if data.recent.len() != count {
            self.persist(&data)?;
        }
        Ok(())
    }

    pub fn open_recent(&mut self, path: &str) -> Result<Opened> {
        self.pending = None;
        if !has_ext(Path::new(path), "orbp") || !self.load()?.recent.iter().any(|p| p == path) {
            return Err("请通过打开对话框选择项目".into());
        }
        let text = read_text(path, true)?;
        self.pending = Some((path.into(), sha(&text)));
        Ok(Opened {
            name: name(Path::new(path))?,
            path: path.into(),
            text,
        })
    }

    pub fn open_selected(&mut self, kind: &str, files: Vec<PathBuf>) -> Result<Vec<Opened>> {
        if kind == "project" {
            self.pending = None;
        }
        let types = input_types(kind)?;
        if files.len() > MAX_FILES || (kind == "project" && files.len() > 1) {
            return Err(TOO_MANY.into());
        }
        let mut remaining = MAX_BATCH;
        let mut opened = Vec::new();
        let mut logs = HashMap::new();
        for file in files {
            if !types.iter().any(|e| has_ext(&file, e)) {
                return Err("文件扩展名不匹配".into());
            }
            let path = normalize(&file)?;
            let text = if matches!(kind, "log" | "logFolder") {
                let (text, digest) =
                    read_log(&path, &mut remaining).map_err(|e| format!("{path}，{e}"))?;
                logs.insert(path.clone(), digest);
                text
            } else {
                let text =
                    read_text(&path, kind != "structure").map_err(|e| format!("{path}，{e}"))?;
                remaining = remaining.checked_sub(text.len() as u64).ok_or(TOO_MANY)?;
                text
            };
            opened.push(Opened {
                name: name(&file)?,
                path,
                text,
            });
        }
        if !opened.is_empty() {
            match kind {
                "project" => self.pending = Some((opened[0].path.clone(), sha(&opened[0].text))),
                "log" | "logFolder" => {
                    let mut data = self.load()?;
                    data.logs.extend(logs);
                    self.persist(&data)?;
                }
                _ => {}
            }
        }
        Ok(opened)
    }

    // The native picker determines the actual filename. Bind the top-level
    // project name before the first write, leaving nested numeric tokens intact.
    pub fn save_new_project(&mut self, file: &Path, text: &str) -> Result<Saved> {
        use serde_json::value::RawValue;
        use std::collections::BTreeMap;
        if output_type(&name(file)?)? != "orbp" {
            return Err("请选择 .orbp 项目文件".into());
        }
        let path = normalize(file)?;
        let name = file
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.trim().is_empty())
            .ok_or("请填写项目文件名")?
            .to_owned();
        let mut fields: BTreeMap<String, &RawValue> = serde_json::from_str(text).map_err(error)?;
        if fields.get("version").map(|v| v.get()) != Some("3") || !fields.contains_key("name") {
            return Err("请先将项目转换为当前版本".into());
        }
        let title = serde_json::value::to_raw_value(&name).map_err(error)?;
        fields.insert("name".into(), &title);
        let text = serde_json::to_string_pretty(&fields).map_err(error)?;
        write_text(Path::new(&path), &text, false)?;
        // The project already exists even if the preference file is unavailable.
        // Never route the next Ctrl+S back to the previous project.
        self.writable = Some((path.clone(), sha(&text)));
        let warning = self.remember_path(&path).err();
        Ok(Saved::Project {
            path,
            name,
            warning,
        })
    }

    pub fn save_selected(
        &mut self,
        file: &Path,
        ext: &str,
        text: &str,
        new_only: bool,
    ) -> Result<String> {
        if output_type(&name(file)?)? != ext {
            return Err(format!("请选择 .{ext} 文件"));
        }
        let path = normalize(file)?;
        // 旧版另存通过 persist_noclobber 落盘，选中原件或其他同名文件也不会覆盖。
        write_text(Path::new(&path), text, ext == "orbp" && !new_only)?;
        if ext == "orbp" {
            self.register(&path, Some(sha(text)))
                .map_err(|e| format!("项目已写入，但未能更新最近项目。{e}"))?;
        }
        Ok(path)
    }

    pub fn save_project(&mut self, path: &str, text: &str) -> Result<String> {
        let (_, current) = self
            .writable
            .as_mut()
            .filter(|(p, _)| p == path)
            .ok_or("请先选择保存位置")?;
        if &sha(&read_text(path, true)?) != current {
            return Err("项目在外部发生更改，请另存为或重新打开".into());
        }
        write_text(Path::new(path), text, true)?;
        *current = sha(text);
        Ok(path.to_owned())
    }

    // Only read files enumerated under a user-picked folder. Never open project-supplied paths.
    pub fn match_logs(&self, files: Vec<PathBuf>, refs: Vec<(String, String)>) -> Result<usize> {
        let mut data = self.load()?;
        let mut count = 0;
        let mut remaining = MAX_BATCH;
        if refs.len() > MAX_FILES || files.len() > MAX_FILES {
            return Err(TOO_MANY.into());
        }
        for file in files {
            if !input_types("log")?.iter().any(|e| has_ext(&file, e)) {
                continue;
            }
            let path = normalize(&file)?;
            if !refs.iter().any(|(p, _)| p == &path) {
                continue;
            }
            let Ok((file, meta)) = open_regular(&path) else {
                continue;
            };
            charge_log(meta.len(), &mut remaining)?;
            let Ok(digest) = scan_log(file, &meta, None) else {
                continue;
            };
            if refs.iter().any(|(p, d)| p == &path && d == &digest) {
                data.logs.insert(path, digest);
                count += 1;
            }
        }
        if count > 0 {
            self.persist(&data)?;
        }
        Ok(count)
    }

    // 路径和摘要均由外部项目提供，必须先同时命中本机的导入记录。
    // 未授权路径不作文件系统查询，原文也只在内容仍匹配时返回。
    pub fn verified_log(&self, source: &str, digest: &str) -> Result<Option<String>> {
        if !input_types("log")?
            .iter()
            .any(|e| has_ext(Path::new(source), e))
            || self.load()?.logs.get(source).map(String::as_str) != Some(digest)
        {
            return Ok(None);
        }
        let mut remaining = MAX_BATCH;
        Ok(read_log(source, &mut remaining)
            .ok()
            .and_then(|(text, actual)| (actual == digest).then_some(text)))
    }
}

// 只有隐藏测试模式提供 profile，项目、偏好和写权限都留在随机测试目录内。
pub fn project_roundtrip(profile: Option<&Path>, text: &str) -> Result<String> {
    let profile = profile.ok_or("仅限隐藏自测模式")?;
    if reparse(&fs::symlink_metadata(profile).map_err(error)?) {
        return Err("测试目录不能使用链接".into());
    }
    let dir = tempfile::tempdir_in(profile).map_err(error)?;
    let file = dir.path().join("roundtrip.orbp");
    let original = format!("{text}\n");
    let path = Store::new(dir.path().into()).save_selected(&file, "orbp", &original, true)?;
    let mut store = Store::new(dir.path().into());
    let opened = store.open_selected("project", vec![file])?;
    if opened[0].text != original {
        return Err("初次保存与读取不一致".into());
    }
    store.accept_project(&path, &sha(&opened[0].text))?;
    store.save_project(&path, text)?;
    let reopened = store.open_recent(&path)?;
    dir.close().map_err(error)?;
    Ok(reopened.text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn sandbox() -> TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn cancelling_project_open_cannot_reauthorize_an_external_change() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let file = root.path().join("first.orbp");
        let path = store.save_selected(&file, "orbp", "v1", false).unwrap();
        fs::write(&file, "external").unwrap();
        store.open_selected("project", vec![file.clone()]).unwrap();
        assert!(store.save_project(&path, "draft").is_err());
        store.open_recent(&path).unwrap();
        assert!(store.save_project(&path, "draft").is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "external");

        let invalid = root.path().join("invalid.orbp");
        fs::write(&invalid, "not a project").unwrap();
        let invalid_path = normalize(&invalid).unwrap();
        store.open_selected("project", vec![invalid]).unwrap();
        assert_eq!(store.recent().unwrap().len(), 1);
        assert!(store.save_project(&invalid_path, "draft").is_err());
    }

    #[test]
    fn legacy_project_requires_a_new_copy_before_in_place_saves() {
        for version in [1, 2] {
            let root = sandbox();
            let mut store = Store::new(root.path().into());
            let original = root.path().join("原件.orbp");
            let other = root.path().join("已有项目.orbp");
            let copy = root.path().join("升级副本.orbp");
            let old = serde_json::json!({"version": version}).to_string();
            let new = r#"{"version":3,"name":"副本"}"#;
            fs::write(&original, &old).unwrap();
            fs::write(&other, "occupied").unwrap();
            let path = normalize(&original).unwrap();
            store
                .open_selected("project", vec![original.clone()])
                .unwrap();
            store.accept_project(&path, &sha(&old)).unwrap();
            assert!(store.save_project(&path, new).is_err());
            for file in [&original, &other] {
                assert!(store.save_selected(file, "orbp", new, true).is_err());
            }
            assert_eq!(store.recent().unwrap().len(), 1);
            assert!(!copy.exists());
            let saved = store.save_selected(&copy, "orbp", new, true).unwrap();
            assert_eq!(store.open_recent(&saved).unwrap().text, new);
            let changed = r#"{"version":3,"name":"修改副本"}"#;
            store.save_project(&saved, changed).unwrap();
            assert_eq!(fs::read_to_string(&copy).unwrap(), changed);
            assert_eq!(fs::read_to_string(&original).unwrap(), old);
            assert_eq!(fs::read_to_string(&other).unwrap(), "occupied");
            assert_eq!(store.open_recent(&path).unwrap().text, old);
            store.accept_project(&path, &sha(&old)).unwrap();
            assert!(store.save_project(&path, changed).is_err());
        }
    }

    #[test]
    fn save_as_moves_the_write_grant_and_names_the_persisted_project() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let a = root.path().join("样品.A.orbp");
        let b = root.path().join("样品.B.ORBP");
        let text = r#"{"version":3,"name":"未命名项目","steps":[{"name":"母体","x":0.1234567890123456789}]}"#;
        let Saved::Project { path: old, .. } = store.save_new_project(&a, text).unwrap() else {
            panic!("missing project receipt")
        };
        let bytes = fs::read_to_string(&a).unwrap();
        assert!(bytes.contains("样品.A"));
        assert!(store.save_new_project(&a, text).is_err());
        store.save_project(&old, &bytes).unwrap();
        let Saved::Project {
            path,
            name,
            warning,
        } = store.save_new_project(&b, &bytes).unwrap()
        else {
            panic!("missing project receipt")
        };
        assert_eq!(name, "样品.B");
        assert!(warning.is_none());
        assert_eq!(store.recent().unwrap()[0].path, path);
        let copy = fs::read_to_string(&b).unwrap();
        assert!(copy.contains("样品.B") && copy.contains("母体"));
        assert!(copy.contains("0.1234567890123456789"));
        assert!(store.save_project(&old, "must not save here").is_err());
        let changed = copy.replace("母体", "另存后修改");
        store.save_project(&path, &changed).unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), bytes);
        assert_eq!(fs::read_to_string(&b).unwrap(), changed);
        store.open_recent(&old).unwrap();
        store.accept_project(&old, &sha(&bytes)).unwrap();
        assert!(store.save_project(&path, "wrong file").is_err());
        store.save_project(&old, &bytes).unwrap();
    }

    #[test]
    fn recent_write_failure_cannot_redirect_edits_to_the_old_file() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let old = store
            .save_selected(&root.path().join("A.orbp"), "orbp", "old", true)
            .unwrap();
        fs::write(&store.prefs, "invalid preferences").unwrap();
        let result = store
            .save_new_project(&root.path().join("B.orbp"), r#"{"version":3,"name":"A"}"#)
            .unwrap();
        let Saved::Project {
            path,
            warning: Some(_),
            ..
        } = result
        else {
            panic!()
        };
        assert!(store.save_project(&old, "wrong file").is_err());
        store.save_project(&path, "new").unwrap();
        assert_eq!(fs::read_to_string(old).unwrap(), "old");
        assert_eq!(fs::read_to_string(path).unwrap(), "new");
    }

    #[test]
    fn project_grant_and_reopen() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let folder = root.path().join("projects");
        fs::create_dir(&folder).unwrap();
        let file = folder.join("新建.orbp");
        let path = normalize(&file).unwrap();
        assert!(store.save_project(&path, "unapproved").is_err());
        assert!(store.open_recent(&path).is_err());
        let saved = store.save_selected(&file, "orbp", "first", false).unwrap();
        assert_eq!(saved, path);
        let second = r#"{"version":3,"name":"second"}"#;
        store.save_project(&path, second).unwrap();
        let mut fresh = Store::new(root.path().into());
        assert!(fresh.save_project(&path, "stale").is_err());
        assert_eq!(fresh.recent().unwrap().len(), 1);
        assert_eq!(fresh.open_recent(&path).unwrap().text, second);
        assert!(fresh.save_project(&path, "not yet accepted").is_err());
        fresh.accept_project(&path, &sha(second)).unwrap();
        fresh.save_project(&path, "third").unwrap();
        // 模拟原目录临时离线。目录本身不可核实时，不能判定其中项目已删除。
        let moved = root.path().join("offline");
        fs::rename(&folder, &moved).unwrap();
        assert!(fresh.recent().unwrap().is_empty());
        assert!(fresh.open_recent(&path).is_err());
        fs::rename(&moved, &folder).unwrap();
        assert_eq!(fresh.recent().unwrap().len(), 1);
        assert_eq!(fresh.open_recent(&path).unwrap().text, "third");
        fs::write(&file, "external change").unwrap();
        assert!(fresh.save_project(&path, "overwrite").is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "external change");
    }

    #[test]
    fn recent_prunes_confirmed_missing_renamed_and_directory_entries_on_reopen() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let project = r#"{"version":3,"name":"sample"}"#;
        let [first, deleted, renamed, directory, last] =
            ["first", "deleted", "renamed", "directory", "last"].map(|stem| {
                let file = root.path().join(format!("{stem}.orbp"));
                store.save_selected(&file, "orbp", project, true).unwrap()
            });
        let moved = root.path().join("moved.orbp");
        fs::remove_file(&deleted).unwrap();
        fs::rename(&renamed, &moved).unwrap();
        fs::remove_file(&directory).unwrap();
        fs::create_dir(&directory).unwrap();

        let mut fresh = Store::new(root.path().into());
        let entries = fresh.recent().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, last);
        assert_eq!(entries[1].path, first);
        assert_eq!(fresh.load().unwrap().recent, [last, first]);
        assert_eq!(fs::read_to_string(&moved).unwrap(), project);
        assert!(Path::new(&directory).is_dir());

        // 同名文件重新出现不会自动获得旧记录的打开权限。主动选择后方可恢复。
        fs::rename(&moved, &renamed).unwrap();
        assert!(fresh.open_recent(&renamed).is_err());
        fresh
            .open_selected("project", vec![PathBuf::from(&renamed)])
            .unwrap();
        fresh.accept_project(&renamed, &sha(project)).unwrap();
        assert_eq!(fresh.recent().unwrap()[0].path, renamed);
        fs::remove_file(&renamed).unwrap();
        assert_eq!(fresh.recent().unwrap().len(), 2);
        assert_eq!(
            Store::new(root.path().into()).load().unwrap().recent.len(),
            2
        );
    }

    #[test]
    fn recent_keeps_temporarily_locked_project_until_readable() {
        use std::os::windows::fs::OpenOptionsExt;

        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let file = root.path().join("locked.orbp");
        let path = store.save_selected(&file, "orbp", "project", true).unwrap();
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&file)
            .unwrap();
        assert!(store.recent().unwrap().is_empty());
        assert_eq!(store.load().unwrap().recent, [path.clone()]);
        drop(lock);
        assert_eq!(store.recent().unwrap()[0].path, path);
    }

    #[test]
    fn forget_recent_preserves_files_open_project_writes_and_log_permissions() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let file = root.path().join("current.orbp");
        let kept = root.path().join("keep.orbp");
        let other = store.save_selected(&kept, "orbp", "other", true).unwrap();
        let path = store
            .save_selected(&file, "orbp", "original", true)
            .unwrap();
        let log = root.path().join("source.log");
        fs::write(&log, "evidence").unwrap();
        let source = store.open_selected("log", vec![log]).unwrap().remove(0);

        store.forget_recent(&path).unwrap();
        store.forget_recent(&path).unwrap();
        assert!(store.open_recent(&path).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "original");
        assert_eq!(fs::read_to_string(&kept).unwrap(), "other");
        store.save_project(&path, "edited").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "edited");
        let fresh = Store::new(root.path().into());
        assert_eq!(fresh.load().unwrap().recent, [other]);
        assert_eq!(
            fresh
                .verified_log(&source.path, &sha("evidence"))
                .unwrap()
                .as_deref(),
            Some("evidence")
        );
    }

    #[test]
    fn only_latest_unchanged_project_can_be_accepted() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let first = root.path().join("first.orbp");
        let next = root.path().join("second.orbp");
        fs::write(&first, "v1").unwrap();
        fs::write(&next, "v1").unwrap();
        let path = normalize(&next).unwrap();
        store.open_selected("project", vec![first.clone()]).unwrap();
        store.open_selected("project", vec![next.clone()]).unwrap();
        assert!(store
            .accept_project(&normalize(&first).unwrap(), &sha("v1"))
            .is_err());
        assert!(store.accept_project(&path, &sha("v2")).is_err());
        let changed = r#"{"version":3,"name":"changed"}"#;
        fs::write(&next, changed).unwrap();
        assert!(store.accept_project(&path, &sha("v1")).is_err());
        assert!(store.recent().unwrap().is_empty());
        store.open_selected("project", vec![next]).unwrap();
        store.accept_project(&path, &sha(changed)).unwrap();
        assert!(store.accept_project(&path, &sha(changed)).is_err());
        assert_eq!(store.recent().unwrap()[0].path, path);
        store.save_project(&path, "v3").unwrap();
        assert_eq!(store.open_recent(&path).unwrap().text, "v3");
    }

    #[test]
    fn roundtrip_is_isolated_and_self_test_only() {
        let root = sandbox();
        let text = r#"{"name":"独立测试","version":3}"#;
        assert!(project_roundtrip(None, text).is_err());
        assert_eq!(project_roundtrip(Some(root.path()), text).unwrap(), text);
        assert_eq!(root.path().read_dir().unwrap().count(), 0);
    }

    #[test]
    fn original_and_save_target_stay_distinct() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let file = root.path().join("原件.gjf");
        fs::write(&file, "\u{feff}# hf/3-21g\r\n\r\n").unwrap();
        let opened = store
            .open_selected("structure", vec![file.clone()])
            .unwrap();
        assert_eq!(opened[0].text, "\u{feff}# hf/3-21g\r\n\r\n");
        assert!(store.save_project(&opened[0].path, "changed").is_err());
        assert!(store.save_selected(&file, "gjf", "changed", false).is_err());
        assert!(store
            .save_selected(&file, "orbp", "changed", false)
            .is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), opened[0].text);
        let new_file = root.path().join("导出.GJF");
        store
            .save_selected(&new_file, "gjf", "exported", false)
            .unwrap();
        assert_eq!(fs::read_to_string(new_file).unwrap(), "exported");
        assert!(store.open_selected("project", vec![file]).is_err());
        for name in [
            "../unsafe.orbp",
            "name.ps1",
            "bad\\file.gjf",
            "c:output.csv",
            "name.csv ",
        ] {
            assert!(output_type(name).is_err());
        }
    }

    #[test]
    fn project_logs_require_folder_selection_and_stay_verified_after_reopening() {
        let temp = sandbox();
        let mut store = Store::new(temp.path().into());
        let project = temp.path().join("sample.orbp");
        let folder = temp.path().join("logs");
        fs::create_dir(&folder).unwrap();
        let records = [
            ("first.log", "first result"),
            ("second.out", "second result"),
        ]
        .map(|(name, text)| {
            let path = folder.join(name);
            fs::write(&path, text).unwrap();
            serde_json::json!({"source": normalize(&path).unwrap(), "digest": sha(text)})
        });
        fs::write(folder.join("unrelated.log"), "first result").unwrap();
        fs::write(
            &project,
            serde_json::json!({"records": records}).to_string(),
        )
        .unwrap();
        let opened = store
            .open_selected("project", vec![project])
            .unwrap()
            .pop()
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&opened.text).unwrap();
        let refs: Vec<(String, String)> = parsed["records"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| {
                (
                    r["source"].as_str().unwrap().to_owned(),
                    r["digest"].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        assert_eq!(refs.len(), 2);
        store
            .accept_project(&opened.path, &sha(&opened.text))
            .unwrap();
        for (path, digest) in &refs {
            assert!(store.verified_log(path, digest).unwrap().is_none());
        }
        let candidates = collect_logs(&folder).unwrap();
        assert_eq!(candidates.len(), 3);
        let matched = store.match_logs(candidates, refs.clone()).unwrap();
        assert_eq!(matched, refs.len());
        let reopened = Store::new(temp.path().into());
        for (path, digest) in &refs {
            assert!(reopened.verified_log(path, digest).unwrap().is_some());
        }
        assert_eq!(reopened.load().unwrap().logs.len(), matched);
    }

    #[test]
    fn matching_a_folder_does_not_grant_access_to_changed_or_unselected_logs() {
        let temp = sandbox();
        let store = Store::new(temp.path().into());
        let first = temp.path().join("first.log");
        let other = temp.path().join("other.log");
        let last = temp.path().join("last.log");
        for path in [&first, &other, &last] {
            fs::write(path, "fixture").unwrap();
        }
        let [a, b, c] = [&first, &other, &last].map(|p| normalize(p).unwrap());
        let refs = vec![
            (a.clone(), sha("fixture")),
            (b.clone(), sha("old")),
            (c.clone(), sha("fixture")),
        ];
        assert_eq!(store.match_logs(vec![first, other], refs).unwrap(), 1);
        assert_eq!(
            store.verified_log(&a, &sha("fixture")).unwrap().as_deref(),
            Some("fixture")
        );
        for path in [b, c] {
            assert!(store
                .verified_log(&path, &sha("fixture"))
                .unwrap()
                .is_none());
        }
    }

    #[test]
    fn png_export_rejects_wrong_type_and_duplicate_destinations() {
        let temp = sandbox();
        let path = temp.path().join("figure.png");
        let bytes:&[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x04\0\0\0\xb5\x1c\x0c\x02\0\0\0\x0bIDATx\xdac\xfc\xff\x1f\0\x03\x03\x02\0\xef\xa2\xa7[\0\0\0\0IEND\xaeB\x60\x82";
        assert!(save_png(&path, b"text").is_err());
        assert!(save_png(&temp.path().join("data.log"), bytes).is_err());
        save_png(&path, bytes).unwrap();
        assert!(save_png(&path, bytes).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn structure_exports_are_new_files_only() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        for ext in ["xyz", "sdf", "mol"] {
            let file = root.path().join(format!("结构.{}", ext.to_uppercase()));
            store.save_selected(&file, ext, "structure", false).unwrap();
            assert!(store.save_selected(&file, ext, "changed", false).is_err());
            let reopened = store.open_selected("structure", vec![file]).unwrap();
            assert_eq!(reopened[0].text, "structure");
            assert!(store.save_project(&reopened[0].path, "changed").is_err());
        }
        assert!(output_type("export.com").is_err());
    }

    #[test]
    fn job_log_refresh_returns_new_text_and_replaces_the_authorized_digest() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let job = root.path().join("test-job");
        fs::create_dir(&job).unwrap();
        let log = job.join("output.log");
        let path = normalize(&log).unwrap();
        for text in ["partial", "partial\nfinished"] {
            fs::write(&log, text).unwrap();
            let files = store.open_selected("log", vec![log.clone()]).unwrap();
            assert_eq!(files[0].name, "output.log");
            assert_eq!(files[0].path, path);
            assert_eq!(files[0].text, text);
            assert_eq!(
                store.verified_log(&path, &sha(text)).unwrap().as_deref(),
                Some(text)
            );
        }
        assert_eq!(store.verified_log(&path, &sha("partial")).unwrap(), None);
        assert!(store.save_project(&path, "change").is_err());
    }

    #[test]
    fn log_recheck_requires_permission_and_matching_bytes() {
        let root = sandbox();
        let folder = root.path().join("A").join("update01");
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("output.log");
        fs::write(&file, "\u{feff}abc").unwrap();
        fs::write(folder.join("other.txt"), "ignored").unwrap();
        let path = normalize(&file).unwrap();
        let digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let check = || {
            Store::new(root.path().into())
                .verified_log(&path, digest)
                .unwrap()
        };
        assert_eq!(check(), None);
        let logs = collect_logs(root.path()).unwrap();
        assert_eq!(logs.len(), 1);
        let mut store = Store::new(root.path().into());
        let opened = store.open_selected("logFolder", logs).unwrap();
        assert_eq!(opened[0].text, "abc");
        assert!(opened[0].path.ends_with(r"A\update01\output.log"));
        assert_eq!(check().as_deref(), Some("abc"));
        assert_eq!(store.verified_log(&path, &sha("changed")).unwrap(), None);
        let other = root.path().join("ungranted.log");
        fs::write(&other, "abc").unwrap();
        assert_eq!(
            store
                .verified_log(&normalize(&other).unwrap(), digest)
                .unwrap(),
            None
        );
        fs::write(&file, "changed").unwrap();
        assert_eq!(check(), None);
        assert_eq!(store.verified_log(&path, &sha("changed")).unwrap(), None);
        fs::remove_file(&file).unwrap();
        assert_eq!(check(), None);
    }

    #[test]
    fn large_log_import_and_recheck_require_the_entire_selected_log() {
        let root = sandbox();
        let log = root.path().join("calculation.OUT");
        // Split a UTF-8 character at a block boundary and place the result beyond 64 MB.
        let mut file = fs::File::create(&log).unwrap();
        file.write_all(b"\xef\xbb\xbf").unwrap();
        let block = vec![b' '; 64 * 1024];
        file.write_all(&block[4..]).unwrap();
        file.write_all("氢\n".as_bytes()).unwrap();
        for _ in 1..1024 {
            file.write_all(&block).unwrap();
        }
        file.write_all(b"\nNormal termination\n").unwrap();
        drop(file);
        let mut store = Store::new(root.path().into());
        let opened = store
            .open_selected("log", vec![log.clone()])
            .unwrap()
            .remove(0);
        assert!(opened.text.len() as u64 > MAX_FILE);
        assert!(opened.text.starts_with(' '));
        assert!(opened.text.contains("氢\n"));
        assert!(opened.text.ends_with("\nNormal termination\n"));
        let path = opened.path;
        let digest = sha(&opened.text);
        drop(opened.text);
        assert!(store
            .verified_log(&path, &digest)
            .unwrap()
            .unwrap()
            .ends_with("termination\n"));

        let other = Store::new(root.path().join("other"));
        let refs = vec![(path.clone(), digest.clone())];
        assert!(other.verified_log(&path, &digest).unwrap().is_none());
        assert_eq!(
            other.match_logs(vec![log.clone()], refs.clone()).unwrap(),
            1
        );
        fs::OpenOptions::new()
            .write(true)
            .open(&log)
            .unwrap()
            .set_len(MAX_FILE)
            .unwrap();
        assert!(other.verified_log(&path, &digest).unwrap().is_none());
        assert_eq!(other.match_logs(vec![log], refs).unwrap(), 0);
    }

    #[test]
    fn oversized_log_batch_is_rejected_without_granting_partial_access() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let first = root.path().join("a.log");
        let second = root.path().join("b.out");
        fs::write(&first, "\u{feff}x").unwrap();
        fs::File::create(&second)
            .unwrap()
            .set_len(MAX_BATCH - 1)
            .unwrap();
        let refs = vec![
            (normalize(&first).unwrap(), sha("x")),
            (normalize(&second).unwrap(), sha("unmatched")),
        ];
        let files = vec![first, second];
        let message = store
            .open_selected("logFolder", files.clone())
            .err()
            .unwrap();
        assert!(message.contains("128 MB"), "{message}");
        assert!(store
            .match_logs(files, refs)
            .unwrap_err()
            .contains("128 MB"));
        assert!(store.load().unwrap().logs.is_empty());
    }

    #[test]
    fn preview_reads_only_the_tail_without_changing_log_permissions() {
        let root = sandbox();
        let log = root.path().join("output.log");
        let store = Store::new(root.path().into());
        fs::write(&log, "\u{feff}完整日志").unwrap();
        let preview = preview_job_log(root.path()).unwrap();
        assert_eq!(preview.name, "output.log");
        assert_eq!(preview.path, normalize(&log).unwrap());
        assert_eq!(preview.text, "完整日志");
        assert!(store
            .verified_log(&preview.path, &sha(&preview.text))
            .unwrap()
            .is_none());

        let mut file = fs::File::create(&log).unwrap();
        file.write_all(b"private header\xff").unwrap();
        let size = MAX_BATCH + 1;
        file.set_len(size).unwrap();
        file.seek(SeekFrom::Start(size - LOG_PREVIEW_BYTES - 1))
            .unwrap();
        file.write_all("水分子".as_bytes()).unwrap();
        file.seek(SeekFrom::End(-4)).unwrap();
        file.write_all(b"done").unwrap();
        drop(file);
        let preview = preview_job_log(root.path()).unwrap();
        let (notice, tail) = preview.text.split_once('\n').unwrap();
        assert!(notice.contains("仅预览末尾"));
        assert!(notice.contains(&size.to_string()));
        assert!(tail.len() as u64 <= LOG_PREVIEW_BYTES);
        assert!(tail.starts_with("分子"));
        assert!(tail.ends_with("done"));
        assert!(store.load().unwrap().logs.is_empty());
    }

    #[test]
    fn changed_or_invalid_log_cannot_grant_access_to_a_prefix() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let log = root.path().join("output.log");
        let path = normalize(&log).unwrap();
        let prefix = "x".repeat(128 * 1024);
        fs::write(&log, &prefix).unwrap();
        let (file, meta) = open_regular(&path).unwrap();
        fs::write(&log, "shorter").unwrap();
        assert!(scan_log(file, &meta, None).is_err());
        let (file, meta) = open_regular(&path).unwrap();
        fs::write(&log, &prefix).unwrap();
        assert!(scan_log(file, &meta, None).is_err());

        let mut truncated = prefix.into_bytes();
        truncated.extend_from_slice(&[0xe6, 0xb0]);
        fs::write(&log, &truncated).unwrap();
        let refs = vec![(path, format!("{:x}", Sha256::digest(&truncated)))];
        assert!(store.open_selected("log", vec![log.clone()]).is_err());
        assert_eq!(store.match_logs(vec![log], refs).unwrap(), 0);
        assert!(store.load().unwrap().logs.is_empty());
    }

    #[test]
    fn invalid_data_and_oversized_files_fail_cleanly() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let file = root.path().join("large.log");
        fs::write(&file, [0xff]).unwrap();
        assert!(store.open_selected("log", vec![file.clone()]).is_err());
        fs::File::create(&file)
            .unwrap()
            .set_len(MAX_BATCH + 1)
            .unwrap();
        let message = store.open_selected("log", vec![file]).err().unwrap();
        assert!(message.contains("128 MB"), "{message}");
        for (kind, name) in [("structure", "input.gjf"), ("project", "project.orbp")] {
            let file = root.path().join(name);
            fs::File::create(&file)
                .unwrap()
                .set_len(MAX_FILE + 1)
                .unwrap();
            let message = store.open_selected(kind, vec![file]).err().unwrap();
            assert!(message.contains("64 MB"), "{message}");
        }
    }
}
