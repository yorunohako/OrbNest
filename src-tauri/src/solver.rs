//! Execute one trusted local installation, with no paths resolved from the imported deck.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::os::windows::{
    ffi::OsStrExt,
    fs::{MetadataExt, OpenOptionsExt},
    io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::*,
    Storage::FileSystem::{GetDiskFreeSpaceExW, FILE_ATTRIBUTE_REPARSE_POINT, FILE_SHARE_READ},
    System::{
        JobObjects::*,
        SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
        Threading::*,
    },
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Resources {
    pub cores: usize,
    pub memory_bytes: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum CheckpointMode {
    None,
    Inherit,
    Restart,
}

struct Link0<'a> {
    body: &'a str,
    cpu: Option<&'a str>,
    mem: Option<&'a str>,
    mem_text: String,
    requested: Resources,
    has_old: bool,
}

fn link0(input: &str) -> Result<Link0<'_>, String> {
    if input.len() > 64 * 1024 * 1024 {
        return Err("单份 GJF 不得超过 64 MB".into());
    }
    if input
        .bytes()
        .any(|b| b.is_ascii_control() && !matches!(b, b'\t' | b'\n' | b'\r'))
    {
        return Err("GJF 含不支持的控制字符，请检查换行".into());
    }
    let mut body = input
        .strip_prefix('\u{feff}')
        .unwrap_or(input)
        .trim_ascii_start();
    let (mut cpu, mut mem, mut chk, mut old) = (None, None, None, None);
    while let Some(line) = body.strip_prefix('%') {
        let (header, rest) = line.split_once('\n').ok_or("缺少计算关键词")?;
        let (key, value) = header.split_once('=').ok_or("Link 0 指令格式不受支持")?;
        let target = match key.trim_ascii().to_ascii_lowercase().as_str() {
            "nprocshared" | "nproc" => &mut cpu,
            "mem" => &mut mem,
            "chk" => &mut chk,
            "oldchk" => &mut old,
            _ => return Err("只允许 %nprocshared、%nproc、%mem、%chk 和 %oldchk".into()),
        };
        if value.trim_ascii().is_empty() || target.replace(value.trim_ascii()).is_some() {
            return Err("Link 0 参数为空或重复".into());
        }
        body = rest.trim_start_matches([' ', '\t']);
    }
    let n = cpu
        .unwrap_or("1")
        .parse::<usize>()
        .map_err(|_| "核数必须为正整数")?;

    if n == 0 {
        return Err("核数必须为正整数".into());
    }
    if !body.starts_with('#') {
        return Err("缺少 # 计算关键词".into());
    }
    let (mem_text, memory_bytes) = memory(mem.unwrap_or("256MB"))?;
    Ok(Link0 {
        body,
        cpu,
        mem,
        mem_text,
        requested: Resources {
            cores: n,
            memory_bytes,
        },
        has_old: old.is_some(),
    })
}

pub fn resources(input: &str) -> Result<Resources, String> {
    Ok(link0(input)?.requested)
}

// Edit only the original Link 0 operand spans. The archived source, line
// endings, case, route, geometries and all trailing cards remain untouched.
pub fn with_resources(input: &str, allocation: Resources) -> Result<String, String> {
    if allocation.cores == 0
        || allocation.memory_bytes == 0
        || !allocation.memory_bytes.is_multiple_of(1 << 20)
    {
        return Err("分配核数须为正，内存须为正整数 MB".into());
    }
    let link = link0(input)?;
    let mut output = input.to_string();
    let eol = if input.contains("\r\n") { "\r\n" } else { "\n" };
    let mut missing = String::new();
    let mut edits = Vec::new();
    for (key, old, value) in [
        ("nprocshared", link.cpu, allocation.cores.to_string()),
        (
            "mem",
            link.mem,
            format!("{}MB", allocation.memory_bytes >> 20),
        ),
    ] {
        if let Some(old) = old {
            let start = old.as_ptr() as usize - input.as_ptr() as usize;
            edits.push((start..start + old.len(), value));
        } else {
            missing.push_str(&format!("%{key}={value}{eol}"));
        }
    }
    output.insert_str(input.len() - link.body.len(), &missing);
    edits.sort_by_key(|e| std::cmp::Reverse(e.0.start));
    for (range, value) in edits {
        output.replace_range(range, &value)
    }
    Ok(output)
}

fn memory(value: &str) -> Result<(String, u64), String> {
    let normalized = value.to_ascii_uppercase();
    let (number, unit) =
        normalized.split_at(normalized.bytes().take_while(u8::is_ascii_digit).count());
    let n = number.parse::<u64>().map_err(|_| "内存必须是正整数")?;
    let unit = unit.trim_start();
    let shift = match unit {
        "KB" => 10,
        "MB" => 20,
        "GB" => 30,
        "TB" => 40,
        "" => 3,
        "KW" => 13,
        "MW" => 23,
        "GW" => 33,
        "TW" => 43,
        _ => return Err("不支持的 %mem 单位，可用 MB、GB 或 MW 等".into()),
    };
    let bytes = n
        .checked_mul(1u64 << shift)
        .filter(|&b| b != 0)
        .ok_or("内存数值无效或过大")?;
    Ok((format!("{n}{unit}"), bytes))
}

// Gaussian 16W can interpret an integer X as a freeze flag. Only touch a
// wholly numeric Cartesian block, and keep exact input precision and all
// supplemental cards. An ambiguous block (including a Z-matrix) stays intact.
fn cartesian_copy(body: &str, tagged: bool) -> Option<String> {
    let mut block = String::new();
    let mut changed = false;
    for line in body.split_inclusive('\n') {
        if line.trim().is_empty() {
            break;
        }
        let values: Vec<_> = line.split_ascii_whitespace().take(6).collect();
        let (atom, freeze, coords) = match values.as_slice() {
            [atom, coords @ ..] if coords.len() == 3 => (*atom, None, coords),
            [atom, flag, coords @ ..] if coords.len() == 3 && matches!(*flag, "0" | "-1") => {
                (*atom, Some(*flag), coords)
            }
            _ => return None,
        };
        if !tagged && !atom.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return None;
        }
        block.push_str(atom);
        if let Some(flag) = freeze {
            block.push(' ');
            block.push_str(flag)
        }
        for x in coords {
            if !x
                .replace(['D', 'd'], "E")
                .parse::<f64>()
                .is_ok_and(f64::is_finite)
            {
                return None;
            }
            block.push(' ');
            block.push_str(x);
            if !x.contains(['.', 'E', 'D', 'e', 'd']) {
                block.push_str(".0");
                changed = true
            }
        }
        block.push('\n');
    }
    block.pop();
    changed.then_some(block)
}

// Consume one blank-line-delimited block without rebuilding the input text.
fn section<'a>(input: &mut &'a str, name: &str) -> Result<&'a str, String> {
    let start = input.trim_start();
    let length = start
        .split_inclusive('\n')
        .take_while(|s| !s.trim().is_empty())
        .map(str::len)
        .sum();
    let (card, rest) = start.split_at(length);
    if card.is_empty() {
        return Err(format!("缺少{name}"));
    }
    *input = rest;
    Ok(card.trim_end())
}

fn numeric(value: &str) -> Option<f64> {
    value
        .replace(['d', 'D'], "E")
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
}

fn number(value: &str) -> bool {
    numeric(value).is_some()
}

fn fields(line: &str) -> impl Iterator<Item = &str> {
    line.split([',', ' ', '\t']).filter(|s| !s.is_empty())
}

fn check_constraints(card: &str, atoms: usize) -> Result<(), String> {
    for line in card.lines() {
        let mut args = fields(line);
        let count = match args
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase()
            .as_str()
        {
            "X" => 1,
            "B" => 2,
            "A" => 3,
            "D" => 4,
            _ => continue,
        };
        let mut ids = Vec::new();
        for _ in 0..count {
            let token = args.next().ok_or("ModRedundant 缺少原子编号")?;
            if token == "*" {
                continue;
            }
            let id = token
                .parse::<usize>()
                .map_err(|_| "ModRedundant 原子编号须为正整数")?;
            if id == 0 || (atoms > 0 && id > atoms) || ids.contains(&id) {
                return Err("ModRedundant 的原子编号重复或越界".into());
            }
            ids.push(id);
        }
        if args.next().is_some_and(|s| s.eq_ignore_ascii_case("s"))
            && !(args
                .next()
                .is_some_and(|v| v.parse::<usize>().is_ok_and(|n| n > 0))
                && args.next().and_then(numeric).is_some_and(|x| x != 0.0))
        {
            return Err("ModRedundant 扫描需要正整数步数和非零步长".into());
        }
    }
    Ok(())
}

fn check_nbo(card: &str) -> Result<(), String> {
    let mut parts = card.split_ascii_whitespace();
    let mut options = std::collections::HashSet::new();
    if !card.contains('\n')
        && parts.next().is_some_and(|s| s.eq_ignore_ascii_case("$NBO"))
        && parts
            .next_back()
            .is_some_and(|s| s.eq_ignore_ascii_case("$END"))
    {
        for item in parts {
            let item = item.to_ascii_uppercase();
            if !matches!(item.as_str(), "BNDIDX" | "DIPOLE" | "RESONANCE" | "3CBOND")
                || !options.insert(item)
            {
                return Err("NBORead 仅允许 BNDIDX、DIPOLE、RESONANCE 和 3CBOND，各一次".into());
            }
        }
        if !options.is_empty() {
            return Ok(());
        }
    }
    Err("请使用单行 $NBO 选项 $END".into())
}

fn check_scan(coords: &str, card: &str) -> Result<(), String> {
    if coords
        .lines()
        .next()
        .is_none_or(|l| l.split_ascii_whitespace().count() != 1)
    {
        return Err("刚性 Scan 需要 Z 矩阵".into());
    }
    let mut active = false;
    for line in card.lines() {
        if matches!(
            line.trim().to_ascii_lowercase().as_str(),
            "variables:" | "constants:" | "variables" | "constants"
        ) {
            continue;
        }
        let tokens: Vec<_> = line
            .split([' ', '\t', ',', '='])
            .filter(|s| !s.is_empty())
            .take(5)
            .collect();
        match tokens.as_slice() {
            [name, start, count, step]
                if number(start)
                    && numeric(step).is_some_and(|x| x != 0.0)
                    && count.parse::<usize>().is_ok_and(|n| n > 0)
                    && coords
                        .lines()
                        .flat_map(fields)
                        .any(|s| s.eq_ignore_ascii_case(name)) =>
            {
                active = true
            }
            [_, value] if number(value) => {}
            _ => return Err("请核对 Scan 的变量、起值、步数与步长".into()),
        }
    }
    if !active {
        return Err("Scan 缺少与 Z 矩阵对应的扫描变量".into());
    }
    Ok(())
}

fn check_tags(coords: &str, spec: &Protocol) -> Result<(), String> {
    let mut fragments = std::collections::HashSet::new();
    for atom in coords
        .lines()
        .filter_map(|s| s.split_ascii_whitespace().next())
    {
        if spec.amber {
            let mut parts = atom.splitn(3, '-');
            if !parts.next().is_some_and(|s| !s.is_empty())
                || !parts.next().is_some_and(|s| !s.is_empty())
                || parts.next().is_some_and(|s| !number(s))
            {
                return Err("AMBER 需为每个原子注明类型，填写电荷时请使用数值".into());
            }
        }
        if let Some(n) = spec.fragments {
            let id = atom
                .to_ascii_lowercase()
                .split_once("(fragment=")
                .and_then(|(_, s)| s.strip_suffix(')'))
                .and_then(|s| s.parse::<usize>().ok())
                .filter(|&i| i > 0 && i <= n)
                .ok_or("Counterpoise 需要逐原子指定 Fragment 编号")?;
            fragments.insert(id);
        }
    }
    if spec.fragments.is_some_and(|n| n != fragments.len()) {
        return Err("Counterpoise 片段数量和原子标记不符".into());
    }
    Ok(())
}

fn check_extra(spec: &Protocol, rest: &mut &str, atoms: usize) -> Result<(), String> {
    if spec.isotopes {
        let mut lines = section(rest, "ReadIsotopes 参数段")?.lines();
        let settings: Vec<_> = fields(lines.next().unwrap()).take(4).collect();
        if !(2..=3).contains(&settings.len())
            || !settings.iter().all(|s| numeric(s).is_some_and(|v| v > 0.0))
            || lines
                .clone()
                .any(|s| !numeric(s.trim()).is_some_and(|v| v > 0.0))
            || lines.clone().next().is_none()
            || (atoms != 0 && lines.count() != atoms)
        {
            return Err("请核对温度、压力、缩放系数和逐原子同位素质量".into());
        }
    }
    if spec.rdfreq {
        let frequencies = section(rest, "CPHF 入射频率或波长")?;
        for f in frequencies.lines().flat_map(fields) {
            let f = f.to_ascii_lowercase();
            let value = f
                .strip_suffix("nm")
                .or_else(|| f.strip_suffix("cm"))
                .or_else(|| f.strip_suffix("au"))
                .unwrap_or(&f);
            if !numeric(value).is_some_and(|n| n > 0.0 || (n == 0.0 && !f.ends_with("nm"))) {
                return Err("请核对 CPHF 的输入频率或波长".into());
            }
        }
    }
    for (needed, kind) in [(spec.gen, "Gen 基组段"), (spec.ecp, "ECP 赝势段")] {
        if needed {
            let card = section(rest, kind)?;
            if card.lines().next().and_then(|l| fields(l).last()) != Some("0")
                || card.lines().count() < 2
                || (kind == "Gen 基组段" && !card.ends_with("****") && !card.ends_with("++++"))
            {
                return Err(format!("请核对{kind}的元素、名称和结束标记"));
            }
        }
    }
    if spec.scrf {
        let solvent = section(rest, "SCRF=Read 溶剂参数段")?;
        if solvent.split(|c: char| !c.is_ascii_alphabetic()).any(|s| {
            matches!(
                s.to_ascii_lowercase().as_str(),
                "file" | "read" | "write" | "save" | "external" | "archive" | "output"
            )
        }) {
            return Err("SCRF=Read 仅支持内联溶剂参数，不接受文件指令".into());
        }
    }
    if spec.nbo {
        check_nbo(section(rest, "NBORead 指令段")?)?;
        if !rest.trim().is_empty() {
            return Err("NBORead 指令后不接受额外数据".into());
        }
    }
    Ok(())
}

