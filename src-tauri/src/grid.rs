//! Local Gaussian post-processing. Paths come only from the native file picker
//! and the confirmed installation. No project or webview strings become commands.
use serde::Serialize;
use std::{
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
};
type Result<T> = std::result::Result<T, String>;
const MIB: u64 = 1024 * 1024;
const MAX_CUBE: u64 = 64 * MIB;
const MAX_POINTS: usize = 128 * 128 * 128;
const MAX_ATOMS: usize = 10_000;
const BOHR: f64 = 0.529177210903;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Atom {
    atomic_number: u8,
    x: f64,
    y: f64,
    z: f64,
}

#[derive(Serialize, Debug, Default)]
pub struct Grid {
    kind: String,
    name: String,
    origin: [f64; 3],
    axes: [[f64; 3]; 3],
    dims: [usize; 3],
    values: Vec<f32>,
    atoms: Vec<Atom>,
    #[serde(skip_serializing_if = "Option::is_none")]
    potential: Option<Vec<f32>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    orbital: Option<usize>,
    note: String,
}

impl Grid {
    fn attach(&mut self, other: Grid) -> Result<()> {
        if self.origin != other.origin
            || self.axes != other.axes
            || self.dims != other.dims
            || self.atoms != other.atoms
        {
            return Err("电子密度与静电势的原子或网格不一致，不能映射".into());
        }
        self.potential = Some(other.values);
        Ok(())
    }
}

fn number(v: &str) -> Result<f64> {
    let n = if v.contains(['d', 'D']) {
        v.replace(['d', 'D'], "E").parse::<f64>()
    } else {
        v.parse::<f64>()
    };
    n.ok()
        .filter(|x| x.is_finite())
        .ok_or_else(|| "Cube 数值缺失或不是有限数".into())
}

fn parse_cube(data: &str) -> Result<Grid> {
    if data.len() as u64 > MAX_CUBE {
        return Err("Cube 文件超过 64 MiB".into());
    }
    let mut lines = data.lines().skip(2);
    let mut row = |len: usize, optional: bool| -> Result<Vec<&str>> {
        let fields: Vec<_> = lines
            .next()
            .ok_or("Cube 文件头不完整")?
            .split_ascii_whitespace()
            .take(len + 2)
            .collect();
        if fields.len() != len && !(optional && fields.len() == len + 1) {
            return Err("Cube 文件头列数不正确".into());
        }
        Ok(fields)
    };
    let xyz = |fields: &[&str]| -> Result<[f64; 3]> {
        Ok([number(fields[0])?, number(fields[1])?, number(fields[2])?])
    };
    let mut g = Grid::default();
    let header = row(4, true)?;
    let count = header[0].parse::<i32>().map_err(|_| "Cube 原子数不正确")?;
    let atoms = count.unsigned_abs() as usize;
    if !(1..=MAX_ATOMS).contains(&atoms) {
        return Err("Cube 仅支持 1 至 10000 个原子".into());
    }
    if header.get(4).is_some_and(|s| *s != "1") {
        return Err("只支持单一标量场 Cube".into());
    }
    g.origin = xyz(&header[1..])?;
    let mut sign = 0;
    for i in 0..3 {
        let line = row(4, false)?;
        let n = line[0].parse::<i32>().map_err(|_| "Cube 轴长度无效")?;
        if !(2..=1024).contains(&n.unsigned_abs()) || i > 0 && n.signum() != sign {
            return Err("Cube 各轴点数应为 2 至 1024，且长度单位应一致".into());
        }
        sign = n.signum();
        g.dims[i] = n.unsigned_abs() as usize;
        g.axes[i] = xyz(&line[1..])?;
    }
    let points = g.dims.iter().product::<usize>();
    if points > MAX_POINTS {
        return Err("网格不能超过 2,097,152 个点，请降低分辨率".into());
    }
    let unit = if sign > 0 { BOHR } else { 1.0 };
    for v in g.origin.iter_mut().chain(g.axes.iter_mut().flatten()) {
        *v *= unit
    }
    let [a, b, c] = g.axes;
    let volume = a[0] * (b[1] * c[2] - b[2] * c[1])
        + a[1] * (b[2] * c[0] - b[0] * c[2])
        + a[2] * (b[0] * c[1] - b[1] * c[0]);
    if !volume.is_finite() || volume.abs() < 1e-15 {
        return Err("Cube 网格轴无效或共面".into());
    }
    for _ in 0..atoms {
        let line = row(5, false)?;
        let atomic_number = line[0]
            .parse::<u8>()
            .ok()
            .filter(|n| (1..=118).contains(n))
            .ok_or("Cube 元素序号无效")?;
        number(line[1])?;
        let [x, y, z] = xyz(&line[2..])?.map(|x| x * unit);
        g.atoms.push(Atom {
            atomic_number,
            x,
            y,
            z,
        });
    }
    let mut values = lines.flat_map(str::split_ascii_whitespace);
    if count < 0 {
        if values.next() != Some("1") {
            return Err("请导入只含一个轨道的 Cube".into());
        }
        g.orbital = Some(
            values
                .next()
                .and_then(|s| s.parse::<usize>().ok())
                .filter(|&n| n > 0)
                .ok_or("Cube 轨道编号不正确")?,
        );
    }
    g.values.reserve_exact(points);
    for _ in 0..points {
        let value = number(values.next().ok_or("Cube 网格数据不完整")?)? as f32;
        if !value.is_finite() {
            return Err("Cube 网格数据超出显示范围".into());
        }
        g.values.push(value)
    }
    if values.next().is_some() {
        return Err("Cube 网格数据多于声明点数".into());
    }
    Ok(g)
}

