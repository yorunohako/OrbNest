use serde::Serialize;
use std::{io, mem::size_of, ptr::null_mut, thread};
use windows_sys::Win32::System::SystemInformation::{
    GetLogicalProcessorInformation, GlobalMemoryStatusEx, RelationProcessorCore, MEMORYSTATUSEX,
    SYSTEM_LOGICAL_PROCESSOR_INFORMATION,
};

// 自动分配的最低 %mem 和每个进程在 %mem 以外的预算。手填的 %mem 不强制抬高。
pub const MIN_JOB_MIB: u64 = 512;
pub const JOB_OVERHEAD_MIB: u64 = 256;

pub fn reservation_mib(memory_bytes: u64) -> u64 {
    memory_bytes.div_ceil(1 << 20) + JOB_OVERHEAD_MIB
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capacity {
    pub physical: usize,
    pub logical: usize,
    pub total_mib: u64,
    pub free_mib: u64,
    pub cores: usize,
    pub memory_mib: u64,
    pub available_mib: u64,
    pub parallel: usize,
}

fn physical_cores() -> Option<usize> {
    let mut bytes = 0;
    let stride = size_of::<SYSTEM_LOGICAL_PROCESSOR_INFORMATION>();
    // 第一次只查询缓冲区长度，第二次按 API 要求分配对齐的完整记录。
    unsafe { GetLogicalProcessorInformation(null_mut(), &mut bytes) };
    if bytes == 0 || bytes as usize % stride != 0 {
        return None;
    }
    let mut entries =
        vec![SYSTEM_LOGICAL_PROCESSOR_INFORMATION::default(); bytes as usize / stride];
    if unsafe { GetLogicalProcessorInformation(entries.as_mut_ptr(), &mut bytes) } == 0
        || bytes as usize % stride != 0
    {
        return None;
    }
    let cores = entries
        .get(..bytes as usize / stride)?
        .iter()
        .filter(|entry| entry.Relationship == RelationProcessorCore && entry.ProcessorMask != 0)
        .count();
    (cores > 0).then_some(cores)
}

fn budget(physical: Option<usize>, logical: usize, total_mib: u64, free_mib: u64) -> Capacity {
    // 无拓扑信息时按双线程核心保守估计。可用逻辑处理器也可能受进程亲和性限制。
    let physical = physical
        .filter(|&n| n > 0)
        .unwrap_or_else(|| logical.div_ceil(2))
        .min(logical);
    let cores = physical.saturating_sub(1).max(1);
    let reserve = (total_mib * 15).div_ceil(100).clamp(1024, 4096);
    let memory_mib = total_mib.saturating_sub(reserve);
    // 两个独立上限取较小值。空闲物理内存已反映在跑进程，不再减去它们的用量。
    let available_mib = free_mib.saturating_sub(reserve.min(2048)).min(memory_mib);
    let auto_slots = memory_mib / (MIN_JOB_MIB + JOB_OVERHEAD_MIB);
    // 小机器若不足一份自动预算，仍可容纳一个能通过实际内存校验的手填作业。
    let slots = auto_slots.max(u64::from(memory_mib > JOB_OVERHEAD_MIB));
    // 这里限制进程数。含自动分配时由队列按 cores 统一留一核，纯手动可用全部物理核。
    let parallel = physical.min(4).min(slots as usize);
    Capacity {
        physical,
        logical,
        total_mib,
        free_mib,
        cores,
        memory_mib,
        available_mib,
        parallel,
    }
}

pub fn detect() -> Result<Capacity, String> {
    let logical = thread::available_parallelism().map_or(1, |n| n.get());
    let mut memory = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // Windows 将总物理内存和当前可用物理内存写入同一份快照。
    if unsafe { GlobalMemoryStatusEx(&mut memory) } == 0 {
        return Err(format!("读取本机内存失败，{}", io::Error::last_os_error()));
    }
    Ok(budget(
        physical_cores(),
        logical,
        memory.ullTotalPhys >> 20,
        memory.ullAvailPhys >> 20,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn core_budget_respects_physical_cores_and_process_limit() {
        for (physical, logical, expected, usable) in [
            (Some(16), 24, 16, 15),
            (Some(8), 4, 4, 3),
            (Some(1), 2, 1, 1),
            (None, 8, 4, 3),
            (Some(0), 1, 1, 1),
        ] {
            let c = budget(physical, logical, 16384, 8000);
            assert_eq!((c.physical, c.cores), (expected, usable));
            assert_eq!(c.parallel, expected.min(4));
        }
    }

    #[test]
    fn live_budget_leaves_room_for_two_jobs_without_double_charging() {
        let c = budget(Some(8), 16, 32768, 5427);
        let job = reservation_mib(1408 << 20);
        assert_eq!(c.memory_mib, 32768 - 4096);
        assert_eq!(c.available_mib, 5427 - 2048);
        assert!(c.available_mib >= job * 2);
        let after_one = budget(Some(8), 16, c.total_mib, c.free_mib - job);
        assert_eq!(after_one.memory_mib, c.memory_mib);
        assert_eq!(after_one.available_mib, c.available_mib - job);
        assert!(after_one.available_mib >= job);
        let low = budget(Some(8), 16, c.total_mib, 1024);
        assert_eq!(low.available_mib, 0);
        assert_eq!(low.parallel, c.parallel);
    }

    #[test]
    fn memory_limits_include_overhead_and_tiny_machines_do_not_underflow() {
        assert_eq!(reservation_mib(1), 257);
        assert_eq!(reservation_mib(128 << 20), 384);
        assert_eq!(reservation_mib((128 << 20) + 1), 385);
        assert_eq!(reservation_mib(u64::MAX), (1u64 << 44) + 256);
        for (total, memory, parallel) in [
            (512, 0, 0),
            (1280, 256, 0),
            (1536, 512, 1),
            (2048, 1024, 1),
            (2560, 1536, 2),
            (8192, 6963, 4),
        ] {
            let c = budget(Some(8), 8, total, total);
            assert_eq!((c.memory_mib, c.parallel), (memory, parallel));
            assert!(c.available_mib <= c.memory_mib);
        }
    }

    #[test]
    fn windows_capacity_snapshot_is_consistent() {
        let c = detect().unwrap();
        println!("{c:?}");
        assert!(c.logical >= c.physical && c.physical >= c.cores && c.cores > 0);
        assert!(c.total_mib > 0 && c.total_mib >= c.free_mib);
        assert!(c.available_mib <= c.memory_mib && c.available_mib <= c.free_mib);
        assert!(c.parallel <= c.physical.min(4));
    }

    #[test]
    fn physical_limit_allows_manual_use_of_last_core_without_changing_auto_budget() {
        let small = budget(Some(2), 4, 16384, 8192);
        assert_eq!((small.cores, small.physical, small.parallel), (1, 2, 2));
        let desktop = budget(Some(8), 16, 16384, 8192);
        assert_eq!(
            (desktop.cores, desktop.physical, desktop.parallel),
            (7, 8, 4)
        );
    }
}