// The colon and second theory are local to this exact two-layer grammar.
// No arbitrary route options, parameter cards or externally supplied paths.
fn oniom_route(words: &[String]) -> Result<Protocol, String> {
    let mut keys = std::collections::HashSet::new();
    for (i, w) in words.iter().enumerate() {
        if i == 0 && matches!(w.as_str(), "n" | "p" | "t") {
            continue;
        }
        let key = if let Some(level) = w.strip_prefix("oniom(").and_then(|s| s.strip_suffix(')')) {
            let (model, low) = level.split_once(':').ok_or("ONIOM 需要两层方法")?;
            let (high, basis) = model.split_once('/').ok_or("ONIOM 缺少高层基组")?;
            if !matches!(high, "hf" | "b3lyp" | "pbe1pbe" | "mp2")
                || !matches!(
                    basis,
                    "sto-3g"
                        | "3-21g"
                        | "6-31g"
                        | "6-31g(d)"
                        | "6-31g(d,p)"
                        | "6-31+g(d)"
                        | "def2svp"
                )
                || !matches!(low, "am1" | "pm3" | "pm6")
            {
                return Err("请使用支持的 ONIOM 高层方法、内置基组和低层半经验方法".into());
            }
            "oniom"
        } else if let Some((key, options)) = w.split_once('=') {
            let value = options
                .strip_prefix('(')
                .and_then(|s| s.strip_suffix(')'))
                .unwrap_or(options);
            match key {
                "geom" if options == "connectivity" => "geom",
                "scf"
                    if value.split(',').all(|v| {
                        matches!(v, "tight" | "xqc" | "qc")
                            || v.strip_prefix("maxcycle=").is_some_and(|s| {
                                s.bytes().all(|c| c.is_ascii_digit())
                                    && s.parse::<u32>().is_ok_and(|n| n > 0)
                            })
                    }) =>
                {
                    "scf"
                }
                "int" | "integral"
                    if matches!(
                        value.strip_prefix("grid=").unwrap_or(value),
                        "finegrid" | "ultrafine" | "superfinegrid"
                    ) =>
                {
                    "int"
                }
                _ => return Err("ONIOM 不支持该计算选项，请核对 SCF、积分和连接设置".into()),
            }
        } else {
            match w.as_str() {
                "sp" | "opt" | "freq" => w.as_str(),
                "nosymm" | "nosymmetry" => "nosymm",
                _ => return Err("ONIOM 仅支持 SP、Opt、Freq 或 Opt Freq".into()),
            }
        };
        if !keys.insert(key) {
            return Err("ONIOM 关键词重复".into());
        }
    }
    let has_task = keys.contains("sp") ^ (keys.contains("opt") || keys.contains("freq"));
    if !keys.contains("oniom") || !keys.contains("geom") || !has_task {
        return Err("ONIOM 需指定计算任务及 Geom=Connectivity".into());
    }
    Ok(Protocol {
        oniom: true,
        ..Default::default()
    })
}

fn oniom_body(body: &str, mut rest: &str) -> Result<String, String> {
    if rest.contains(['/', ';']) {
        return Err("ONIOM 不允许其他路径或指令".into());
    }
    section(&mut rest, "ONIOM 标题")?;
    let molecule = section(&mut rest, "ONIOM 分层结构")?;
    let (state, coords) = molecule.split_once('\n').ok_or("缺少 ONIOM 分层坐标")?;
    let states = state
        .split_ascii_whitespace()
        .take(7)
        .map(str::parse::<i32>)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "ONIOM 电荷与多重度应为整数")?;
    if states.len() != 6 || states[1] <= 0 || states[3] <= 0 || states[2..4] != states[4..6] {
        return Err("ONIOM 需要三组电荷与多重度，后两组须一致".into());
    }
    struct Atom {
        carbon: bool,
        high: bool,
        cap: Option<usize>,
    }
    let mut atoms = Vec::new();
    let mut block = String::new();
    let mut electrons = [-i64::from(states[0]), -i64::from(states[2])];
    for line in coords.lines() {
        let row = line.split_ascii_whitespace().take(9).collect::<Vec<_>>();
        let [atom, freeze, x, y, z, layer, link @ ..] = row.as_slice() else {
            return Err("ONIOM 需要元素、冻结标志、三维坐标与 H/L 层标记".into());
        };
        let atomic_number = match atom.to_ascii_lowercase().as_str() {
            "h" => 1,
            "c" => 6,
            "n" => 7,
            "o" => 8,
            "f" => 9,
            "si" => 14,
            "p" => 15,
            "s" => 16,
            "cl" => 17,
            "br" => 35,
            _ => return Err("ONIOM 元素不受支持".into()),
        };
        if !matches!(*freeze, "0" | "-1") {
            return Err("ONIOM 冻结标志须为 0 或 -1".into());
        }
        let high = layer.eq_ignore_ascii_case("H");
        let cap = match link {
            [] if high || layer.eq_ignore_ascii_case("L") => None,
            [h, id] if layer.eq_ignore_ascii_case("L") && h.eq_ignore_ascii_case("H") => {
                Some(id.parse::<usize>().map_err(|_| "连接原子编号无效")?)
            }
            _ => return Err("ONIOM 只允许 H/L 两层，在低层边界原子后标注 H 和高层原子编号".into()),
        };
        electrons[0] += atomic_number;
        // Each validated boundary link adds one hydrogen to the high-layer model.
        electrons[1] += if high {
            atomic_number
        } else {
            i64::from(cap.is_some())
        };
        atoms.push(Atom {
            carbon: atomic_number == 6,
            high,
            cap,
        });
        block.push_str(atom);
        block.push(' ');
        block.push_str(freeze);
        for xyz in [x, y, z] {
            if !number(xyz) {
                return Err("ONIOM 坐标必须是有限数值".into());
            }
            block.push(' ');
            block.push_str(xyz);
            if !xyz.contains(['.', 'E', 'D', 'e', 'd']) {
                block.push_str(".0")
            }
        }
        for token in &row[5..] {
            block.push(' ');
            block.push_str(token)
        }
        block.push('\n');
    }
    if !atoms.iter().any(|a| a.high) || !atoms.iter().any(|a| !a.high) {
        return Err("ONIOM 的高层和低层都需要原子".into());
    }
    let connection = section(&mut rest, "ONIOM 连接表")?;
    if !rest.trim().is_empty() || connection.lines().count() != atoms.len() {
        return Err("ONIOM 只接受按原子顺序完整填写的连接表，不允许额外参数段".into());
    }
    for (i, line) in connection.lines().enumerate() {
        let mut fields = line.split_ascii_whitespace();
        if fields.next().and_then(|s| s.parse::<usize>().ok()) != Some(i + 1) {
            return Err("ONIOM 连接表行号不匹配".into());
        }
        let mut seen = std::collections::HashSet::new();
        while let Some(id) = fields.next() {
            let order = fields.next();
            let j = id
                .parse::<usize>()
                .ok()
                .filter(|&n| n > i + 1 && n <= atoms.len() && seen.insert(n))
                .ok_or("ONIOM 键的原子编号重复或越界")?
                - 1;
            let order = order
                .and_then(numeric)
                .filter(|v| matches!(*v, 1.0 | 2.0 | 3.0))
                .ok_or("ONIOM 键级应为 1、2 或 3")?;
            if atoms[i].high != atoms[j].high {
                let (low, high) = if atoms[i].high { (j, i) } else { (i, j) };
                if order != 1.0
                    || !atoms[i].carbon
                    || !atoms[j].carbon
                    || atoms[low].cap.take() != Some(high + 1)
                {
                    return Err("仅支持跨层 C–C 单键，低层原子须指定唯一对应的高层连接原子".into());
                }
            }
        }
    }
    if atoms.iter().any(|a| a.cap.is_some()) {
        return Err("ONIOM 氢连接标注与实际跨层键不符".into());
    }
    for (total, multiplicity) in electrons.into_iter().zip([states[1], states[3]]) {
        let paired = total - (i64::from(multiplicity) - 1);
        if paired < 0 || paired % 2 != 0 {
            return Err("ONIOM 整体或含连接氢的高层模型电子数与多重度不符".into());
        }
    }
    block.pop();
    let start = coords.as_ptr() as usize - body.as_ptr() as usize;
    let mut output = body.to_string();
    output.replace_range(start..start + coords.len(), &block);
    Ok(output)
}

fn prepare_body(body: &str, seed: bool) -> Result<String, String> {
    if !body.is_ascii() {
        return Err("Gaussian 输入须为 ASCII，请检查标题、关键词与坐标".into());
    }
    if body[1..].contains([
        '%', '@', '#', '!', '\\', '&', '|', '<', '>', '"', '\'', '\u{60}',
    ]) {
        return Err("仅可提交单段内联 GJF，禁止额外指令、路径及外部文件".into());
    }
    let mut rest = body;
    let route = section(&mut rest, "计算关键词")?;
    if route.len() > 8192 {
        return Err("计算关键词过长".into());
    }
    let spec = validate_route(&route.replace('\n', " "), seed)?;
    if body.matches('$').count() != if spec.nbo { 2 } else { 0 } {
        return Err("仅允许 Pop=NBORead 的单行 $NBO 选项 $END".into());
    }
    for line in rest.lines() {
        let lower = line.trim().to_ascii_lowercase();
        if lower.contains("--link")
            || (lower.contains(':')
                && !(spec.scan && matches!(lower.as_str(), "variables:" | "constants:")))
        {
            return Err("禁止多段作业或外部路径".into());
        }
    }
    if spec.oniom {
        return oniom_body(body, rest);
    }
    let mut edits = Vec::new();
    let mut first: Option<&str> = None;
    let mut electronic_state = None;
    let mut titles = Vec::new();
    let mut atoms = 0;
    if spec.structures > 1 && spec.geometry != Geometry::Explicit {
        return Err("QST 需要各组显式结构".into());
    }
    if spec.geometry != Geometry::AllCheck {
        for _ in 0..spec.structures {
            titles.push(section(&mut rest, "分子标题")?);
            let molecule = section(&mut rest, "电荷与多重度")?;
            let (charge, coords) = molecule.split_once('\n').unwrap_or((molecule, ""));
            let mut pairs = fields(charge);
            for index in 0..=spec.fragments.unwrap_or(0) {
                let charge = pairs
                    .next()
                    .and_then(|x| x.parse::<i32>().ok())
                    .ok_or("请核对体系及各片段的电荷")?;
                let spin = pairs
                    .next()
                    .and_then(|x| x.parse::<u32>().ok())
                    .filter(|&x| x > 0)
                    .ok_or("请核对体系及各片段的自旋多重度")?;
                if index == 0
                    && electronic_state
                        .replace((charge, spin))
                        .is_some_and(|old| old != (charge, spin))
                {
                    return Err("QST 各组的电荷与多重度必须相同".into());
                }
            }
            if pairs.next().is_some() {
                return Err("电荷与多重度组数不符".into());
            }
            if spec.geometry == Geometry::Explicit {
                if coords.is_empty() {
                    return Err("缺少原子坐标".into());
                }
                if let Some(previous) = first {
                    let labels = |s: &str| {
                        s.split_ascii_whitespace()
                            .next()
                            .unwrap_or_default()
                            .to_ascii_lowercase()
                    };
                    if !previous.lines().map(labels).eq(coords.lines().map(labels)) {
                        return Err("QST 各组原子数量与顺序必须相同".into());
                    }
                } else {
                    first = Some(coords);
                    atoms = coords.lines().count();
                }
                if spec.amber || spec.fragments.is_some() {
                    check_tags(coords, &spec)?;
                }
                if spec.scan {
                    check_scan(coords, section(&mut rest, "Scan 扫描变量")?)?;
                } else if let Some(block) =
                    cartesian_copy(coords, spec.amber || spec.fragments.is_some())
                {
                    let start = coords.as_ptr() as usize - body.as_ptr() as usize;
                    edits.push((start..start + coords.len(), block));
                }
            }
            if spec.connectivity {
                section(&mut rest, "Geom=Connectivity 连接表")?;
            }
            if spec.modred {
                check_constraints(section(&mut rest, "ModRedundant 约束或扫描段")?, atoms)?;
            }
        }
    }
    check_extra(&spec, &mut rest, atoms)?;
    for line in body[route.len()..].lines() {
        if line.contains(['/', ';'])
            && !titles.iter().any(|title| {
                title
                    .as_bytes()
                    .as_ptr_range()
                    .contains(&line.trim_start().as_ptr())
            })
        {
            return Err("不允许外部文件引用或附加命令".into());
        }
    }
    let mut output = body.to_string();
    for (range, block) in edits.into_iter().rev() {
        output.replace_range(range, &block)
    }
    Ok(output)
}
pub(crate) fn execution_copy(
    dir: &Path,
    input: &str,
    mode: CheckpointMode,
) -> Result<String, String> {
    prepare(dir, input, mode, usize::MAX, u64::MAX)
}