use std::os::windows::{
    ffi::OsStrExt,
    fs::{MetadataExt, OpenOptionsExt},
    process::CommandExt,
};
use windows_sys::Win32::{
    Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
    },
    System::Threading::CREATE_NO_WINDOW,
};
const MAX_CHK: u64 = 512 * MIB;
const MAX_FCHK: u64 = 1024 * MIB;
fn io_error(e: io::Error) -> String {
    e.to_string()
}
fn wide(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain([0]).collect()
}

fn local(path: &Path) -> Result<()> {
    let text = path.to_str().ok_or("无法识别文件名")?;
    if !path.is_absolute()
        || !text.as_bytes()[0].is_ascii_alphabetic()
        || !text[1..].starts_with(":\\")
        || text[3..].split('\\').any(|name| {
            let stem = name
                .split('.')
                .next()
                .unwrap_or("")
                .trim_end()
                .to_ascii_uppercase();
            name.is_empty()
                || name.ends_with([' ', '.'])
                || name.contains([':', '/', '*', '?', '"', '<', '>', '|'])
                || matches!(
                    stem.as_str(),
                    "NUL" | "CON" | "AUX" | "PRN" | "CONIN$" | "CONOUT$"
                )
                || (stem.starts_with("LPT") || stem.starts_with("COM"))
                    && stem.chars().count() == 4
                    && stem.ends_with(|c: char| c.is_numeric())
        })
    {
        return Err("请只选择本机普通文件，不接受设备路径、共享路径或数据流".into());
    }
    if !matches!(
        unsafe { GetDriveTypeW(wide(Path::new(&text[..3])).as_ptr()) },
        2 | 3
    ) {
        return Err("请选择本机磁盘上的文件".into());
    }
    for p in path.ancestors() {
        match fs::symlink_metadata(p) {
            Ok(m) if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 => {
                return Err("网格处理不接受链接或重解析点".into())
            }
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(io_error(e)),
            _ => {}
        }
    }
    Ok(())
}
fn open_file(path: &Path, max: u64) -> Result<File> {
    local(path)?;
    let f = File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(io_error)?;
    let meta = f.metadata().map_err(io_error)?;
    if !meta.is_file()
        || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || meta.len() == 0
        || meta.len() > max
    {
        return Err(format!("请选择非空的本地普通文件，上限 {} MiB", max / MIB));
    }
    Ok(f)
}
fn read_cube(file: File) -> Result<Grid> {
    let mut data = Vec::new();
    file.take(MAX_CUBE + 1)
        .read_to_end(&mut data)
        .map_err(io_error)?;
    if data.len() as u64 > MAX_CUBE {
        return Err("Cube 文件超过 64 MiB".into());
    }
    let mut lines = data.splitn(3, |&b| b == b'\n');
    lines.next();
    lines.next();
    let rest = std::str::from_utf8(lines.next().ok_or("Cube 缺少文件头")?)
        .map_err(|_| "Cube 应为文本格式")?;
    parse_cube(&format!("\n\n{rest}"))
}
fn valid_kind(kind: &str) -> bool {
    matches!(
        kind,
        "homo" | "lumo" | "betaHomo" | "betaLumo" | "esp" | "density" | "spin" | "cube"
    )
}

