//! 只允许将已核实的单个任务目录送入 Windows 回收站。
use std::{fs, os::windows::fs::MetadataExt, path::Path};
use windows::Win32::{
    Foundation::E_ABORT,
    System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    },
    UI::Shell::{
        FileOperation, IFileOperation, IFileOperationProgressSink, IFileOperationProgressSink_Impl,
        IShellItem, SHCreateItemFromParsingName, FOFX_EARLYFAILURE, FOFX_NOCOPYHOOKS,
        FOFX_RECYCLEONDELETE, FOF_NO_UI, TSF_DELETE_RECYCLE_IF_POSSIBLE,
    },
};
use windows_core::{implement, Ref, Result, HRESULT, HSTRING, PCWSTR};

fn require_recycle(flags: u32) -> Result<()> {
    if flags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 == 0 {
        return Err(E_ABORT.into());
    }
    Ok(())
}

// 如果 Shell 改为永久删除，在 PreDeleteItem 拒绝操作。
#[implement(IFileOperationProgressSink)]
struct RecycleOnly;
impl IFileOperationProgressSink_Impl for RecycleOnly_Impl {
    fn StartOperations(&self) -> Result<()> {
        Ok(())
    }
    fn FinishOperations(&self, _: HRESULT) -> Result<()> {
        Ok(())
    }
    fn PreRenameItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> Result<()> {
        Ok(())
    }
    fn PostRenameItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn PreMoveItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
    ) -> Result<()> {
        Ok(())
    }
    fn PostMoveItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn PreCopyItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
    ) -> Result<()> {
        Ok(())
    }
    fn PostCopyItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn PreDeleteItem(&self, flags: u32, _: Ref<IShellItem>) -> Result<()> {
        require_recycle(flags)
    }
    fn PostDeleteItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        status: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        status.ok()
    }
    fn PreNewItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> Result<()> {
        Ok(())
    }
    fn PostNewItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: &PCWSTR,
        _: u32,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn UpdateProgress(&self, _: u32, _: u32) -> Result<()> {
        Ok(())
    }
    fn ResetTimer(&self) -> Result<()> {
        Ok(())
    }
    fn PauseTimer(&self) -> Result<()> {
        Ok(())
    }
    fn ResumeTimer(&self) -> Result<()> {
        Ok(())
    }
}

fn shell_recycle(path: &Path) -> Result<()> {
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }
    // COM apartment and every interface belong to this dedicated thread.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let _apartment = Apartment;
        let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
        op.SetOperationFlags(
            FOFX_RECYCLEONDELETE | FOF_NO_UI | FOFX_EARLYFAILURE | FOFX_NOCOPYHOOKS,
        )?;
        let item: IShellItem = SHCreateItemFromParsingName(&HSTRING::from(path.as_os_str()), None)?;
        let guard: IFileOperationProgressSink = RecycleOnly.into();
        op.DeleteItem(&item, &guard)?;
        op.PerformOperations()?;
        if op.GetAnyOperationsAborted()?.as_bool() {
            return Err(E_ABORT.into());
        }
    }
    Ok(())
}

fn check_contents(dir: &Path, scratch: bool) -> std::result::Result<(), String> {
    let failure = |e| format!("无法核对计算目录，已停止删除。{e}");
    for entry in fs::read_dir(dir).map_err(failure)? {
        let path = entry.map_err(failure)?.path();
        let meta = fs::symlink_metadata(&path).map_err(failure)?;
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_ascii_lowercase();
        if meta.file_attributes() & 0x400 != 0 {
            return Err("目录内有链接，已保留文件。可以改为仅删除记录。".into());
        }
        if !scratch && name == "scratch" && meta.is_dir() {
            check_contents(&path, true)?;
            continue;
        }
        let generated = if scratch {
            name.starts_with("gau-")
                && matches!(
                    name.rsplit('.').next(),
                    Some("rwf" | "int" | "d2e" | "skr" | "inp" | "chk" | "tmp")
                )
        } else {
            matches!(
                name.as_str(),
                "source.gjf"
                    | "input.gjf"
                    | "output.log"
                    | "console.txt"
                    | "state.chk"
                    | "seed.chk"
                    | "cancel.flag"
            )
        };
        if !meta.is_file() || !generated {
            return Err(format!(
                "发现额外文件或目录「{}」。请先移出，或仅删除记录。",
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
        }
    }
    Ok(())
}

pub(crate) fn check_job(root: &Path, id: &str) -> std::result::Result<std::path::PathBuf, String> {
    let dir = crate::queue::checked_dir(root, id)?;
    crate::solver::local(&dir)?;
    check_contents(&dir, false)?;
    Ok(dir)
}

// 调用方持有队列锁，已核对状态、依赖关系和 source.gjf 的摘要。
pub(crate) fn recycle_job(root: &Path, id: &str) -> std::result::Result<(), String> {
    let dir = check_job(root, id)?;
    let target = dir.clone();
    let result = std::thread::Builder::new()
        .spawn(move || shell_recycle(&target))
        .map_err(|e| format!("无法启动回收站操作。{e}"))?
        .join()
        .map_err(|_| "回收站操作中断，请检查计算目录。")?;
    verify_recycled(&dir, result)
}

fn verify_recycled(dir: &Path, result: Result<()>) -> std::result::Result<(), String> {
    result.map_err(|e| {
        format!("回收站操作未确认成功，记录已保留。请核对原目录和回收站，再决定是否仅删除记录。{e}")
    })?;
    match fs::symlink_metadata(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err("无法确认任务目录已移到回收站，记录已保留。请检查目录或仅删除记录。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn require_shell_success_and_absent_directory() {
        let dir = tempfile::tempdir().unwrap();
        let absent = dir.path().join("missing");
        assert!(verify_recycled(&absent, Err(E_ABORT.into())).is_err());
        assert!(verify_recycled(dir.path(), Ok(())).is_err());
        assert!(verify_recycled(&absent, Ok(())).is_ok());
    }
    #[test]
    fn shell_must_not_fall_back_to_permanent_deletion() {
        assert!(require_recycle(0).is_err());
        assert!(require_recycle(TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32).is_ok());
    }
    #[test]
    fn refuse_extra_files_and_projects_even_in_scratch() {
        let root = tempfile::tempdir().unwrap();
        let scratch = root.path().join("scratch");
        fs::create_dir(&scratch).unwrap();
        fs::write(root.path().join("source.gjf"), b"test").unwrap();
        fs::write(scratch.join("Gau-234.rwf"), b"test").unwrap();
        check_contents(root.path(), false).unwrap();
        for path in [
            scratch.join("keep.orbp"),
            root.path().join("extra.log"),
            root.path().join("Project.orbp"),
        ] {
            fs::write(&path, b"do not touch").unwrap();
            assert!(check_contents(root.path(), false).is_err());
            assert_eq!(fs::read(&path).unwrap(), b"do not touch");
            fs::remove_file(path).unwrap();
        }
    }
    #[test]
    #[ignore = "仅手动验证 Windows 回收站，使用新建的临时测试目录"]
    fn recycle_synthetic_job_only() {
        let root = tempfile::tempdir().unwrap();
        let id = "job-TEST12345678";
        let dir = root.path().join(id);
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("source.gjf"), b"OrbNest synthetic recycle test").unwrap();
        let preserved = root.path().join("keep.orbp");
        fs::write(&preserved, b"outside").unwrap();
        recycle_job(root.path(), id).unwrap();
        assert!(!dir.exists());
        assert_eq!(fs::read(preserved).unwrap(), b"outside");
    }
}