fn prepare(
    dir: &Path,
    input: &str,
    mode: CheckpointMode,
    cpus: usize,
    available: u64,
) -> Result<String, String> {
    let link = link0(input)?;
    let n = link.requested.cores;
    let bytes = link.requested.memory_bytes;
    let mem = link.mem_text;
    let normalized = link.body.replace("\r\n", "\n");
    let body = normalized.as_str();
    if body.contains('\r') {
        return Err("GJF 存在不支持的换行格式".into());
    }
    if n == 0 || n > cpus {
        return Err(format!("核数应在 1 至 {cpus} 之间"));
    }
    if bytes > available {
        return Err(format!(
            "内存超出当前物理内存限额（{} MB）",
            available >> 20
        ));
    }
    if link.has_old && mode != CheckpointMode::Inherit {
        return Err("%oldchk 需要指定可信的上游检查点".into());
    }
    let body = if mode == CheckpointMode::Restart {
        // The queue also regenerates this deck from the original, sealed source.
        // A restart reads an already staged %chk and takes no title or geometry.
        if !body.is_ascii()
            || body.trim_end().contains('\n')
            || !body.contains(" Opt=Restart")
            || body.matches(" Opt=Restart").count() != 1
        {
            return Err("仅支持工作台预览生成的单段常规 Opt 续算".into());
        }
        let route = body.trim_end().replace(" Opt=Restart", " Opt");
        validate_route(&route, false)?;
        let (_, canonical) = restart_route(&route)?;
        if body.trim_end() != canonical {
            return Err("续算关键词与原任务不一致".into());
        }
        body.to_owned()
    } else {
        prepare_body(body, mode == CheckpointMode::Inherit)?
    };
    let mut text = format!("%nprocshared={n}\n%mem={mem}\n");
    if mode == CheckpointMode::Inherit {
        text.push_str(&format!("%oldchk={}\n", dir.join("seed.chk").display()))
    }
    text.push_str(&format!(
        "%chk={}\n{}\n\n",
        dir.join("state.chk").display(),
        body.trim_end()
    ));
    Ok(text.replace('\n', "\r\n"))
}

fn finished(code: Option<i32>, tail: &[u8]) -> bool {
    let last = tail
        .trim_ascii_end()
        .rsplit(|&b| b == b'\n')
        .next()
        .unwrap_or_default()
        .trim_ascii_start();
    code == Some(0)
        && last
            .strip_prefix(b"Normal termination of Gaussian 16".as_slice())
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(b" at "))
}

fn method(name: &str) -> bool {
    let name = name.split(['(', '/']).next().unwrap_or("");
    let allowed = "hf mp2 mp3 mp4 mp5 ccsd ccd qcisd cis cisd cid casscf eomccsd
    b3lyp b3pw91 b3p86 pbe1pbe cam-b3lyp wb97 wb97x wb97xd pbeh1pbe hseh1pbe
    blyp bp86 bpw91 tpssh o3lyp x3lyp b1b95 b971 b972 pw6b95 lc-whpbe n12sx mn12sx
    m08hx sogga11x svwn5 pbepbe tpsstpss m05 m052x m06 m062x m06hf m06l m11 m11l mn15 mn15l
    apf apfd bmk bhandh bhandhlyp b2plyp b2plypd3 b97d b97d3 b98 vsxc hcth svwn
    hcth93 thcth b2plypd mpw2plyp mpw2plypd dsdpbep86 pbe0dh pbeqidh
    pm3 pm3mm mindo3 cndo indo zindo dftb dftba pm6 pm7 pm7mopac pm6d3 pm6d3h4
    am1 mndo mndod pddg rm1 uff dreiding amber
    g1 g2 g3 g4 g4mp2 g2mp2 g3mp2 g3b3 g3mp2b3 cbs-qb3 cbs-apno cbs-4m w1bd w1u w1ro w1roh";
    allowed.split_ascii_whitespace().any(|word| {
        name == word
            || ["ro", "r", "u"]
                .iter()
                .any(|prefix| name.strip_prefix(prefix) == Some(word))
    })
}

#[derive(PartialEq, Default)]
enum Geometry {
    #[default]
    Explicit,
    Check,
    AllCheck,
}

#[derive(Default)]
struct Protocol {
    oniom: bool,
    geometry: Geometry,
    structures: usize,
    fragments: Option<usize>,
    amber: bool,
    scan: bool,
    connectivity: bool,
    modred: bool,
    isotopes: bool,
    rdfreq: bool,
    gen: bool,
    ecp: bool,
    scrf: bool,
    nbo: bool,
}

// Single route only. Check top-level keywords, including on continuation lines,
// and keep nested groups (e.g. TD, CCSD(T), 6-31G(d,p)) together.
fn route_words(route: &str) -> Result<Vec<String>, String> {
    let route = route.to_ascii_lowercase();
    let route = route.strip_prefix('#').ok_or("缺少 # 计算关键词")?;
    let mut words = Vec::new();
    // Whitespace around '=' belongs to this keyword. Do not let fragments
    // separated by spaces inside an option group conceal a control keyword.
    let mut route = route.chars().peekable();
    let mut word = String::new();
    let mut depth = 0;
    while let Some(c) = route.next() {
        match c {
            ':' if depth == 1 && word.starts_with("oniom(") => {}
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth < 0 {
                    return Err("关键词括号不匹配".into());
                }
            }
            ' ' | '\t' => {
                while matches!(route.peek(), Some(' ' | '\t')) {
                    route.next();
                }
                if depth == 0
                    && !word.ends_with('=')
                    && route.peek() != Some(&'=')
                    && !word.is_empty()
                {
                    words.push(std::mem::take(&mut word))
                }
                continue;
            }
            ',' if depth == 0 => {
                if !word.is_empty() {
                    words.push(std::mem::take(&mut word))
                }
                continue;
            }
            _ if !c.is_ascii_alphanumeric() && !"=+-.,/ *_\t".contains(c) => {
                return Err("关键词中包含不支持的字符".into())
            }
            _ => {}
        }
        word.push(c);
    }
    if depth != 0 {
        return Err("关键词括号不匹配".into());
    }
    if !word.is_empty() {
        words.push(word)
    }
    Ok(words)
}

fn validate_route(route: &str, seed: bool) -> Result<Protocol, String> {
    let words = route_words(route)?;
    if words.iter().any(|w| w.starts_with("oniom(")) {
        if seed {
            return Err("ONIOM 仅支持显式内联坐标和连接表".into());
        }
        return oniom_route(&words);
    }
    let keywords = "sp opt optimization freq frequency force stable irc ircmax scan nmr
        polar polarizability td tda prop properties volume scf int integral empiricaldispersion
        emp em dispersion scrf guess geom geometry nosymm nosymmetry
        symm symmetry pop population density temperature pressure scale 5d 6d 7f 10f
        gfinput gfprint counterpoise pseudo units maxdisk field cphf test
        gen genecp chkbasis chkbasisset";
    let mut spec = Protocol {
        structures: 1,
        ..Default::default()
    };
    let mut theory = false;
    for (i, w) in words.iter().enumerate() {
        if i == 0 && matches!(w.as_str(), "n" | "p" | "t") {
            continue;
        }
        let key = w.split(['(', '=', '/']).next().unwrap();
        match key {
            "amber" => spec.amber = true,
            "scan" => spec.scan = true,
            "counterpoise" => {
                spec.fragments = Some(
                    w.strip_prefix("counterpoise=")
                        .and_then(|s| s.parse::<usize>().ok())
                        .filter(|&n| n >= 2)
                        .ok_or("Counterpoise 需要指定至少 2 个片段")?,
                );
            }
            _ => {}
        }
        let parts = w
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|s| !s.is_empty());
        let mut needs_seed = false;
        for p in parts {
            if p == "restart" {
                return Err(
                    "请从已停止的单段常规 Opt 作业预览并确认续算，普通提交不接受 Restart".into(),
                );
            }
            if p.starts_with("ext")
                || p.starts_with("iop")
                || p.starts_with("nbo6")
                || p.starts_with("nbo7")
                || matches!(
                    p,
                    "file"
                        | "write"
                        | "save"
                        | "wfn"
                        | "wfx"
                        | "output"
                        | "include"
                        | "readwrite"
                        | "nonstd"
                        | "overlay"
                        | "command"
                        | "exec"
                )
            {
                return Err("不支持外部程序、文件、IOp 或自定义输出".into());
            }
            if matches!(key, "geom" | "geometry") {
                match p {
                    "allcheck" => spec.geometry = Geometry::AllCheck,
                    "check" | "checkpoint" => spec.geometry = Geometry::Check,
                    _ => {}
                }
            }
            match (key, p) {
                ("opt" | "optimization", "qst2") => spec.structures = 2,
                ("opt" | "optimization", "qst3") => spec.structures = 3,
                ("geom" | "geometry", "connectivity") => spec.connectivity = true,
                ("opt" | "optimization" | "geom" | "geometry", "modredundant") => {
                    spec.modred = true
                }
                ("freq" | "frequency", "readisotopes") => spec.isotopes = true,
                ("cphf", "rdfreq") | ("freq" | "frequency" | "polar" | "polarizability", "roa") => {
                    spec.rdfreq = true
                }
                (_, "gen") => spec.gen = true,
                (_, "genecp") => {
                    spec.gen = true;
                    spec.ecp = true
                }
                ("pseudo", "read" | "cards") => spec.ecp = true,
                ("scrf", "read") => spec.scrf = true,
                ("pop" | "population", "nboread") => spec.nbo = true,
                _ => {}
            }
            needs_seed |= matches!(
                p,
                "check"
                    | "allcheck"
                    | "checkpoint"
                    | "chkbasis"
                    | "readfc"
                    | "readopt"
                    | "readcartesianfc"
                    | "rcfc"
                    | "tcheck"
                    | "chkbasisset"
            ) || (key == "guess" && p == "read");
        }
        if needs_seed && !seed {
            return Err("此计算需要可信的上游检查点".into());
        }
        if method(w) {
            if let Some((_, basis)) = w.split_once('/') {
                if basis.is_empty()
                    || basis.contains(['/', '=', ' ', '\t'])
                    || basis.starts_with('.')
                {
                    return Err("请使用内联基组或 Gen".into());
                }
            }
            theory = true;
        } else if w.contains('/') || !keywords.split_ascii_whitespace().any(|k| k == key) {
            return Err(format!("直接运行暂不支持关键词或方法 {key}"));
        }
    }
    if !theory {
        return Err("请指定支持的计算方法".into());
    }
    Ok(spec)
}

fn restart_route(route: &str) -> Result<(String, String), String> {
    const UNSUPPORTED: &str =
        "实验续算仅支持单段、显式笛卡尔坐标、内置基组的常规 Opt。请从末态新建草稿";
    let mut level = None;
    let mut opt = false;
    let mut options = String::new();
    for (i, w) in route_words(route)?.into_iter().enumerate() {
        let key = w.split(['(', '=', '/']).next().unwrap();
        if i == 0 && matches!(w.as_str(), "p" | "n") {
            continue;
        }
        if matches!(w.as_str(), "opt" | "optimization") && !opt {
            opt = true;
        } else if method(&w)
            && level.is_none()
            && w.split_once('/')
                .is_some_and(|(_, b)| !matches!(b, "gen" | "genecp" | "chkbasis" | "chkbasisset"))
        {
            level = Some(w);
        } else if matches!(
            key,
            "nosymm"
                | "nosymmetry"
                | "int"
                | "integral"
                | "scf"
                | "empiricaldispersion"
                | "5d"
                | "6d"
                | "7f"
                | "10f"
        ) {
            options.push(' ');
            options.push_str(&w);
        } else {
            return Err(UNSUPPORTED.into());
        }
    }
    let method = level.filter(|_| opt).ok_or(UNSUPPORTED)?;
    let route = format!("#p {method} Opt=Restart{options}");
    Ok((method, route))
}

pub(crate) fn restart_deck(input: &str) -> Result<(String, String), String> {
    let link = link0(input)?;
    let body = link.body.replace("\r\n", "\n");
    prepare_body(&body, false)?;
    let mut rest = body.as_str();
    let route = section(&mut rest, "计算关键词")?.replace('\n', " ");
    let (method, route) = restart_route(&route)?;
    section(&mut rest, "标题")?;
    let molecule = section(&mut rest, "分子")?;
    if link.has_old
        || !rest.trim().is_empty()
        || molecule.lines().skip(1).any(|l| {
            let mut cols = l.split_ascii_whitespace();
            cols.next().and_then(element).is_none()
                || cols.clone().count() != 3
                || !cols.all(number)
        })
    {
        return Err("多段、附加输入、冻结原子或非笛卡尔坐标请从末态新建草稿".into());
    }
    let input = format!(
        "%nprocshared={}\n%mem={}\n%chk=state.chk\n{route}\n\n",
        link.requested.cores, link.mem_text
    );
    Ok((method, input))
}