#[derive(Default)]
struct Meta {
    atoms: usize,
    alpha: Option<usize>,
    beta: Option<usize>,
    alpha_orbitals: usize,
    beta_orbitals: usize,
    separate: bool,
    spin_density: bool,
}
impl Meta {
    fn orbital(&self, kind: &str) -> Result<(&'static str, usize)> {
        let beta = kind.starts_with("beta");
        let occupied =
            if beta { self.beta } else { self.alpha }.ok_or("FCHK 缺少对应自旋的电子数")?;
        let n = occupied
            .checked_add(usize::from(kind.to_ascii_lowercase().ends_with("lumo")))
            .ok_or("轨道编号溢出")?;
        let (channel, available) = if !self.separate {
            ("MO", self.alpha_orbitals)
        } else if beta {
            ("BMO", self.beta_orbitals)
        } else {
            ("AMO", self.alpha_orbitals)
        };
        if n == 0 || n > available {
            return Err("此检查点不包含所选的占据或虚轨道".into());
        }
        Ok((channel, n))
    }
}
fn metadata(mut reader: impl BufRead) -> Result<Meta> {
    let mut m = Meta::default();
    let mut line = Vec::new();
    for index in 0.. {
        line.clear();
        if (&mut reader)
            .take(8193)
            .read_until(b'\n', &mut line)
            .map_err(io_error)?
            == 0
        {
            break;
        }
        if line.len() > 8192 || line.contains(&0) {
            return Err("不是受支持的文本 FCHK".into());
        }
        if index < 2 || !line[0].is_ascii_alphabetic() {
            continue;
        }
        let Ok(s) = std::str::from_utf8(&line) else {
            continue;
        };
        let value = || {
            s.split_ascii_whitespace()
                .next_back()
                .and_then(|s| s.parse::<usize>().ok())
                .ok_or("FCHK 数值字段无效")
        };
        if s.starts_with("Number of atoms ") {
            m.atoms = value()?
        } else if s.starts_with("Number of alpha electrons ") {
            m.alpha = Some(value()?)
        } else if s.starts_with("Number of beta electrons ") {
            m.beta = Some(value()?)
        } else if s.starts_with("Alpha Orbital Energies ") {
            m.alpha_orbitals = value()?
        } else if s.starts_with("Beta Orbital Energies ") {
            m.beta_orbitals = value()?
        } else if s.starts_with("Beta MO coefficients ") {
            m.separate = true
        } else if s.starts_with("Spin SCF Density ") {
            m.spin_density = true
        }
    }
    if !(1..=MAX_ATOMS).contains(&m.atoms) || m.alpha.is_none() || m.beta.is_none() {
        return Err("FCHK 缺少有效原子数或电子数".into());
    }
    Ok(m)
}

