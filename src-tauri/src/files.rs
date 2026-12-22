use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

pub type Result<T> = std::result::Result<T, String>;
const MAX_FILE: u64 = 64 * 1024 * 1024;
const MAX_BATCH: u64 = 128 * 1024 * 1024;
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

#[derive(Default, Serialize, Deserialize)]
struct Preferences {
    recent: Vec<String>,
    logs: HashMap<String, String>,
}

pub struct Store {
    prefs: PathBuf,
    // 读取候选项目时尚未通过前端验证，也可能取消切换。只暂存最近一次的路径和摘要。
    pending: Option<(String, String)>,
    // 只授予本次会话已打开项目的原地保存权，文件被其他程序更改后须重新选择。
    writable: HashMap<String, String>,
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

fn read_text(path: &str, strip_bom: bool) -> Result<String> {
    let path_ref = Path::new(path);
    if normalize(path_ref)? != path {
        return Err("目录已改变，请重新选择文件".into());
    }
    let file = fs::File::open(path_ref).map_err(error)?;
    let meta = file.metadata().map_err(error)?;
    if !meta.is_file() || meta.len() > MAX_FILE {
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

fn write_text(path: &Path, text: &str, replace: bool) -> Result<()> {
    write_bytes(path, text.as_bytes(), replace)
}

pub fn validate_png(bytes: &[u8]) -> Result<()> {
    if bytes.len() > 16 * 1024 * 1024
        || bytes.len() < 45
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
        || !bytes.ends_with(b"\0\0\0\0IEND\xaeB\x60\x82")
    {
        return Err("请导出不超过 16 MiB 的 PNG 图像".into());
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
            writable: HashMap::new(),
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

    fn register(&mut self, path: &str, digest: String) -> Result<()> {
        let mut data = self.load()?;
        data.recent.retain(|p| p != path);
        data.recent.insert(0, path.to_owned());
        data.recent.truncate(20);
        self.persist(&data)?;
        self.writable.insert(path.to_owned(), digest);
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
        if sha(&read_text(path, true)?) != digest {
            return Err("项目在确认前已发生更改，请重新打开".into());
        }
        self.register(path, digest.into())
    }

    pub fn recent(&self) -> Result<Vec<Recent>> {
        let mut entries = Vec::new();
        for path in self.load()?.recent {
            let p = Path::new(&path);
            if has_ext(p, "orbp")
                && normalize(p).as_ref() == Ok(&path)
                && fs::File::open(p)
                    .and_then(|f| f.metadata())
                    .is_ok_and(|m| m.is_file() && m.len() <= MAX_FILE)
            {
                entries.push(Recent {
                    name: name(p)?,
                    path,
                });
            }
        }
        Ok(entries)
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
        let mut bytes = 0;
        let mut opened = Vec::new();
        for file in files {
            if !types.iter().any(|e| has_ext(&file, e)) {
                return Err("文件扩展名不匹配".into());
            }
            let path = normalize(&file)?;
            let text = read_text(&path, kind != "structure").map_err(|e| format!("{path}，{e}"))?;
            bytes += text.len() as u64;
            if bytes > MAX_BATCH {
                return Err(TOO_MANY.into());
            }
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
                    for item in &opened {
                        data.logs.insert(item.path.clone(), sha(&item.text));
                    }
                    self.persist(&data)?;
                }
                _ => {}
            }
        }
        Ok(opened)
    }

    pub fn save_selected(&mut self, file: &Path, ext: &str, text: &str) -> Result<String> {
        if output_type(&name(file)?)? != ext {
            return Err(format!("请选择 .{ext} 文件"));
        }
        let path = normalize(file)?;
        write_text(Path::new(&path), text, ext == "orbp")?;
        if ext == "orbp" {
            self.register(&path, sha(text))
                .map_err(|e| format!("项目已写入，但未能更新最近项目。{e}"))?;
        }
        Ok(path)
    }

    pub fn save_project(&mut self, path: &str, text: &str) -> Result<String> {
        let current = self.writable.get(path).ok_or("请先选择保存位置")?;
        if &sha(&read_text(path, true)?) != current {
            return Err("项目在外部发生更改，请另存为或重新打开".into());
        }
        write_text(Path::new(path), text, true)?;
        self.writable.insert(path.to_owned(), sha(text));
        Ok(path.to_owned())
    }

    // Only read files enumerated under a user-picked folder. Never open project-supplied paths.
    pub fn match_logs(&self, files: Vec<PathBuf>, refs: Vec<(String, String)>) -> Result<usize> {
        let mut data = self.load()?;
        let mut count = 0;
        let mut total = 0;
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
            let Ok(text) = read_text(&path, true) else {
                continue;
            };
            total += text.len() as u64;
            if total > MAX_BATCH {
                return Err(TOO_MANY.into());
            }
            let digest = sha(&text);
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
        Ok(read_text(source, true)
            .ok()
            .filter(|text| sha(text) == digest))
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
    let path = Store::new(dir.path().into()).save_selected(&file, "orbp", &original)?;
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
        let path = store.save_selected(&file, "orbp", "v1").unwrap();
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
    fn project_grant_and_reopen() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let file = root.path().join("新建.orbp");
        let path = normalize(&file).unwrap();
        assert!(store.save_project(&path, "unapproved").is_err());
        assert!(store.open_recent(&path).is_err());
        let saved = store.save_selected(&file, "orbp", "first").unwrap();
        assert_eq!(saved, path);
        store.save_project(&path, "second").unwrap();
        let mut fresh = Store::new(root.path().into());
        assert!(fresh.save_project(&path, "stale").is_err());
        assert_eq!(fresh.recent().unwrap().len(), 1);
        assert_eq!(fresh.open_recent(&path).unwrap().text, "second");
        assert!(fresh.save_project(&path, "not yet accepted").is_err());
        fresh.accept_project(&path, &sha("second")).unwrap();
        fresh.save_project(&path, "third").unwrap();
        let moved = file.with_extension("moved");
        fs::rename(&file, &moved).unwrap();
        assert!(fresh.recent().unwrap().is_empty());
        assert!(fresh.open_recent(&path).is_err());
        fs::rename(&moved, &file).unwrap();
        assert_eq!(fresh.recent().unwrap().len(), 1);
        assert_eq!(fresh.open_recent(&path).unwrap().text, "third");
        fs::write(&file, "external change").unwrap();
        assert!(fresh.save_project(&path, "overwrite").is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "external change");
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
        fs::write(&next, "v2").unwrap();
        assert!(store.accept_project(&path, &sha("v1")).is_err());
        assert!(store.recent().unwrap().is_empty());
        store.open_selected("project", vec![next]).unwrap();
        store.accept_project(&path, &sha("v2")).unwrap();
        assert!(store.accept_project(&path, &sha("v2")).is_err());
        assert_eq!(store.recent().unwrap()[0].path, path);
        store.save_project(&path, "v3").unwrap();
        assert_eq!(store.open_recent(&path).unwrap().text, "v3");
    }

    #[test]
    fn roundtrip_is_isolated_and_self_test_only() {
        let root = sandbox();
        let text = r#"{"name":"独立测试","version":1}"#;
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
        assert!(store.save_selected(&file, "gjf", "changed").is_err());
        assert!(store.save_selected(&file, "orbp", "changed").is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), opened[0].text);
        let new_file = root.path().join("导出.GJF");
        store.save_selected(&new_file, "gjf", "exported").unwrap();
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
        let records = [("first.log", "first result"), ("second.out", "second result")].map(
            |(name, text)| {
                let path = folder.join(name);
                fs::write(&path, text).unwrap();
                serde_json::json!({"source": normalize(&path).unwrap(), "digest": sha(text)})
            },
        );
        fs::write(folder.join("unrelated.log"), "first result").unwrap();
        fs::write(&project, serde_json::json!({"records": records}).to_string()).unwrap();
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
            store.save_selected(&file, ext, "structure").unwrap();
            assert!(store.save_selected(&file, ext, "changed").is_err());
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
    fn invalid_data_and_oversized_files_fail_cleanly() {
        let root = sandbox();
        let mut store = Store::new(root.path().into());
        let file = root.path().join("large.log");
        fs::write(&file, [0xff]).unwrap();
        assert!(store.open_selected("log", vec![file.clone()]).is_err());
        fs::File::create(&file)
            .unwrap()
            .set_len(MAX_FILE + 1)
            .unwrap();
        assert!(store.open_selected("log", vec![file]).is_err());
    }
}