fn element(label: &str) -> Option<u8> {
    const ELEMENTS: &str = "h he li be b c n o f ne na mg al si p s cl ar k ca sc ti v cr mn fe co ni cu zn ga ge as se br kr rb sr y zr nb mo tc ru rh pd ag cd in sn sb te i xe cs ba la ce pr nd pm sm eu gd tb dy ho er tm yb lu hf ta w re os ir pt au hg tl pb bi po at rn fr ra ac th pa u np pu am cm bk cf es fm md no lr rf db sg bh hs mt ds rg cn nh fl mc lv ts og";
    label
        .parse::<u8>()
        .ok()
        .filter(|n| (1..=118).contains(n))
        .or_else(|| {
            let symbol = label.trim_end_matches(|c: char| c.is_ascii_digit());
            ELEMENTS
                .split_ascii_whitespace()
                .position(|s| s.eq_ignore_ascii_case(symbol))
                .map(|i| i as u8 + 1)
        })
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Identity {
    atoms: Vec<u8>,
    charge: i32,
    spin: u32,
    transition: bool,
    frequencies: bool,
}

fn identity(
    input: &str,
    parent: Option<&Identity>,
    mode: CheckpointMode,
) -> Result<Identity, String> {
    let body = link0(input)?.body.replace("\r\n", "\n");
    let mut rest = body.as_str();
    let route = section(&mut rest, "计算关键词")?.replace('\n', " ");
    if mode == CheckpointMode::Restart {
        return parent.cloned().ok_or("续算缺少原作业身份".into());
    }
    let spec = validate_route(&route, parent.is_some())?;
    if spec.scan || spec.oniom || spec.fragments.is_some() || spec.modred {
        return Err("扫描、约束、分层或分片任务请人工复核末态，暂不自动继承".into());
    }
    let mut transition = false;
    let mut frequencies = false;
    for word in route_words(&route)? {
        let key = word.split(['(', '=', '/']).next().unwrap();
        let tokens = word.split(|c: char| !c.is_ascii_alphanumeric());
        match key {
            "opt" | "optimization" => {
                for token in tokens {
                    match token {
                        "ts" | "qst2" | "qst3" => transition = true,
                        "saddle" | "conical" => {
                            return Err("请人工复核特殊驻点，不能自动继承".into())
                        }
                        _ => {}
                    }
                }
            }
            "freq" | "frequency" => frequencies = true,
            "irc" | "ircmax" => {
                if tokens
                    .clone()
                    .any(|t| matches!(t, "rcfc" | "readfc" | "readcartesianfc"))
                    && !parent.is_some_and(|p| p.transition && p.frequencies)
                {
                    return Err("IRC 读取力常数需要已核实且恰有一个虚频的过渡态检查点".into());
                }
            }
            _ => {}
        }
    }
    let (charge, spin, atoms) = if spec.geometry == Geometry::AllCheck {
        let p = parent.ok_or("缺少完整结构来源")?;
        (p.charge, p.spin, p.atoms.clone())
    } else {
        section(&mut rest, "标题")?;
        let mut molecule = section(&mut rest, "分子")?.lines();
        let mut state = fields(molecule.next().ok_or("缺少电荷与多重度")?);
        let charge = state
            .next()
            .and_then(|s| s.parse().ok())
            .ok_or("无法核对电荷")?;
        let spin = state
            .next()
            .and_then(|s| s.parse().ok())
            .ok_or("无法核对多重度")?;
        let atoms = if spec.geometry == Geometry::Check {
            parent.ok_or("缺少结构来源")?.atoms.clone()
        } else {
            molecule
                .map(|line| fields(line).next().and_then(element))
                .collect::<Option<Vec<_>>>()
                .ok_or("无法核对输入元素或原子顺序")?
        };
        (charge, spin, atoms)
    };
    if atoms.is_empty() || atoms.len() > 100_000 || parent.is_some_and(|p| p.atoms != atoms) {
        return Err("无法匹配上游元素、原子数或排列，请复核来源".into());
    }
    Ok(Identity {
        atoms,
        charge,
        spin,
        transition,
        frequencies,
    })
}

pub(crate) fn check_inheritance(input: &str, parent: &Identity) -> Result<(), String> {
    let body = link0(input)?.body.replace("\r\n", "\n");
    let route = section(&mut body.as_str(), "计算关键词")?.replace('\n', " ");
    if validate_route(&route, false).is_ok() {
        return Err("本步没有读取检查点的关键词，请仅设置等待顺序".into());
    }
    identity(input, Some(parent), CheckpointMode::Inherit).map(|_| ())
}

struct Orientation {
    linear: bool,
    positions: Vec<[f64; 3]>,
}

// Hash the original bytes (including line endings) exactly once, even when
// peeking at a wrapped route. Bound each physical line, never the whole log.
const MAX_LOG_LINE: u64 = 1 << 20;
struct LogLines<R> {
    reader: BufReader<R>,
    buffer: Vec<u8>,
    pending: bool,
    digest: Sha256,
    finished: bool,
}

impl<R: Read> LogLines<R> {
    fn new(log: R) -> Self {
        Self {
            reader: BufReader::new(log),
            buffer: Vec::new(),
            pending: false,
            digest: Sha256::new(),
            finished: false,
        }
    }

    fn next(&mut self) -> Result<Option<&str>, String> {
        self.next_if(|_| true)
    }

    fn next_if(&mut self, accept: impl FnOnce(&str) -> bool) -> Result<Option<&str>, String> {
        if !self.pending {
            self.buffer.clear();
            let n = (&mut self.reader)
                .take(MAX_LOG_LINE + 1)
                .read_until(b'\n', &mut self.buffer)
                .map_err(error)?;
            if n == 0 {
                return Ok(None);
            }
            if n as u64 > MAX_LOG_LINE {
                return Err("日志单行超过 1 MB，无法核验完整内容".into());
            }
            self.digest.update(&self.buffer);
            if !self.buffer.trim_ascii().is_empty() {
                self.finished = finished(Some(0), &self.buffer);
            }
        }
        let raw = std::str::from_utf8(&self.buffer).map_err(|_| "日志含无效的 UTF-8 字符")?;
        let line = raw
            .strip_suffix('\n')
            .map(|s| s.strip_suffix('\r').unwrap_or(s))
            .unwrap_or(raw);
        self.pending = !accept(line);
        Ok((!self.pending).then_some(line))
    }
}

// Check every orientation, including the final one. Truncation, a reordered
// element or a bad centre index must not fall back to the preceding geometry.
fn orientation(lines: &mut LogLines<impl Read>, atoms: &[u8]) -> Result<Orientation, String> {
    let separator = |s: &str| s.trim().len() >= 4 && s.trim().bytes().all(|b| b == b'-');
    let invalid = "日志坐标表不完整，或原子编号、元素与提交结构不符";
    if !separator(lines.next()?.ok_or(invalid)?)
        || !lines.next()?.ok_or(invalid)?.contains("Angstroms")
    {
        return Err(invalid.into());
    }
    lines.next()?.ok_or(invalid)?;
    if !separator(lines.next()?.ok_or(invalid)?) {
        return Err(invalid.into());
    }
    let mut origin = [0.; 3];
    let mut axis = [0.; 3];
    let mut linear = true;
    let mut positions = Vec::with_capacity(atoms.len());
    for (i, &element) in atoms.iter().enumerate() {
        let mut cols = lines.next()?.ok_or(invalid)?.split_ascii_whitespace();
        if cols.next().and_then(|s| s.parse::<usize>().ok()) != Some(i + 1)
            || cols.next().and_then(|s| s.parse::<u8>().ok()) != Some(element)
            || cols.next().and_then(|s| s.parse::<i32>().ok()).is_none()
        {
            return Err(invalid.into());
        }
        let mut vector = [0.; 3];
        for k in 0..3 {
            vector[k] = cols.next().and_then(numeric).ok_or(invalid)? - origin[k];
        }
        if cols.next().is_some() {
            return Err(invalid.into());
        }
        positions.push(if i == 0 { [0.; 3] } else { vector });
        match i {
            0 => origin = vector,
            1 => axis = vector,
            _ => {
                for k in 0..3 {
                    let j = (k + 1) % 3;
                    linear &= (axis[k] * vector[j] - axis[j] * vector[k]).abs() < 1e-5;
                }
            }
        }
    }
    if !separator(lines.next()?.ok_or(invalid)?) {
        return Err(invalid.into());
    }
    Ok(Orientation { linear, positions })
}

// Gaussian may add a spin prefix and generate SCRF=Check in its internal
// frequency route. Compare the model, not the entire generated keyword string.
fn frequency_route(first: &[String], next: &str, scf: &str) -> Result<(), String> {
    let words = route_words(next)?;
    let invalid = "内部频率段的方法、基组或计算条件与原任务不一致";
    let level = |words: &[String]| {
        let mut levels = words.iter().filter(|w| method(w));
        let (m, b) = levels.next()?.split_once('/')?;
        levels
            .next()
            .is_none()
            .then(|| (m.to_owned(), b.to_owned()))
    };
    let (m, b) = level(first).ok_or(invalid)?;
    let (next_m, next_b) = level(&words).ok_or(invalid)?;
    let same_method = |name: &str| {
        name == m
            || ["r", "u", "ro"]
                .iter()
                .any(|prefix| name.strip_prefix(prefix) == Some(m.as_str()))
    };
    let label = scf.to_ascii_lowercase();
    if !same_method(&next_m)
        || b != next_b
        || (same_method(&label) && next_m != m && next_m != label)
        || !words
            .iter()
            .any(|w| matches!(w.split(['(', '=']).next(), Some("freq" | "frequency")))
        || !words
            .iter()
            .any(|w| matches!(w.as_str(), "geom=allcheck" | "geometry=allcheck"))
    {
        return Err(invalid.into());
    }
    for w in &words {
        match w.split(['=', '(']).next().unwrap() {
            "scrf" if w == "scrf=check" => {}
            "empiricaldispersion" | "scrf" if !first.contains(w) => return Err(invalid.into()),
            "opt" | "optimization" | "sp" | "irc" | "stable" => return Err(invalid.into()),
            _ => {}
        }
    }
    Ok(())
}

// This verdict is separate from the OS exit code. A normally terminated run
// can satisfy an ordering edge while being unsuitable as a scientific source.
pub(crate) fn review_log(
    dir: &Path,
    exe: &Path,
    input: &str,
    log: impl Read,
    mode: CheckpointMode,
    parent: Option<&Identity>,
    stopped: bool,
) -> Result<(Identity, String), String> {
    let id = identity(input, parent, mode)?;
    let body = link0(input)?.body.replace("\r\n", "\n");
    let route = section(&mut body.as_str(), "计算关键词")?.replace('\n', " ");
    let words = route_words(&route)?;
    let has = |key: &str| {
        words
            .iter()
            .any(|w| w.split(['=', '(']).next() == Some(key))
    };
    let opt = has("opt") || has("optimization");
    let canonical = |s: &str| {
        s.split_ascii_whitespace()
            .collect::<String>()
            .to_ascii_lowercase()
    };
    let checkpoint = format!("%chk={}", dir.join("state.chk").display()).to_ascii_lowercase();
    let (mut matched_path, mut matched_route, mut state) = (false, false, false);
    let mut scf: Option<(String, f64)> = None;
    let (mut completed, mut step, mut stable, mut normal) = (false, false, false, false);
    let (mut count, mut imaginary) = (0usize, 0usize);
    let mut geometry = None;
    let mut optimized: Option<(Orientation, (String, f64))> = None;
    let mut lines = LogLines::new(log);
    while let Some(mut raw) = lines.next()? {
        // Windows G16 may echo the installation's Link 1 executable between
        // the optimized job and its internal frequency step. Consume this
        // pair together: a standalone Enter line must never reopen a log.
        if normal && raw.trim_start().starts_with("(Enter ") {
            let launch = format!("(Enter {})", exe.with_file_name("l1.exe").display());
            if raw.trim().eq_ignore_ascii_case(&launch) {
                loop {
                    raw = lines.next()?.ok_or("优化结束后的内部频率段不完整")?;
                    if !raw.trim().is_empty() {
                        break;
                    }
                }
            }
        }
        let line = raw.trim();
        if line.starts_with("Link1:") {
            let expected = "Link1: Proceeding to internal job step number 2";
            if optimized.is_some()
                || !opt
                || !id.frequencies
                || !completed
                || stopped
                || !normal
                || !matched_route
                || !matched_path
                || !state
                || count != 0
                || !line
                    .strip_suffix('.')
                    .unwrap_or(line)
                    .split_ascii_whitespace()
                    .eq(expected.split_ascii_whitespace())
            {
                return Err("无法核对多段日志与任务的对应关系".into());
            }
            optimized = Some((
                geometry.take().ok_or("缺少优化末态坐标")?,
                scf.take().ok_or("缺少优化末态电子能")?,
            ));
            // The second segment needs its own route, electronic state, energy,
            // geometry and termination marker. Never reuse missing fields.
            matched_route = false;
            state = false;
            normal = false;
            continue;
        }
        if (normal && !line.is_empty())
            || (line.starts_with("Entering Gaussian System")
                && (matched_route || optimized.is_some()))
        {
            return Err("日志含无法匹配的新作业或额外计算段".into());
        }
        if line.starts_with('%') && line.to_ascii_lowercase().starts_with("%chk=") {
            let mut path = line.to_ascii_lowercase();
            while path.len() < checkpoint.len() && checkpoint.starts_with(&path) {
                path.push_str(
                    &lines
                        .next()?
                        .ok_or("日志检查点路径不完整")?
                        .trim()
                        .to_ascii_lowercase(),
                );
            }
            if path != checkpoint {
                return Err("日志引用的检查点不属于本作业".into());
            }
            matched_path = true;
        } else if line.starts_with('#') && !line.starts_with("##") && !line.starts_with("# OF") {
            if let Some((_, (method, _))) = &optimized {
                if matched_route {
                    return Err("内部频率段存在多份计算关键词".into());
                }
                let mut echoed = raw.trim_start().to_owned();
                while let Some(extra) = lines.next_if(|line| {
                    !line.trim().is_empty() && !line.trim_start().starts_with("----")
                })? {
                    echoed.push_str(extra.strip_prefix(' ').unwrap_or(extra));
                    if echoed.len() > 16384 {
                        return Err("内部频率段关键词未正常结束".into());
                    }
                }
                frequency_route(&words, &echoed, method)?;
                matched_route = true;
                continue;
            }
            let mut echoed = canonical(line);
            let wanted = canonical(&route);
            while echoed.len() < wanted.len() && wanted.starts_with(&echoed) {
                echoed.push_str(&canonical(lines.next()?.ok_or("日志关键词不完整")?));
            }
            if matched_route || echoed != wanted {
                return Err("日志方法或任务关键词与原始输入不符".into());
            }
            matched_route = true;
        } else if line.starts_with("Charge") && line.contains("Multiplicity") {
            let value = canonical(line);
            if value != format!("charge={}multiplicity={}", id.charge, id.spin) {
                return Err("日志电荷或多重度与任务不符".into());
            }
            state = true;
        } else if let Some(rest) = line.strip_prefix("NAtoms=") {
            if rest
                .split_ascii_whitespace()
                .next()
                .and_then(|s| s.parse::<usize>().ok())
                != Some(id.atoms.len())
            {
                return Err("日志原子数与任务不符".into());
            }
        } else if matches!(line, "Standard orientation:" | "Input orientation:") {
            geometry = Some(orientation(&mut lines, &id.atoms)?);
        } else if line.starts_with("SCF Done:") {
            let (label, value) = line.split_once('=').ok_or("电子能记录无效")?;
            let method = label
                .trim_start_matches("SCF Done:")
                .trim()
                .strip_prefix("E(")
                .and_then(|s| s.strip_suffix(')'))
                .ok_or("电子能记录缺少方法")?;
            let energy = value
                .split_ascii_whitespace()
                .next()
                .and_then(numeric)
                .ok_or("日志电子能缺失")?;
            if count > 0 {
                return Err("日志电子能缺失或末态不明确".into());
            }
            scf = Some((method.to_owned(), energy));
            if optimized.is_none() {
                completed = false;
            }
            stable = false;
        } else if line.starts_with("Optimization completed") {
            completed = scf.is_some();
        } else if line.starts_with("Step number") {
            step |= line
                .split_ascii_whitespace()
                .nth(2)
                .and_then(|n| n.parse::<usize>().ok())
                .is_some_and(|n| n >= 2);
        } else if line.starts_with("Optimization stopped")
            || line.contains("Number of steps exceeded")
            || line.starts_with("Convergence failure")
            || line.starts_with("SCF has not converged")
        {
            return Err("上游优化或电子结构未收敛，请从末态新建草稿".into());
        } else if line.starts_with("The wavefunction is stable")
            || line.starts_with("The wavefunction is already stable")
        {
            stable = true;
        } else if let Some(rest) = line.strip_prefix("Frequencies") {
            let mut tokens = rest.split_ascii_whitespace();
            let Some("--" | "---") = tokens.next() else {
                continue;
            };
            if opt && !completed {
                return Err("频率并非来自收敛后的结构".into());
            }
            if !state
                || geometry.is_none()
                || scf.is_none()
                || !matched_route
                || tokens.clone().next().is_none()
            {
                return Err("频率表缺少对应的电子态、能量或完整结构".into());
            }
            for value in tokens {
                let frequency = numeric(value).ok_or("频率表存在无效数值")?;
                count += 1;
                imaginary += usize::from(frequency < 0.);
            }
        } else if line.starts_with("Normal termination of Gaussian") {
            normal = true;
        } else if line.starts_with("Error termination") && !stopped {
            return Err("日志包含异常终止记录".into());
        }
    }
    if !matched_route || !matched_path || !state || scf.is_none() || geometry.is_none() {
        return Err("日志缺少与本作业匹配的方法、检查点、电子态或完整结构".into());
    }
    let geometry = geometry.unwrap();
    if let Some((prior, (label, energy))) = optimized {
        let (method, final_energy) = scf.unwrap();
        // Cartesian tables print six decimal places; allow last-digit rounding.
        if !label.eq_ignore_ascii_case(&method)
            || (energy - final_energy).abs() > 1e-8
            || prior
                .positions
                .iter()
                .flatten()
                .zip(geometry.positions.iter().flatten())
                .any(|(a, b)| (a - b).abs() > 2e-6)
        {
            return Err("内部频率段的结构、电子态或电子能与优化末态不符".into());
        }
    }
    let digest = format!("{:x}", lines.digest.finalize());
    if stopped {
        if normal || completed || !step || !opt || count != 0 || mode != CheckpointMode::None {
            return Err("缺少可核对的未完成优化迭代，请从末态新建草稿".into());
        }
        restart_deck(input)?;
        return Ok((id, digest));
    }
    if !lines.finished
        || (opt && !completed)
        || (has("stable") && !stable)
        || has("irc")
        || has("ircmax")
    {
        return Err("末态收敛或稳定性无法确认，请复核原始日志".into());
    }
    if id.frequencies || id.transition || count > 0 {
        let expected = (3 * id.atoms.len()).saturating_sub(if geometry.linear { 5 } else { 6 });
        if !id.frequencies || count != expected || count == 0 {
            return Err("缺少完整的末态频率，无法确认驻点类型".into());
        }
        if imaginary != usize::from(id.transition) {
            return Err("极小值应无虚频，过渡态应恰有一个虚频，请复核结构".into());
        }
    }
    Ok((id, digest))
}

fn error(e: io::Error) -> String {
    e.to_string()
}
fn win(success: i32) -> Result<(), String> {
    if success == 0 {
        Err(error(io::Error::last_os_error()))
    } else {
        Ok(())
    }
}
fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain([0]).collect()
}