use std::{
    process::{Command, Stdio},
    time::{Duration, Instant},
};
fn space(dir: &Path, bytes: u64) -> Result<()> {
    let mut available = 0;
    if unsafe {
        GetDiskFreeSpaceExW(
            wide(dir).as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(io_error(io::Error::last_os_error()));
    }
    if available < bytes + 512 * MIB {
        return Err("网格临时盘空间不足，扣除转换文件后需预留 512 MiB".into());
    }
    Ok(())
}

// Only these two trusted siblings of the selected Gaussian installation may run.
enum Utility {
    Formchk,
    Cubegen,
}
struct Work<'a> {
    install: &'a Path,
    dir: &'a Path,
    started: Instant,
}
impl Work<'_> {
    fn utility(&self, program: Utility, args: &[&str], output: &str, limit: u64) -> Result<()> {
        let tool = match program {
            Utility::Formchk => "formchk.exe",
            Utility::Cubegen => "cubegen.exe",
        };
        let path = self.install.join(tool);
        let _protected = open_file(&path, 512 * MIB)?;
        let console_name = self.dir.join(format!("{output}.log"));
        let console = File::create_new(&console_name).map_err(io_error)?;
        let mut child = Command::new(&path)
            .args(args)
            .current_dir(self.dir)
            .creation_flags(CREATE_NO_WINDOW)
            .env("GAUSS_EXEDIR", self.install)
            .env("GAUSS_SCRDIR", self.dir)
            .env("TMP", self.dir)
            .env("TEMP", self.dir)
            .env("GAUSS_MEMDEF", "256MB")
            .env("PATH", self.install)
            .stdin(Stdio::null())
            .stdout(console.try_clone().map_err(io_error)?)
            .stderr(console)
            .spawn()
            .map_err(|e| format!("无法启动 {tool}。{e}"))?;
        let output_path = self.dir.join(output);
        let fail = loop {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => return Ok(()),
                Ok(Some(status)) => {
                    return Err(format!(
                        "{tool} 转换失败（{status}），请核对检查点是否完整、是否包含所选数据"
                    ))
                }
                Err(e) => break io_error(e),
                Ok(None) => {}
            }
            if self.started.elapsed() >= Duration::from_secs(120) {
                break "生成网格超时（120 秒），请选用较小的体系".to_string();
            }
            if fs::metadata(&output_path).is_ok_and(|m| m.len() > limit) {
                break format!("{tool} 输出超过 {} MiB", limit / MIB);
            }
            if fs::metadata(&console_name).is_ok_and(|m| m.len() > MIB) {
                break format!("{tool} 控制台输出过多，转换已停止");
            }
            if let Err(e) = space(self.dir, 0) {
                break e;
            }
            std::thread::sleep(Duration::from_millis(100))
        };
        child
            .kill()
            .map_err(|e| format!("{fail}，停止 {tool} 时失败。{e}"))?;
        child.wait().map_err(io_error)?;
        Err(fail)
    }
    fn field(&self, key: &str, out: &str) -> Result<Grid> {
        self.utility(
            Utility::Cubegen,
            &["1", key, "source.fchk", out, "64", "h"],
            out,
            MAX_CUBE,
        )?;
        read_cube(open_file(&self.dir.join(out), MAX_CUBE)?)
    }
    fn generate(&self, kind: &str, source: &mut File, binary: bool) -> Result<Grid> {
        let bytes = source.metadata().map_err(io_error)?.len();
        space(
            self.dir,
            bytes + 2 * MAX_CUBE + if binary { MAX_FCHK } else { 0 },
        )?;
        let path = self
            .dir
            .join(if binary { "source.chk" } else { "source.fchk" });
        {
            let mut copy = File::create_new(path).map_err(io_error)?;
            if io::copy(&mut source.take(bytes + 1), &mut copy).map_err(io_error)? != bytes {
                return Err("检查点在复制时发生变化".into());
            }
            copy.flush().map_err(io_error)?;
        }
        if binary {
            // The local G16W formchk treats "-3" as the input filename.
            self.utility(
                Utility::Formchk,
                &["source.chk", "source.fchk"],
                "source.fchk",
                MAX_FCHK,
            )?;
        }
        let meta = metadata(BufReader::new(open_file(
            &self.dir.join("source.fchk"),
            MAX_FCHK,
        )?))?;
        let mut grid = match kind {
            "homo" | "lumo" | "betaHomo" | "betaLumo" => {
                let (channel, index) = meta.orbital(kind)?;
                let mut field = self.field(&format!("{channel}={index}"), "field.cube")?;
                if field.orbital.is_some_and(|n| n != index) {
                    return Err("生成的轨道编号与检查点不符".into());
                }
                field.orbital = Some(index);
                let spin = if kind.starts_with("beta") { "β" } else { "α" };
                let basis = if meta.separate {
                    "独立自旋轨道"
                } else {
                    "共享空间轨道"
                };
                field.note = format!("{spin} 自旋 · {basis} · 第 {index} 轨道");
                field
            }
            "density" | "esp" => {
                let mut field = self.field("Density=SCF", "field.cube")?;
                field.note = "SCF 电子密度".into();
                if kind == "esp" {
                    field.attach(self.field("Potential=SCF", "potential.cube")?)?;
                    field.note = "SCF 静电势映射到同网格的电子密度等值面".into();
                }
                field
            }
            "spin" => {
                if !meta.spin_density {
                    return Err("检查点没有 Spin SCF Density，无法生成自旋密度".into());
                }
                let mut field = self.field("Spin=SCF", "field.cube")?;
                field.note = "SCF 自旋密度（α − β）".into();
                field
            }
            _ => return Err("不支持的电子网格类型".into()),
        };
        if grid.atoms.len() != meta.atoms {
            return Err("网格原子数与检查点不一致".into());
        }
        grid.kind = kind.into();
        Ok(grid)
    }
}
fn load_grid(kind: &str, path: &Path, base: &Path, exe: Option<&Path>) -> Result<Grid> {
    if !valid_kind(kind) {
        return Err("不支持的网格类型".into());
    }
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("无法识别文件名")?
        .to_owned();
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut grid = if kind == "cube" {
        if !matches!(ext.as_str(), "cube" | "cub") {
            return Err("请选择 .cube 或 .cub 文件".into());
        }
        let mut field = read_cube(open_file(path, MAX_CUBE)?)?;
        field.kind = kind.into();
        field.note = "外部 Cube · 请核对原文件的物理量与数值单位".into();
        field
    } else {
        let binary = match ext.as_str() {
            "chk" => true,
            "fchk" => false,
            _ => return Err("请选择 .chk 或 .fchk 文件".into()),
        };
        let mut source = open_file(path, if binary { MAX_CHK } else { MAX_FCHK })?;
        let exe = exe.ok_or("请先选择 Gaussian 16 安装位置")?;
        local(exe)?;
        let install = exe.parent().ok_or("无效的 Gaussian 安装路径")?;
        let root = base.join("grids");
        local(&root)?;
        fs::create_dir_all(&root).map_err(io_error)?;
        let work = tempfile::Builder::new()
            .prefix("grid-")
            .tempdir_in(&root)
            .map_err(io_error)?;
        local(work.path())?;
        let runner = Work {
            install,
            dir: work.path(),
            started: Instant::now(),
        };
        let result = runner.generate(kind, &mut source, binary);
        work.close()
            .map_err(|e| format!("无法清理网格临时目录。{e}"))?;
        result?
    };
    grid.name = name;
    Ok(grid)
}