pub(crate) fn local(path: &Path) -> Result<(), String> {
    let s = path.to_str().ok_or("运行路径须为 ASCII")?;
    if !path.is_absolute()
        || s.len() > 200
        || !s.as_bytes()[0].is_ascii_alphabetic()
        || !s[1..].starts_with(":\\")
        || s[3..].split('\\').any(|item| {
            item.is_empty()
                || item.ends_with('.')
                || item
                    .bytes()
                    .any(|b| !b.is_ascii_alphanumeric() && !b"-_.".contains(&b))
        })
    {
        return Err("请使用较短的本地 ASCII 绝对路径，仅含字母、数字、点、连字符和下划线".into());
    }
    for path in path.ancestors() {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 => {
                return Err("作业与程序路径不能经过链接或重解析点".into())
            }
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(error(e)),
            _ => {}
        }
    }
    Ok(())
}

fn check_space(dir: &Path, text: &str, seed_bytes: u64) -> Result<(), String> {
    let ancestor = dir
        .ancestors()
        .find(|p| p.exists())
        .filter(|p| p.is_dir())
        .ok_or("缺少可用的作业目录")?;
    let mut available = 0;
    unsafe {
        win(GetDiskFreeSpaceExW(
            wide(ancestor).as_ptr(),
            &mut available,
            null_mut(),
            null_mut(),
        ))?;
    }
    if available.saturating_sub(seed_bytes) < (1 << 30) + text.len() as u64 {
        return Err("作业盘扣除输入和检查点后至少需 1024 MB 可用空间".into());
    }
    Ok(())
}

fn checked(
    exe: &Path,
    dir: &Path,
    input: &str,
    mode: CheckpointMode,
    enqueue: bool,
) -> Result<String, String> {
    local(exe)?;
    local(dir)?;
    if !exe
        .file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case("g16.exe"))
        || !exe.is_file()
    {
        return Err("找不到本机 Gaussian 16 的 g16.exe".into());
    }
    let mut memory = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe {
        win(GlobalMemoryStatusEx(&mut memory))?;
    }
    let n = std::thread::available_parallelism().map_err(error)?.get();
    let capacity = if enqueue {
        memory.ullTotalPhys
    } else {
        memory.ullAvailPhys
    };
    prepare(dir, input, mode, n, capacity)
}

#[cfg(test)]
fn preflight(exe: &Path, dir: &Path, input: &str, mode: CheckpointMode) -> Result<(), String> {
    check_space(dir, &checked(exe, dir, input, mode, false)?, 0)
}

pub fn validate_request(
    exe: &Path,
    dir: &Path,
    input: &str,
    mode: CheckpointMode,
) -> Result<(), String> {
    check_space(dir, &checked(exe, dir, input, mode, true)?, 0)
}

fn environment(install: &Path, scratch: &Path) -> Vec<u16> {
    use std::ffi::OsString;
    let mut env = std::collections::BTreeMap::new();
    for (key, value) in std::env::vars_os() {
        env.insert(key.to_string_lossy().to_uppercase(), (key, value));
    }
    let mut path = OsString::from(install);
    if let Some(old) = std::env::var_os("PATH") {
        path.push(";");
        path.push(old);
    }
    for (key, value) in [
        ("PATH", path),
        ("GAUSS_EXEDIR", install.into()),
        ("GAUSS_SCRDIR", scratch.into()),
        ("TEMP", scratch.into()),
        ("TMP", scratch.into()),
    ] {
        env.insert(key.to_string(), (key.into(), value));
    }
    let mut block = Vec::new();
    for (mut key, value) in env.into_values() {
        key.push("=");
        key.push(value);
        block.extend(wide(key));
    }
    block.push(0);
    block
}

fn new_job() -> Result<OwnedHandle, String> {
    // Private, unnamed, non-inheritable. A worker crash must not leave a detached calculation.
    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return Err(error(io::Error::last_os_error()));
        }
        let job = OwnedHandle::from_raw_handle(job);
        let mut limit = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        win(SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limit).cast(),
            size_of_val(&limit) as u32,
        ))?;
        Ok(job)
    }
}

fn spawn(
    job: &OwnedHandle,
    exe: &Path,
    dir: &Path,
    started: impl FnOnce(u32) -> Result<(), String>,
) -> Result<OwnedHandle, String> {
    let scratch = dir.join("scratch");
    let env = environment(exe.parent().unwrap(), &scratch);
    let mut cmd = wide(format!(
        r#""{}" "{}" "{}""#,
        exe.display(),
        dir.join("input.gjf").display(),
        dir.join("output.log").display()
    ));
    let console = File::create_new(dir.join("console.txt")).map_err(error)?;
    let stdin = File::open("NUL").map_err(error)?;
    let handles = [stdin.as_raw_handle(), console.as_raw_handle()];
    let jobs = [job.as_raw_handle()];
    let mut size = 0;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of_val(&startup) as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    startup.StartupInfo.hStdInput = handles[0];
    startup.StartupInfo.hStdOutput = handles[1];
    startup.StartupInfo.hStdError = handles[1];
    let mut info = PROCESS_INFORMATION::default();
    // Windows 10+ adds the process to this job atomically. Even before the PID is
    // persisted it cannot run outside our job or inherit unrelated open handles.
    unsafe {
        for h in handles {
            win(SetHandleInformation(
                h,
                HANDLE_FLAG_INHERIT,
                HANDLE_FLAG_INHERIT,
            ))?;
        }
        InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size);
        if size == 0 {
            return Err(error(io::Error::last_os_error()));
        }
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let attrs = storage.as_mut_ptr().cast();
        win(InitializeProcThreadAttributeList(attrs, 2, 0, &mut size))?;
        struct Attributes(LPPROC_THREAD_ATTRIBUTE_LIST);
        impl Drop for Attributes {
            fn drop(&mut self) {
                unsafe { DeleteProcThreadAttributeList(self.0) }
            }
        }
        let _guard = Attributes(attrs);
        for (key, values) in [
            (PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs[..]),
            (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles[..]),
        ] {
            win(UpdateProcThreadAttribute(
                attrs,
                0,
                key as usize,
                values.as_ptr().cast(),
                size_of_val(values),
                null_mut(),
                null(),
            ))?;
        }
        startup.lpAttributeList = attrs;
        win(CreateProcessW(
            wide(exe).as_ptr(),
            cmd.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_NO_WINDOW
                | CREATE_UNICODE_ENVIRONMENT
                | EXTENDED_STARTUPINFO_PRESENT
                | CREATE_SUSPENDED,
            env.as_ptr().cast(),
            wide(scratch).as_ptr(),
            (&raw const startup).cast(),
            &mut info,
        ))?;
        let process = OwnedHandle::from_raw_handle(info.hProcess);
        let thread = OwnedHandle::from_raw_handle(info.hThread);
        started(info.dwProcessId)?;
        if ResumeThread(thread.as_raw_handle()) == u32::MAX {
            return Err(error(io::Error::last_os_error()));
        }
        Ok(process)
    }
}

fn wait(
    job: &OwnedHandle,
    process: &OwnedHandle,
    cancel: impl Fn() -> bool,
) -> Result<i32, String> {
    let mut cancelled = false;
    loop {
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        unsafe {
            win(QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&raw mut accounting).cast(),
                size_of_val(&accounting) as u32,
                null_mut(),
            ))?;
        }
        if accounting.ActiveProcesses == 0 {
            break;
        }
        if !cancelled && cancel() {
            unsafe {
                win(TerminateJobObject(job.as_raw_handle(), 1))?;
            }
            cancelled = true;
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    if cancelled {
        return Err("已取消".into());
    }
    let mut code = 0;
    unsafe {
        win(GetExitCodeProcess(process.as_raw_handle(), &mut code))?;
    }
    Ok(code as i32)
}

// worker.lock already ensures one worker per queue. Only the final space check
// and local writes share this lock, never a queue callback or a calculation.
static STAGING_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn stage(
    dir: &Path,
    text: &str,
    source: Option<(File, u64, &str, CheckpointMode)>,
    cancel: &dyn Fn() -> bool,
) -> Result<(), String> {
    let _guard = loop {
        if cancel() {
            return Err("已取消".into());
        }
        match STAGING_LOCK.try_lock() {
            Ok(guard) => break guard,
            Err(std::sync::TryLockError::WouldBlock) => {
                std::thread::sleep(std::time::Duration::from_millis(100))
            }
            Err(std::sync::TryLockError::Poisoned(_)) => {
                return Err("检查点复制线程异常，请重启队列".into())
            }
        }
    };
    if cancel() {
        return Err("已取消".into());
    }
    local(dir)?;
    for name in [
        "output.log",
        "state.chk",
        "seed.chk",
        "console.txt",
        "input.gjf",
        "scratch",
    ] {
        match fs::symlink_metadata(dir.join(name)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(error(e)),
            Ok(_) => return Err(format!("作业目录已有 {name}，不会覆盖")),
        }
    }
    check_space(dir, text, source.as_ref().map_or(0, |s| s.1))?;
    fs::create_dir(dir.join("scratch")).map_err(error)?;
    if let Some((mut src, expected, digest, mode)) = source {
        // Hash the bytes copied from the open handle, never a second lookup
        // by pathname. Publish a usable seed only after matching the job record.
        let mut dst = tempfile::NamedTempFile::new_in(dir).map_err(error)?;
        let mut hash = Sha256::new();
        let mut copied = 0u64;
        let mut buf = vec![0; 256 * 1024];
        let mut last_poll = std::time::Instant::now();
        loop {
            if last_poll.elapsed() >= std::time::Duration::from_millis(200) {
                if cancel() {
                    return Err("已取消".into());
                }
                last_poll = std::time::Instant::now();
            }
            let n = src.read(&mut buf).map_err(error)?;
            if n == 0 {
                break;
            }
            copied += n as u64;
            if copied > expected {
                break;
            }
            dst.write_all(&buf[..n]).map_err(error)?;
            hash.update(&buf[..n]);
        }
        if copied != expected {
            return Err("复制期间检查点大小发生变化".into());
        }
        if format!("{:x}", hash.finalize()) != digest {
            return Err(
                "上游检查点内容已变化，已阻止续算。请核对原作业或选择新的检查点来源".into(),
            );
        }
        let target = match mode {
            CheckpointMode::Inherit => "seed.chk",
            CheckpointMode::Restart => "state.chk",
            CheckpointMode::None => return Err("独立计算不应指定检查点".into()),
        };
        dst.persist_noclobber(dir.join(target))
            .map_err(|e| error(e.error))?;
    }
    File::create_new(dir.join("input.gjf"))
        .and_then(|mut f| f.write_all(text.as_bytes()))
        .map_err(error)
}

pub fn run(
    exe: &Path,
    dir: &Path,
    input: &str,
    seed: Option<(&Path, &str, CheckpointMode)>,
    started: impl FnOnce(u32) -> Result<(), String>,
    cancel: impl Fn() -> bool,
) -> Result<(), String> {
    if cancel() {
        return Err("已取消".into());
    }
    let source = if let Some((path, digest, mode)) = seed {
        local(path)?;
        let file = File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(path)
            .map_err(error)?;
        let meta = file.metadata().map_err(error)?;
        if !meta.is_file() || meta.len() == 0 {
            return Err("上游检查点为空或无效".into());
        }
        Some((file, meta.len(), digest, mode))
    } else {
        None
    };
    let mode = source.as_ref().map_or(CheckpointMode::None, |s| s.3);
    let text = checked(exe, dir, input, mode, false)?;
    stage(dir, &text, source, &cancel)?;
    if cancel() {
        return Err("已取消".into());
    }
    let job = new_job()?;
    let process = spawn(&job, exe, dir, |pid| {
        started(pid)?;
        if cancel() {
            return Err("已取消".into());
        }
        Ok(())
    })?;
    let code = wait(&job, &process, cancel)?;
    verify_log(dir, code)
}

fn read_tail(dir: &Path) -> io::Result<Vec<u8>> {
    const LIMIT: u64 = 65536;
    let mut log = File::open(dir.join("output.log"))?;
    let length = log.metadata()?.len();
    log.seek(SeekFrom::Start(length.saturating_sub(LIMIT)))?;
    let mut tail = Vec::new();
    log.take(LIMIT).read_to_end(&mut tail)?;
    Ok(tail)
}

fn failure_hint(tail: &[u8]) -> String {
    // Do not echo uncontrolled log text into the queue. A memory recommendation
    // applies only to the failed link, not to all subsequent calculation steps.
    let text = String::from_utf8_lossy(tail);
    let mut lines = text.lines().map(str::trim);
    while let Some(line) = lines.next() {
        if line.starts_with("Out-of-memory error") {
            let suggested = lines
                .next()
                .and_then(|line| line.strip_prefix("Use %mem="))
                .and_then(|rest| rest.split_ascii_whitespace().next())
                .and_then(|value| memory(value).ok());
            if let Some((value, bytes)) = suggested {
                return format!(
                    "内存不足。按日志建议，本步至少需要 %mem={value}（{} MB），请增加内存后重试",
                    bytes.div_ceil(1 << 20)
                );
            }
            return "内存不足，请检查 %mem 并增加可用内存".into();
        }
        if line.starts_with("Wanted a floating point number as input") {
            return "需要浮点数，请核对日志标出的位置，将相应整数写成小数（如 0.0），保留冻结标志为整数".into();
        }
        if line.starts_with("Convergence failure -- run terminated") {
            return "电子结构计算未收敛，请核对初猜和 SCF 设置".into();
        }
        if line.starts_with("QPErr") {
            return "关键词解析失败，请核对日志标记的关键词、方法和基组".into();
        }
        if line.starts_with("Number of steps exceeded") {
            return "达到步数上限，请核对结构及优化步数".into();
        }
    }
    String::new()
}