use std::sync::atomic::{AtomicBool, Ordering};
static BUSY: AtomicBool = AtomicBool::new(false);

pub(crate) fn busy() -> bool {
    BUSY.load(Ordering::Acquire)
}

struct Conversion;
impl Conversion {
    fn begin() -> Result<Self> {
        BUSY.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| "正在处理另一份网格，请稍后再试".into())
    }
}
impl Drop for Conversion {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release)
    }
}

#[tauri::command]
pub async fn choose_grid(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::Desktop>,
    kind: String,
) -> Result<Option<Grid>> {
    let request = Conversion::begin()?;
    state.require_interactive()?;
    if !valid_kind(&kind) {
        return Err("不支持的网格类型".into());
    }
    let cube = kind == "cube";
    let dialog = rfd::AsyncFileDialog::new().set_parent(&window);
    let dialog = if cube {
        dialog
            .set_title("选择单一数据场 Cube")
            .add_filter("Cube", &["cube", "cub"])
    } else {
        dialog
            .set_title("选择 Gaussian 检查点")
            .add_filter("Gaussian", &["chk", "fchk"])
    };
    let Some(selected) = dialog.pick_file().await else {
        return Ok(None);
    };
    let path = selected.path().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        // Even if the webview drops its invocation, keep the reservation
        // until the converter has exited and its temporary directory is gone.
        let _held = request;
        let base = crate::native_jobs::profile()?;
        let exe = if cube {
            None
        } else {
            let exe = crate::native_jobs::checked_exe(&base)?;
            crate::solver::local(&exe)?;
            crate::solver::local(&base.join("grids"))?;
            Some(exe)
        };
        load_grid(&kind, &path, &base, exe.as_deref()).map(Some)
    })
    .await
    .map_err(|e| format!("网格处理线程异常。{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_grid_request_from_picker_until_worker_exit() {
        assert!(!busy());
        let picker = Conversion::begin().unwrap();
        assert!(busy());
        assert!(Conversion::begin().is_err());
        drop(picker);
        assert!(!busy());
        let request = Conversion::begin().unwrap();
        let result = std::thread::spawn(move || -> Result<()> {
            let _held = request;
            assert!(busy());
            assert!(Conversion::begin().is_err());
            Err("conversion failed".into())
        })
        .join()
        .unwrap();
        assert!(result.is_err());
        assert!(!busy());
        drop(Conversion::begin().unwrap());
        assert!(!busy());
    }
    use std::path::PathBuf;
    const SAMPLE:&str="title\ncomment\n-1 -2 0 0 1\n2 1 0 0\n2 0 1 0\n2 0 0 1\n8 8 0 1 2\n1 5\n0.1D+01 -2 3 4 5 6 7 8\n";

    #[test]
    fn orbital_and_coordinates() {
        let g = parse_cube(SAMPLE).unwrap();
        assert_eq!(g.dims, [2, 2, 2]);
        assert_eq!(g.origin, [-2.0 * BOHR, 0., 0.]);
        assert_eq!(g.atoms[0].z, 2.0 * BOHR);
        assert_eq!(g.atoms[0].atomic_number, 8);
        assert_eq!(g.orbital, Some(5));
        assert_eq!(g.values, [1., -2., 3., 4., 5., 6., 7., 8.]);
        let ang = SAMPLE
            .replace("\n2 ", "\n-2 ")
            .replace("-1 -2 0 0 1", "1 -2 0 0")
            .replace("\n1 5\n", "\n");
        let g = parse_cube(&ang).unwrap();
        assert_eq!(g.origin, [-2., 0., 0.]);
        assert_eq!(g.orbital, None);
    }
    #[test]
    fn invalid_or_ambiguous_cubes_never_render() {
        for (from, to) in [
            ("1 5\n", "2 5 6\n"),
            ("7 8", "7"),
            ("7 8", "7 8 9"),
            ("7 8", "7 NaN"),
            ("7 8", "7 1e99"),
            ("2 1 0 0", "-2 1 0 0"),
            ("2 1 0 0", "2 0 1 0"),
            ("2 1 0 0", "20000 1 0 0"),
            ("-1 -2 0 0 1", "-1 -2 0 0 2"),
            ("8 8 0 1 2", "999 0 0 0 0"),
            ("2 1 0 0", "2 Inf 0 0"),
        ] {
            assert!(parse_cube(&SAMPLE.replace(from, to)).is_err(), "{to}");
        }
    }
    #[test]
    fn esp_fields_must_refer_to_the_same_atoms_and_lattice() {
        let mut first = parse_cube(SAMPLE).unwrap();
        assert!(first
            .attach(parse_cube(&SAMPLE.replace("2 1 0 0", "2 1.001 0 0")).unwrap())
            .is_err());
        assert!(first
            .attach(parse_cube(&SAMPLE.replace("8 8 0 1 2", "8 8 0 2 2")).unwrap())
            .is_err());
        first.attach(parse_cube(SAMPLE).unwrap()).unwrap();
        assert_eq!(first.potential.unwrap(), first.values);
    }

    #[test]
    fn paths_and_modes_are_not_freeform() {
        for path in [
            r"\\host\data\a.chk",
            r"C:\x\..\a.chk",
            r"C:\x\hidden:copy.chk",
            r"C:\x\LPT1.chk",
            r"\\?\C:\x\ok.chk",
            r"a.chk",
        ] {
            assert!(local(Path::new(path)).is_err(), "{path}");
        }
        for bad in ["cmd.exe", "density=scf", "homo ..", "MO=All", ""] {
            assert!(!valid_kind(bad))
        }
        assert!(valid_kind("homo"));
    }
    #[test]
    fn orbital_selection_tracks_spin_and_available_virtuals() {
        let header="Job\nSP UHF\nNumber of atoms I 1\nNumber of alpha electrons I 5\nNumber of beta electrons I 4\nAlpha Orbital Energies R N= 6\nBeta Orbital Energies R N= 6\nBeta MO coefficients R N= 36\n";
        let data = metadata(header.as_bytes()).unwrap();
        assert_eq!(data.orbital("homo").unwrap(), ("AMO", 5));
        assert_eq!(data.orbital("betaLumo").unwrap(), ("BMO", 5));
        assert_eq!(data.orbital("lumo").unwrap(), ("AMO", 6));
        assert!(metadata(header.replace("I 5", "I 6").as_bytes())
            .unwrap()
            .orbital("lumo")
            .is_err());
        assert!(metadata(b"unrelated\ntext\n".as_slice()).is_err());
    }

    #[test]
    fn reading_a_selected_local_cube_requires_no_installation_or_workdir() {
        let tmp = tempfile::tempdir().unwrap();
        let original = tmp.path().join("水 1.CuBe");
        fs::write(&original, SAMPLE).unwrap();
        let base = tmp.path().join("data");
        let cube = load_grid("cube", &original, &base, None).unwrap();
        assert_eq!(cube.name, "水 1.CuBe");
        assert_eq!(cube.values.len(), 8);
        assert!(!base.exists());
        assert!(load_grid("density", &original, &base, None).is_err());
        let misleading = tmp.path().join("fake.cube.bat");
        fs::write(&misleading, SAMPLE).unwrap();
        assert!(load_grid("cube", &misleading, &base, None).is_err());
        assert_eq!(fs::read_to_string(original).unwrap(), SAMPLE);
    }

    #[test]
    #[ignore = "runs Gaussian utilities with ORBNEST_TEST_G16 and ORBNEST_GRID_TEST_CHK (water)"]
    fn water_grid() {
        let source = PathBuf::from(std::env::var_os("ORBNEST_GRID_TEST_CHK").unwrap());
        let temp = crate::native_jobs::test_workdir();
        let exe = &crate::native_jobs::test_g16();
        let fchk = temp.path().join("水 分子.fchk");
        fs::copy(&source, temp.path().join("source.chk")).unwrap();
        let work = Work {
            dir: temp.path(),
            install: exe.parent().unwrap(),
            started: Instant::now(),
        };
        work.utility(
            Utility::Formchk,
            &["source.chk", "source.fchk"],
            "source.fchk",
            MAX_FCHK,
        )
        .unwrap();
        fs::copy(temp.path().join("source.fchk"), &fchk).unwrap();
        let before = fs::read(&fchk).unwrap();
        let m = metadata(before.as_slice()).unwrap();
        let l = load_grid("lumo", &fchk, temp.path(), Some(exe)).unwrap();
        assert_eq!(l.orbital, Some(6));
        let d = load_grid("density", &fchk, temp.path(), Some(exe)).unwrap();
        assert!(d.values.iter().any(|&v| v > 0.002));
        let s = load_grid("spin", &fchk, temp.path(), Some(exe));
        if m.spin_density {
            assert!(s.is_ok())
        } else {
            assert!(s.unwrap_err().contains("Spin SCF Density"))
        }
        println!("Water spin-density field available: {}", m.spin_density);
        assert_eq!(fs::read(&fchk).unwrap(), before);
        let g = load_grid("homo", &source, temp.path(), Some(exe)).unwrap();
        assert_eq!(g.atoms.len(), 3);
        assert_eq!(g.orbital, Some(5));
        println!("HOMO {:?}, points {}", g.dims, g.values.len());
        let e = load_grid("esp", &source, temp.path(), Some(exe)).unwrap();
        assert_eq!(e.values, d.values);
        assert_eq!(e.values.len(), e.potential.unwrap().len());
        println!("ESP {:?}", e.dims);
        let b = load_grid("betaLumo", &source, temp.path(), Some(exe)).unwrap();
        assert_eq!(b.orbital, Some(6));
        assert_eq!(fs::read_dir(temp.path().join("grids")).unwrap().count(), 0);
    }

    #[test]
    #[ignore = "runs Gaussian utilities with ORBNEST_TEST_G16 and ORBNEST_GRID_TEST_RADICAL"]
    fn open_shell_grid() {
        let source = PathBuf::from(std::env::var_os("ORBNEST_GRID_TEST_RADICAL").unwrap());
        let temp = crate::native_jobs::test_workdir();
        let exe = &crate::native_jobs::test_g16();
        let spin = load_grid("spin", &source, temp.path(), Some(exe)).unwrap();
        assert!(spin.values.iter().any(|v| *v > 0.0));
        assert!(spin.values.iter().any(|v| *v < 0.0));
        println!(
            "Spin {:?}, {} atoms, min {}, max {}",
            spin.dims,
            spin.atoms.len(),
            spin.values.iter().copied().fold(f32::INFINITY, f32::min),
            spin.values
                .iter()
                .copied()
                .fold(f32::NEG_INFINITY, f32::max)
        );
        let a = load_grid("homo", &source, temp.path(), Some(exe)).unwrap();
        let b = load_grid("betaHomo", &source, temp.path(), Some(exe)).unwrap();
        let c = load_grid("betaLumo", &source, temp.path(), Some(exe)).unwrap();
        assert_ne!(a.orbital, b.orbital);
        assert_eq!(b.orbital.unwrap() + 1, c.orbital.unwrap());
        assert_ne!(a.values, b.values);
        assert_ne!(b.values, c.values);
        println!(
            "alpha HOMO {:?}, beta HOMO {:?}, beta LUMO {:?}",
            a.orbital, b.orbital, c.orbital
        );
        assert_eq!(fs::read_dir(temp.path().join("grids")).unwrap().count(), 0);
    }
}