fn verify_log(dir: &Path, code: i32) -> Result<(), String> {
    let tail = read_tail(dir).map_err(|e| {
        format!("Gaussian 退出码为 {code}，未能读取 output.log，请核对 console.txt。{e}")
    })?;
    if finished(Some(code), &tail) {
        return Ok(());
    }
    let mut reason = failure_hint(&tail);
    if reason.is_empty() {
        reason = if code == 0 {
            "日志末尾缺少 Gaussian 16 正常结束标记"
        } else {
            "Gaussian 异常退出"
        }
        .into();
    }
    Err(format!(
        "{reason}。退出码为 {code}，请查看 output.log 和 console.txt"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    const WATER: &str = "#p HF/STO-3G SP\n\nwater\n\n0 1\nO 0 0 0\nH 0 0 1\nH 1 0 0\n\n";
    fn submitted(input: &str, seed: bool) -> Result<String, String> {
        let mode = if seed {
            CheckpointMode::Inherit
        } else {
            CheckpointMode::None
        };
        prepare(Path::new(r"D:\jobs\job-test"), input, mode, 4, 1 << 30)
    }

    #[test]
    fn isolated_headers() {
        let text = submitted(&format!("%chk=C:\\old\\water.chk\n{WATER}"), false).unwrap();
        assert!(text.contains("%chk=D:\\jobs\\job-test\\state.chk"));
        assert!(!text.contains("C:\\old"));
        assert!(text.contains("%nprocshared=1"));
        assert!(text.contains("%mem=256MB"));
        let stable =
            "%oldchk=previous.chk\n#p UB3LYP/6-31+G(d) Stable=Opt Geom=AllCheck Guess=Read\n\n";
        assert!(submitted(stable, false).is_err());
        let text = submitted(stable, true).unwrap();
        assert!(text.contains("%oldchk=D:\\jobs\\job-test\\seed.chk"));
        assert!(!text.contains("previous.chk"));
        assert!(submitted("#p HF/STO-3G Geom=AllCheck\n\n", false).is_err());
    }

    #[test]
    fn rejects_uncontrolled_input() {
        for directive in [
            "%RWF=outside",
            "%subst l101 bad",
            "%CPU=0-3",
            "%KJob=1",
            "%NoSave",
            "%mem=1GB\n%MEM=512MB",
            "%nproc=1\n%nprocshared=1",
        ] {
            assert!(
                submitted(&format!("{directive}\n{WATER}"), false).is_err(),
                "{directive}"
            );
        }
        for route in [
            "External=foo",
            "IOp(1/2=1)",
            "ext=foo",
            "Output=Wfn",
            "SCRF=(SMD,External=foo)",
            "NMR\n%chk=x",
            "SCF=(XQC)\rExternal=foo",
        ] {
            assert!(
                submitted(&WATER.replace(" SP", &format!(" {route}")), false).is_err(),
                "{route}"
            );
        }
        for tail in [
            "--Link1--\n#p HF\n\n",
            "@abc",
            " @D:\\a",
            "#p HF",
            "%chk=x",
            "水",
            "\0",
        ] {
            assert!(
                submitted(&format!("{WATER}{tail}"), false).is_err(),
                "{tail}"
            );
        }
    }

    #[test]
    fn allocation_changes_only_link0_and_preserves_input() {
        let raw="\u{feff}%cHk=C:\\old\\before.chk\r\n %nProc = 2  \r\n%MEM = 32 MW\r\n#p HF/Gen\r\n\r\nwater\r\n\r\n0 1\r\nO 0 0 0\r\n\r\nO 0\r\n6-31G(d)\r\n****\r\n\r\n";
        assert_eq!(
            resources(raw).unwrap(),
            Resources {
                cores: 2,
                memory_bytes: 256 << 20
            }
        );
        let assigned = Resources {
            cores: 3,
            memory_bytes: 512 << 20,
        };
        let deck = with_resources(raw, assigned).unwrap();
        assert_eq!(
            deck,
            raw.replace(" = 2  ", " = 3  ").replace("32 MW", "512MB")
        );
        assert_eq!(resources(&deck).unwrap(), assigned);
        let bare = with_resources(WATER, assigned).unwrap();
        assert_eq!(bare, format!("%nprocshared=3\n%mem=512MB\n{WATER}"));
        assert_eq!(
            resources(WATER).unwrap(),
            Resources {
                cores: 1,
                memory_bytes: 256 << 20
            }
        );
        for bad in ["%nproc=0", "%mem=0GB", "%mem=4GB\n%mem=128MB", "%RWF=bad"] {
            assert!(with_resources(&format!("{bad}\n{WATER}"), assigned).is_err())
        }
        assert!(with_resources(
            WATER,
            Resources {
                cores: 1,
                memory_bytes: 1
            }
        )
        .is_err());
        assert!(with_resources(
            WATER,
            Resources {
                cores: 0,
                memory_bytes: 1 << 20
            }
        )
        .is_err());
    }

    #[test]
    fn scratch_variables_are_per_process() {
        for path in [r"D:\job-a\scratch", r"D:\job-b\scratch"] {
            let values = environment(Path::new(r"C:\fixtures\gaussian"), Path::new(path));
            let vars = String::from_utf16_lossy(&values);
            for key in ["TEMP", "TMP", "GAUSS_SCRDIR"] {
                assert!(vars
                    .split('\0')
                    .any(|entry| entry == format!("{key}={path}")));
            }
        }
    }

    #[test]
    fn oniom_is_confined_to_two_inline_layers_with_checked_boundary_bonds() {
        let raw="#p ONIOM(B3LYP/6-31G(d):PM6) Opt Freq Geom=Connectivity\n\nethane\n\n0 1 0 1 0 1\nC 0 0 0 0 H\nC -1 1.5 0 0 L H 1\nH 0 -1 0 0 H\nH 0 0 1 0 H\nH 0 0 0 1 H\nH 0 2.5 0 0 L\nH 0 1.5 -1 0 L\nH 0 1.5 0 -1 L\n\n1 2 1.0 3 1.0 4 1.0 5 1.0\n2 6 1.0 7 1.0 8 1.0\n3\n4\n5\n6\n7\n8\n\n";
        let text = submitted(raw, false).unwrap();
        assert!(text.contains("C -1 1.5 0.0 0.0 L H 1"));
        assert!(text.contains("1 2 1.0 3 1.0 4 1.0 5 1.0"));
        let level = "B3LYP/6-31G(d):PM6";
        assert!(submitted(&raw.replace("0 1 0 1 0 1", "0 1 0 2 0 2"), false).is_err());
        assert!(submitted(&raw.replace("0 1 0 1 0 1", "0 2 0 1 0 1"), false).is_err());
        assert!(submitted(
            &raw.replace(
                "Opt Freq",
                "Opt Freq SCF=(Tight,XQC,MaxCycle=128) Int=(Grid=UltraFine)"
            ),
            false
        )
        .is_ok());
        for allowed in ["HF/STO-3G:AM1", "MP2/6-31G(d,p):PM3", "PBE1PBE/def2SVP:PM6"] {
            assert!(
                submitted(
                    &raw.replace(level, allowed)
                        .replace("Opt Freq", "SP SCF=(XQC,MaxCycle=256) Int=UltraFine NoSymm"),
                    false
                )
                .is_ok(),
                "{allowed}"
            );
        }
        for bad in [
            "HF/Gen:PM6",
            "External/6-31G:PM6",
            "HF/STO-3G:UFF",
            "HF/STO-3G:PM6:PM3",
            "HF/STO-3G:PM6/params",
            "HF/C:temp:PM6",
            "HF/STO-3G:PM6=Read",
            "HF/STO-3G:External",
        ] {
            assert!(submitted(&raw.replace(level, bad), false).is_err(), "{bad}")
        }
        for (from, to) in [
            ("Geom=Connectivity", ""),
            ("Opt Freq", "SP ExtraBasis"),
            ("Opt Freq", "SP SCF=(External=foo)"),
            ("Opt Freq", "SP SCF=(A:B)"),
            ("Opt Freq", "SP HF/STO-3G"),
            ("0 1 0 1 0 1", "0 1 0 1"),
            ("0 1 0 1 0 1", "0 1 0 1 1 2"),
            ("L H 1", "L"),
            ("L H 1", "L H 3"),
            ("L H 1", "L H 9"),
            ("L H 1", "M H 1"),
            ("1 2 1.0", "1 2 2.0"),
            ("1 2 1.0", "1 2 1.0 2 1.0"),
            ("C -1", "N -1"),
            ("C -1", "C 2"),
            ("C -1", "C"),
            ("8\n\n", "8\n\nparameters\n\n"),
        ] {
            assert!(
                submitted(&raw.replace(from, to), false).is_err(),
                "{from} -> {to}"
            );
        }
        assert!(submitted(&WATER.replace("HF/STO-3G", "HF/STO-3G:PM6"), false).is_err());
    }

    #[test]
    fn resource_boundaries() {
        for resource in [
            "%nprocshared=5",
            "%nproc=0",
            "%mem=0MB",
            "%mem=129MW",
            "%mem=9000000000000000000GB",
            "%mem=2GB",
        ] {
            assert!(
                submitted(&format!("{resource}\n{WATER}"), false).is_err(),
                "{resource}"
            );
        }
        let text = submitted(&format!("%nproc=4\n%Mem = 128MW\n{WATER}"), false).unwrap();
        assert!(text.contains("%nprocshared=4"));
    }

    #[test]
    fn exit_and_final_marker_must_agree() {
        let ok = b" ...\r\n Normal termination of Gaussian 16 at Mon Dec 21 10:22:33 2026.\r\n\r\n";
        assert!(finished(Some(0), ok));
        assert!(!finished(Some(1), ok));
        assert!(!finished(
            Some(0),
            b"Normal termination of Gaussian 16\n Error termination"
        ));
        assert!(!finished(Some(0), b"Normal termination of Gaussian 160"));
        assert!(!finished(Some(0), b""));
    }

    #[test]
    fn extended_level_and_special_cards() {
        for level in [
            "HCTH93",
            "tHCTH",
            "B2PLYPD",
            "mPW2PLYP",
            "mPW2PLYPD",
            "DSDPBEP86",
            "PBE0DH",
            "PBEQIDH",
        ] {
            let raw=WATER.replace("HF/STO-3G SP",&format!("{level}/def2SVP TDA=(NStates=10,Root=1) Int=(Grid=UltraFine) SCF=(XQC,VShift=-1) Field=X+10"));
            assert!(submitted(&raw, false).is_ok(), "{level}");
        }
        for (route, tail) in [
            ("wB97XD/GenECP", "O H 0\nSTO-3G\n****\n\nO 0\nSDD\n\n"),
            ("HF/STO-3G Opt=ModRedundant", "B 1 2 S 4 0.1\n\n"),
            (
                "HF/STO-3G Freq=ReadIsotopes",
                "298.15 1.0 1.0\n16\n1\n2.01410178\n\n",
            ),
            (
                "HF/STO-3G Polar CPHF=(RdFreq,NoStatic)",
                "589.3nm 0.0 10000.0cm\n\n",
            ),
            ("HF/STO-3G SCRF=(IEFPCM,Read)", "Eps=45.0\nEpsInf=1.4\n\n"),
            (
                "HF/STO-3G Pop=(Full,NBORead)",
                " $NBO BNDIDX DIPOLE RESONANCE 3CBOND $END\n\n",
            ),
        ] {
            let input = WATER.replace("HF/STO-3G SP", route);
            assert!(submitted(&input, false).is_err(), "missing {route}");
            let deck = submitted(&(input + tail), false).unwrap();
            assert!(deck.replace("\r\n", "\n").ends_with(tail));
        }
    }

    #[test]
    fn verifies_card_boundaries_and_rejects_file_options() {
        let input = WATER.replace(" SP", " Pop=NBORead");
        assert!(submitted(&(input + "$NBO BNDIDX $END\n\nFILE=bad\n"), false).is_err());
        let raw = WATER.replace(" SP", " SCRF=(IEFPCM,Read)");
        assert!(submitted(&(raw + "FILE=bad\n\n"), false).is_err());
        for (route, tail) in [
            ("Freq=ReadIsotopes", "298.15,1.0,1.0\n16\n1\n1\n\n"),
            ("Polar CPHF=RdFreq", "0.01au,500nm\n\n"),
        ] {
            assert!(submitted(&(WATER.replace(" SP", &format!(" {route}")) + tail), false).is_ok());
        }
        let bad =
            WATER.replace(" SP", " Opt=QST2") + "product\n\n1 2\nO 1 0 0\nH 0 0 1\nH 1 0 0\n\n";
        assert!(submitted(&bad, false).is_err());
        let bad = WATER.replace(" SP", " Opt=ModRedundant") + "B 1 5 S 4 0\n";
        assert!(submitted(&bad, false).is_err());
    }

    #[test]
    fn nbo_options_cannot_escape_the_inline_card() {
        let input = WATER.replace(" SP", " Pop=NBORead");
        let valid = " $nbo DIPOLE $end\n\n";
        assert!(submitted(&(input.clone() + valid), false).is_ok());
        assert!(submitted(&(WATER.to_string() + valid), false).is_err());
        for tail in [
            "$NBO FILE=X $END",
            "$NBO ARCHIVE $END",
            "$NBO DIPOLE $END\n$NBO RESONANCE $END",
            "$NBO DIPOLE $END\n@file",
            "$NBO DIPOLE $END FILE=a",
            "$NBO $END",
            "$NBO DIPOLE DIPOLE $END",
            "$NBO DIPOLE $END\n$DEL $END",
        ] {
            assert!(submitted(&(input.clone() + tail), false).is_err(), "{tail}")
        }
    }

    #[test]
    fn qst_and_tagged_coordinates_are_normalized_without_rewriting_other_cards() {
        let mut qst = WATER.replace(" SP", " Opt=QST3");
        qst.push_str("product\n\n0 1\nO 1 0 0\nH 0 0 1\nH 1 0 0\n\n");
        assert!(submitted(&qst, false).is_err());
        qst.push_str("guess\n\n0 1\nO 2 0 0\nH 0 0 1\nH 1 0 0\n\n");
        assert!(submitted(&qst, false).unwrap().contains("O 2.0 0.0 0.0"));
        assert!(submitted(&qst.replace("O 2 0 0", "C 2 0 0"), false).is_err());
        let cp="#p HF/STO-3G Counterpoise=2\n\ncp\n\n0 1 0 2 0 2\nH(Fragment=1) 0 0 0\nH(Fragment=2) 1 0 0\n\n";
        assert!(submitted(cp, false)
            .unwrap()
            .contains("H(Fragment=2) 1.0 0.0 0.0"));
        assert!(submitted(&cp.replace("Fragment=2", "Fragment=1"), false).is_err());
        let amber="#p AMBER Geom=Connectivity\n\nmm\n\n0 1\nC-CT--0.1 -1 0 0 0\nH-HC-0.1 1 0 0\n\n1 2 1.0\n2\n\n";
        assert!(submitted(amber, false)
            .unwrap()
            .contains("C-CT--0.1 -1 0.0 0.0 0.0"));
        assert!(submitted(&amber.replace("H-HC-0.1", "H"), false).is_err());
    }

    #[test]
    fn scan_cards_do_not_open_path_access() {
        let scan = "#p HF/STO-3G Scan\n\nh2\n\n0 1\nH\nH 1 R1\n\nVariables:\nR1 0.74 10 0.01\n\n";
        assert!(submitted(scan, false)
            .unwrap()
            .replace("\r\n", "\n")
            .ends_with(scan));
        assert!(submitted(&scan.replace("Variables:\n", ""), false).is_ok());
        assert!(submitted(&scan.replace("Variables:", "C:filename"), false).is_err());
        assert!(submitted(&scan.replace("10 0.01", ""), false).is_err());
        assert!(submitted(&WATER.replace(" SP", " Scan"), false).is_err());
    }

    #[test]
    fn accepts_inline_theory_and_additional_sections() {
        for level in [
            "PM6",
            "CCSD(T)/cc-pVTZ",
            "HF/STO-3G",
            "B3LYP/6-31G(d,p)",
            "M062X/def2TZVP",
            "CASSCF(4,6)/6-311++G(d,p)",
            "LC-wHPBE/aug-cc-pVDZ",
            "W1RO",
            "MINDO3",
            "ROHF/SDD",
            "wB97XD/def2TZVP",
        ] {
            let input=WATER.replace("HF/STO-3G SP",&format!("{level} Opt=(Tight,CalcFC) Freq\n Int=UltraFine SCF=(XQC,MaxCycle=512) EmpiricalDispersion=GD3BJ SCRF=(SMD,Solvent=Water)"));
            assert!(submitted(&input, false).is_ok(), "{level}");
        }
        for (route, extra) in [
            ("M062X/def2TZVP TD(NStates=10,Root=1) Nosymm", ""),
            (
                "HF/Gen Opt = (ModRedundant, CalcFC)",
                "B 1 2 S 4 0.2\n\nO H 0\nSTO-3G\n****\n\n",
            ),
            (
                "B3LYP/6-31G(d) SCRF=(SMD,Solvent=Generic,Read)",
                "Eps=42.0\n\n",
            ),
        ] {
            let text = submitted(&(WATER.replace("HF/STO-3G SP", route) + extra), false).unwrap();
            assert!(text.contains(extra.trim().replace('\n', "\r\n").as_str()));
        }
    }

    #[test]
    fn rejects_ambiguous_or_outside_reads() {
        for bad in [
            "Guess = Read",
            "Guess=(Mix,Read)",
            "Opt=ReadCartesianFC",
            "Guess=TCheck",
            "Geom=AllCheck",
            "Opt=RCFC",
        ] {
            assert!(
                submitted(&WATER.replace(" SP", &format!(" {bad}")), false).is_err(),
                "{bad}"
            );
        }
        for bad in [
            "SCF=(XQC,E x t e r n a l=foo)",
            "HF/foo)IOp(",
            "SCF=(XQC)Output=WFN",
            "Pop=NBO7Read",
        ] {
            assert!(
                submitted(&WATER.replace(" SP", &format!(" {bad}")), false).is_err(),
                "{bad}"
            );
        }
        for bad in [
            r"\\server\share",
            r"C:\jobs\..\tmp",
            r"C:\jobs\seed.chk:stream",
            r"C:\jobs\中",
            r"C:\jobs\job name",
            r"\jobs",
            "relative",
        ] {
            assert!(local(Path::new(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn log_review_rejects_unreadable_or_overlong_data_after_a_normal_marker() {
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("read failed"))
            }
        }

        let dir = Path::new(r"D:\jobs\job-test");
        let log = format!(
            " %chk={}\n #p HF/STO-3G SP\n Charge = 0 Multiplicity = 1\n\
             Standard orientation:\n ----\n Coordinates (Angstroms)\n X Y Z\n ----\n\
             1 8 0 0 0 0\n 2 1 0 0 0 1\n 3 1 0 1 0 0\n ----\n\
             SCF Done: E(RHF) = -74.0 A.U.\n Normal termination of Gaussian 16\r\n",
            dir.join("state.chk").display()
        );
        let review = |tail: &mut dyn Read| {
            review_log(
                dir,
                Path::new(r"D:\G16W\g16.exe"),
                WATER,
                log.as_bytes().chain(tail),
                CheckpointMode::None,
                None,
                false,
            )
        };
        assert!(review(&mut io::repeat(b' ').take(MAX_LOG_LINE)).is_ok());
        let issue = review(&mut io::repeat(b' ').take(MAX_LOG_LINE + 1))
            .err()
            .unwrap();
        assert!(issue.contains("单行"), "{issue}");
        let issue = review(&mut b"\xff\n".as_slice()).err().unwrap();
        assert!(issue.contains("UTF-8"), "{issue}");
        assert!(review(&mut Broken).err().unwrap().contains("read failed"));
    }

    #[test]
    fn generated_opt_freq_requires_same_model_and_end_point_in_both_sections() {
        let dir = Path::new(r"D:\jobs\job-test");
        let input = WATER.replace(" SP", " Opt Freq");
        let geometry=" Charge = 0 Multiplicity = 1\n Standard orientation:\n ----\n Center Atomic Atomic Coordinates (Angstroms)\n Number Number Type X Y Z\n ----\n 1 8 0 0 0 0\n 2 1 0 0 0 1\n 3 1 0 1 0 0\n ----\n SCF Done: E(RHF) = -74.050000 A.U.";
        let normal = " Normal termination of Gaussian 16 at test";
        let first=format!(" %chk={}\n #p HF/STO-3G Opt Freq\n ----\n{geometry}\n Optimization completed.\n{normal}\n",
            dir.join("state.chk").display());
        let link = " Link1:  Proceeding to internal job step number  2.";
        let second = format!(
            "{link}\n #N Geom=AllCheck Guess=TCheck SCRF=Check GenChk RHF/STO-3G Freq\n ----\n{geometry}\n Frequencies -- 200 500 3000\n{normal}\n");
        let verdict = |next: &str| {
            review_log(
                dir,
                Path::new(r"D:\G16W\g16.exe"),
                &input,
                format!("{first}{next}").as_bytes(),
                CheckpointMode::None,
                None,
                false,
            )
        };
        assert!(verdict(&second).is_ok());
        let enter = r" (Enter D:\G16W\l1.exe)";
        let windows = |next: &str| format!("{enter}\n{next}").replace('\n', "\r\n");
        let wrapped = windows(&second.replace(" GenChk RHF", " GenChk \n RHF"));
        let (_, digest) = verdict(&wrapped).unwrap();
        assert_eq!(
            digest,
            format!("{:x}", Sha256::digest(format!("{first}{wrapped}")))
        );
        assert!(verdict(&windows(&second)).is_ok());
        assert!(verdict(&windows(&second).replace("G16W\\l1", "g16w\\L1")).is_ok());
        for invalid in [
            windows(""),
            windows(&format!("{enter}\n{second}")),
            windows(&format!(" Entering Gaussian System\n{second}")),
            windows(&format!(" extra\n{second}")),
            windows(&second).replace("G16W", "OTHER"),
            windows(&second).replace("l1.exe", "l101.exe"),
            windows(&second).replace("l1.exe", "l1.exe.bak"),
            windows(&second).replace("number  2.", "number  3. 2."),
            format!("{second}{enter}\n"),
        ] {
            assert!(verdict(&invalid).is_err(), "{invalid}");
        }
        assert!(verdict(&second.replace(" GenChk RHF", " GenChk \n RHF")).is_ok());
        assert!(verdict(&second.replace("RHF/STO-3G", "HF/STO-3G")).is_ok());
        for wrong in [
            second.replace("RHF/STO-3G", "B3LYP/STO-3G"),
            second.replace("RHF/STO-3G", "UHF/STO-3G"),
            second.replace("STO-3G", "6-31G"),
            second.replace("Geom=AllCheck", "Geom=Check"),
            second.replace(" Freq\n", " SP\n"),
            second.replace("Guess=TCheck", "Guess=TCheck SCRF=Water"),
            second.replace("SCF Done: E(RHF)", "SCF Done: E(UHF)"),
            second.replace("-74.050000", "-74.150000"),
            second.replace("3 1 0 1 0 0", "3 1 0 1.5 0 0"),
            second.replace("Multiplicity = 1", "Multiplicity = 3"),
            second.replace(geometry, ""),
            second.replace(link, " Entering Gaussian System"),
            second.replace("number  2.", "number  3."),
            format!("{second}{second}"),
        ] {
            assert!(verdict(&wrong).is_err(), "{wrong}");
            assert!(verdict(&windows(&wrong)).is_err(), "{wrong}");
        }
    }

    #[test]
    fn restart_only_uses_private_checkpoint_copy_and_strictly_reviewed_deck() {
        let tmp = crate::native_jobs::test_workdir();
        let parent = tmp.path().join("original.chk");
        let original = b"sealed checkpoint";
        fs::write(&parent, original).unwrap();
        let digest = format!("{:x}", Sha256::digest(original));
        let opt = WATER.replace(" SP", " Opt NoSymm");
        let (level, preview) = restart_deck(&opt).unwrap();
        assert_eq!(level, "hf/sto-3g");
        assert!(preview.ends_with("#p hf/sto-3g Opt=Restart nosymm\n\n"));
        assert!(submitted(&preview, true).is_err());
        assert!(submitted(&WATER.replace(" SP", " Opt=(Restart)"), true).is_err());
        for route in [
            "SP",
            "Opt Freq",
            "Opt=TS",
            "IRC=CalcFC",
            "Opt=(Tight)",
            "Stable=Opt",
        ] {
            assert!(restart_deck(&WATER.replace(" SP", &format!(" {route}"))).is_err());
        }
        let dir = tmp.path().join("restart");
        fs::create_dir(&dir).unwrap();
        let text = execution_copy(&dir, &preview, CheckpointMode::Restart).unwrap();
        assert!(!text.contains("%oldchk"));
        assert!(text.contains(&format!("%chk={}", dir.join("state.chk").display())));
        let copy = |expected: &str| {
            stage(
                &dir,
                &text,
                Some((
                    File::open(&parent).unwrap(),
                    original.len() as u64,
                    expected,
                    CheckpointMode::Restart,
                )),
                &|| false,
            )
        };
        copy(&digest).unwrap();
        assert_eq!(fs::read(dir.join("state.chk")).unwrap(), original);
        assert!(!dir.join("seed.chk").exists());
        fs::write(dir.join("state.chk"), b"new state").unwrap();
        assert_eq!(fs::read(&parent).unwrap(), original);
        assert!(copy(&digest).is_err());
    }

    #[test]
    fn staging_does_not_modify_source_or_overwrite_a_run() {
        let tmp = crate::native_jobs::test_workdir();
        let dir = tmp.path().join("job-123");
        fs::create_dir(&dir).unwrap();
        let exe = tmp.path().join("g16.exe");
        fs::write(&exe, b"fixture only").unwrap();
        let parent = tmp.path().join("parent.chk");
        fs::write(&parent, b"parent").unwrap();
        preflight(&exe, &dir, WATER, CheckpointMode::None).unwrap();
        assert!(!dir.join("input.gjf").exists());
        let paused = run(
            &exe,
            &dir,
            WATER,
            None,
            |_| panic!("must not start"),
            || true,
        );
        assert_eq!(paused.unwrap_err(), "已取消");
        let deck = prepare(&dir, WATER, CheckpointMode::Inherit, 4, 1 << 30).unwrap();
        let digest = format!("{:x}", Sha256::digest(b"parent"));
        stage(
            &dir,
            &deck,
            Some((
                File::open(&parent).unwrap(),
                6,
                &digest,
                CheckpointMode::Inherit,
            )),
            &|| false,
        )
        .unwrap();
        assert_eq!(fs::read(dir.join("seed.chk")).unwrap(), b"parent");
        assert!(dir.join("scratch").is_dir());
        assert!(stage(&dir, WATER, None, &|| false).is_err());
        assert_eq!(fs::read_to_string(dir.join("input.gjf")).unwrap(), deck);
        assert_eq!(fs::read(&parent).unwrap(), b"parent");
    }

    #[test]
    fn staging_rechecks_space_before_copying_and_respects_cancellation() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let parent = dir.join("parent.chk");
        fs::write(&parent, b"parent").unwrap();
        let digest = format!("{:x}", Sha256::digest(b"parent"));
        let source = |size| {
            Some((
                File::open(&parent).unwrap(),
                size,
                digest.as_str(),
                CheckpointMode::Inherit,
            ))
        };
        let err = stage(dir, WATER, source(u64::MAX), &|| false).unwrap_err();
        assert!(err.contains("可用空间"), "{err}");
        assert_eq!(
            stage(dir, WATER, source(6), &|| true).unwrap_err(),
            "已取消"
        );
        assert!(!dir.join("scratch").exists());
        assert!(!dir.join("seed.chk").exists());
        assert!(!dir.join("input.gjf").exists());
        stage(dir, WATER, source(6), &|| false).unwrap();
        assert_eq!(fs::read(dir.join("seed.chk")).unwrap(), b"parent");
    }

    #[test]
    fn rejects_replaced_checkpoint_even_if_size_is_identical() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("job-new");
        fs::create_dir(&dir).unwrap();
        let parent = tmp.path().join("state.chk");
        let bytes = vec![1u8; 256 * 1024 + 1];
        fs::write(&parent, &bytes).unwrap();
        let digest = format!("{:x}", Sha256::digest(&bytes));
        let mut replaced = bytes;
        *replaced.last_mut().unwrap() = 2;
        fs::write(&parent, &replaced).unwrap();
        let source = (
            File::open(&parent).unwrap(),
            replaced.len() as u64,
            digest.as_str(),
            CheckpointMode::Inherit,
        );
        let error = stage(&dir, WATER, Some(source), &|| false).unwrap_err();
        assert!(error.contains("检查点内容"));
        assert!(!dir.join("seed.chk").exists());
        assert!(!dir.join("input.gjf").exists());
        assert_eq!(fs::read(&parent).unwrap(), replaced);
    }

    #[test]
    fn local_ascii_titles_and_required_geometry() {
        let fixture = WATER.replace("water", "water; local representative model");
        assert!(submitted(&fixture, false)
            .unwrap()
            .contains("water; local representative model"));
        for bad in [
            "#p HF/STO-3G\n\nwater\n\n0 1\n\n",
            "#p HF/STO-3G\n\nwater\n\nO 0 0 0\n\n",
            "#p HF/STO-3G\n\nwater\n\n0 0\nH 0 0 0\n\n",
        ] {
            assert!(submitted(bad, false).is_err(), "{bad}");
        }
        assert!(submitted("#p HF/STO-3G Geom=Check\n\nwater\n\n0 1\n\n", true).is_ok());
    }

    #[test]
    fn reports_minimum_for_the_failed_link_and_keeps_exit_status() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let log = dir.join("output.log");
        let failure=b" %mem=128MB\r\n Out-of-memory error in routine RdGeom-AllZAt (IEnd= 21250090 MxCore= 16777216)\r\n Use %mem=21MW to provide the minimum amount of memory required to complete this step.\r\n Error termination via Lnk1e in l101.exe\r\n";
        fs::write(&log, failure).unwrap();
        let error = verify_log(dir, 1).unwrap_err();
        for part in [
            "内存不足",
            "%mem=21MW",
            "168 MB",
            "退出码为 1",
            "output.log",
        ] {
            assert!(error.contains(part), "{error}")
        }
        fs::write(
            &log,
            b"Normal termination of Gaussian 16 at Mon Dec 21 10:22:33 2026.\n",
        )
        .unwrap();
        assert!(verify_log(dir, 0).is_ok());
        assert!(verify_log(dir, 5).unwrap_err().contains("退出码为 5"));
        fs::write(
            &log,
            b" Output truncated\n Out-of-memory error in routine RdGeom\n Use %mem=invalid",
        )
        .unwrap();
        let error = verify_log(dir, 0).unwrap_err();
        assert!(error.contains("内存不足"));
        assert!(!error.contains("invalid"));
    }

    // An isolated one-atom parser fixture. Never pass a project, seed or queue to this test.
    #[test]
    #[ignore = "runs a Gaussian job with ORBNEST_TEST_G16"]
    fn isolated_atom_frequency() {
        let exe = crate::native_jobs::test_g16();
        let sandbox = crate::native_jobs::test_workdir().keep();
        println!("isolated atom: {}", sandbox.display());
        let start = std::time::Instant::now();
        run(
            &exe,
            &sandbox,
            "%nprocshared=1\n%mem=512MB\n%chk=atom.chk\n#p UHF/STO-3G Freq NoSymm\n\nAtom fixture\n\n0 2\nH 0.0 0.0 0.0\n\n",
            None,
            |_| Ok(()),
            || start.elapsed().as_secs() > 45,
        ).unwrap();
        let log = fs::read_to_string(sandbox.join("output.log")).unwrap();
        assert!(log.contains("Sum of electronic and thermal Enthalpies"));
    }

    #[test]
    fn only_cartesian_xyz_in_the_execution_copy_get_decimal_points() {
        let raw="#p HF/STO-3G Geom=Connectivity\n\nwater 0 0 0\n\n0 1\nO 0 0 0\nH -1 -1 +2 1.000000000000001\n1 0 0D+00 1 0.5\n\n1 2 1.0 3 1.0\n2\n3\n\n";
        let run = submitted(raw, false).unwrap().replace("\r\n", "\n");
        assert!(run.contains("water 0 0 0\n\n0 1\nO 0.0 0.0 0.0\nH -1 -1.0 +2.0 1.000000000000001\n1 0 0D+00 1.0 0.5\n\n1 2 1.0 3 1.0\n2\n3\n\n"));
        assert!(raw.contains("\nO 0 0 0\n"));
        let z = "#p HF/STO-3G\n\nz\n\n0 1\nO\nH 1 R\nH 1 R 2 105\n\nR 1\n\n";
        assert!(submitted(z, false)
            .unwrap()
            .replace("\r\n", "\n")
            .ends_with(z));
        assert!(failure_hint(
            b"Wanted a floating point number as input. Found an integer as input."
        )
        .contains("小数"));
    }
}
