//! 本机整机指标快照（本机监控轮）：给 probe_metrics 的 local 分支提供与
//! METRICS_SCRIPT 同形状的 /proc 文本——前端 parseMetricsSample 零改动复用
//! （本地与远端都是终端，监控条/大屏同权）。Windows 走 kernel32/iphlpapi
//! 直读（沿 src-tauri self_proc 零新依赖先例）；Linux/BSD 本机直读 /proc +
//! 一次 df 子进程；macOS 无 procfs，走 mach/sysctl 原生计数器（mac 本机监控
//! 轮）；其余平台返回空串（前端缺 cpu 行判「不可用」整条隐藏）。
//! 纯读无副作用；计数器单位只需自洽——CPU% 与网速都是相邻采样的差分比值。
//! 诚实边界：Windows 无 loadavg 概念，负载段省略（前端按 0 显示）；
//! GetIfEntry 的 In/OutOctets 是 32 位计数，溢出回绕时单次差分出 0（前端
//! max(0,…) 已兜住），与 FinalShell 同口径。

#[cfg(windows)]
mod ffi {
    #![allow(non_snake_case)]
    #[repr(C)]
    pub struct FILETIME {
        pub lo: u32,
        pub hi: u32,
    }
    impl FILETIME {
        pub fn zero() -> Self {
            FILETIME { lo: 0, hi: 0 }
        }
        pub fn as_u64(&self) -> u64 {
            ((self.hi as u64) << 32) | self.lo as u64
        }
    }
    /// GlobalMemoryStatusEx 的缓冲（dwLength 必须先填 sizeof）。
    #[repr(C)]
    pub struct MemoryStatusEx {
        pub dw_length: u32,
        pub dw_memory_load: u32,
        pub total_phys: u64,
        pub avail_phys: u64,
        pub total_pagefile: u64,
        pub avail_pagefile: u64,
        pub total_virtual: u64,
        pub avail_virtual: u64,
        pub avail_extended_virtual: u64,
    }
    /// MIB_IFROW（iphlpapi IF-entry，SDK 稳定布局）：**无 dwSize 头**——首字段
    /// 256 WCHAR 名，第二字段 dwIndex（调用方填接口号，IPv4 接口号 1 基），
    /// 之后一串 DWORD + **8 字节**物理地址（SDK ifmib.h `MAXLEN_PHYSADDR == 8`，
    /// 头文件注释自述「一直定义为 8；对某些介质不够但布局如此」——曾按错误记忆
    /// 写 12 并脑补「尾 4 字节对齐垫」，admin_status 起全部字段错位 +4：in_octets
    /// 读到的是 dwInUcastPkts（包数），网速列单位全错且量级差 4 倍+，FFI 无跨检
    /// 静默走过）+ 计数器区 + 256 字节描述。曾按错误记忆加了 dwSize 头、漏了
    /// dwIndex——GetIfEntry 拿着偏移错位的「index」全查失败，静默全零。
    /// 下方 const 块把关键字段偏移钉死在 SDK 布局上，防再走样。
    #[repr(C)]
    pub struct MibIfRow {
        pub name: [u16; 256],
        pub index: u32,
        pub if_type: u32,
        pub mtu: u32,
        pub speed: u32,
        pub phys_addr_len: u32,
        pub phys_addr: [u8; 8],
        pub admin_status: u32,
        pub oper_status: u32,
        pub last_change: u32,
        pub in_octets: u32,
        pub in_ucast_pkts: u32,
        pub in_nucast_pkts: u32,
        pub in_discards: u32,
        pub in_errors: u32,
        pub in_unknown_protos: u32,
        pub out_octets: u32,
        pub out_ucast_pkts: u32,
        pub out_nucast_pkts: u32,
        pub out_discards: u32,
        pub out_errors: u32,
        pub out_qlen: u32,
        pub descr_len: u32,
        pub descr: [u8; 256],
    }
    // 布局契约（SDK ifmib.h 逐字段累加：512 名 + 5×4 索引/类型/MTU/速率/地址长
    // + 8 地址 + 后续 DWORD 串）——错位即编译期红，不再等真机网速「看起来能用」。
    const _: () = {
        assert!(std::mem::offset_of!(MibIfRow, admin_status) == 540);
        assert!(std::mem::offset_of!(MibIfRow, oper_status) == 544);
        assert!(std::mem::offset_of!(MibIfRow, in_octets) == 552);
        assert!(std::mem::offset_of!(MibIfRow, out_octets) == 576);
        assert!(std::mem::offset_of!(MibIfRow, descr) == 604);
    };
    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetSystemTimes(
            idle: *mut FILETIME,
            kernel: *mut FILETIME,
            user: *mut FILETIME,
        ) -> i32;
        pub fn GlobalMemoryStatusEx(buf: *mut MemoryStatusEx) -> i32;
        pub fn GetTickCount64() -> u64;
        pub fn GetDiskFreeSpaceExW(
            dir: *const u16,
            avail: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }
    #[link(name = "iphlpapi")]
    extern "system" {
        pub fn GetNumberOfInterfaces(pdwnum: *mut u32) -> u32;
        pub fn GetIfEntry(row: *mut MibIfRow) -> u32;
    }
}

/// 系统盘符（SystemRoot 所在卷，通常 C:\），带反斜杠结尾——
/// GetDiskFreeSpaceExW 与 df 形状的挂载点列共用。
#[cfg(windows)]
fn system_drive() -> String {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\WINDOWS".into());
    let mut d = root.chars().take(3).collect::<String>(); // "C:\"
    if d.len() < 3 || !d.ends_with('\\') {
        d = r"C:\".into();
    }
    d
}

#[cfg(windows)]
pub fn snapshot() -> String {
    use ffi::*;
    let mut out = String::new();

    // CPU：GetSystemTimes（100ns 计数）。kernel 段含 idle，system = kernel − idle；
    // 缩到 ms 单位——7 年内开机时长都在 f64 无损整数区（<2^53），
    // **绝不钳 u32**：idle 累计量轻松过 4.29e9 ms，钳了就饱和成假 100%。
    unsafe {
        let (mut idle, mut kernel, mut user) =
            (FILETIME::zero(), FILETIME::zero(), FILETIME::zero());
        if GetSystemTimes(&mut idle, &mut kernel, &mut user) != 0 {
            let ms = |t: u64| t / 10_000;
            let idle_ms = ms(idle.as_u64());
            let kern_ms = ms(kernel.as_u64());
            out.push_str(&format!(
                "cpu  {} 0 {} {} 0 0 0 0\n",
                ms(user.as_u64()),
                kern_ms.saturating_sub(idle_ms),
                idle_ms
            ));
        }
    }

    // 内存：GlobalMemoryStatusEx → /proc/meminfo 的 kB 口径
    unsafe {
        let mut ms = MemoryStatusEx {
            dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
            dw_memory_load: 0,
            total_phys: 0,
            avail_phys: 0,
            total_pagefile: 0,
            avail_pagefile: 0,
            total_virtual: 0,
            avail_virtual: 0,
            avail_extended_virtual: 0,
        };
        if GlobalMemoryStatusEx(&mut ms) != 0 && ms.total_phys > 0 {
            out.push_str(&format!(
                "MemTotal:       {} kB\nMemAvailable:   {} kB\n",
                ms.total_phys / 1024,
                ms.avail_phys / 1024
            ));
        }
    }

    // 运行时长：GetTickCount64（开机毫秒）
    let up = unsafe { GetTickCount64() } / 1000;
    out.push_str(&format!("{up}.00 {up}.00\n"));

    // 网络：全部非环回、非停用网卡的 In/OutOctets 求和，吐单条合成 net/dev 行
    //（解析器逐行求和、跳 lo——单行 net0 同价）。rx 在第 0 列、tx 在第 8 列。
    let (rx, tx) = if_rows_octets();
    out.push_str(&format!("net0: {rx} 0 0 0 0 0 0 0 {tx} 0 0 0 0 0 0 0\n"));

    // 磁盘：系统盘用量 → ==DF== + df -kP 尾行形状
    let drive = system_drive();
    let mut wide: Vec<u16> = drive.encode_utf16().collect();
    wide.push(0);
    unsafe {
        let (mut avail, mut total, mut free) = (0u64, 0u64, 0u64);
        if GetDiskFreeSpaceExW(wide.as_ptr(), &mut avail, &mut total, &mut free) != 0 && total > 0 {
            let kb = |b: u64| b / 1024;
            let pct = ((total - free) * 100 / total).min(100);
            out.push_str("==DF==\n");
            // Filesystem blocks used avail %cap mount（解析器正则逐列匹配）
            out.push_str(&format!(
                "{}: {} {} {} {}% {}\n",
                drive.trim_end_matches('\\'),
                kb(total),
                kb(total - free),
                kb(free),
                pct,
                drive
            ));
        }
    }
    out
}

/// 遍历接口表，返回（in_octets 之和, out_octets 之和）。GetNumberOfInterfaces
/// 的 IPv4 接口号是 **1 基**（1..=n），GetIfEntry 前填 row.index；环回
///（type 24）不计。**不按 oper_status 过滤**：legacy GetIfEntry 的 oper_status
/// 历来不可靠（坑 60），且隧道/拨号 miniport 也承载真实流量——按状态过滤只会
/// 把数据滤少；真值在计数器里。
#[cfg(windows)]
fn if_rows_octets() -> (u64, u64) {
    use ffi::*;
    unsafe {
        let mut n: u32 = 0;
        // iphlpapi 返回 DWORD 错误码：**0 = 成功**（不是 kernel32 的 BOOL 真值
        // 语义——曾写成 != 0 恰好在成功时跳过，网速恒 0）
        if GetNumberOfInterfaces(&mut n) != 0 || n == 0 {
            return (0, 0);
        }
        let (mut rx, mut tx) = (0u64, 0u64);
        for i in 1..=n {
            let mut row: MibIfRow = std::mem::zeroed();
            row.index = i;
            if GetIfEntry(&mut row) == 0 && row.if_type != 24 {
                rx += u64::from(row.in_octets);
                tx += u64::from(row.out_octets);
            }
        }
        (rx, tx)
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn snapshot() -> String {
    // Linux/BSD 本机：/proc 就在本地，直读同款文件 + 一次 df；缺文件静默跳过
    //（macOS 走下方原生计数器分支 → 前端整条隐藏只留给真未知平台）。
    let mut out = String::new();
    for f in [
        "/proc/stat",
        "/proc/meminfo",
        "/proc/uptime",
        "/proc/loadavg",
        "/proc/net/dev",
    ] {
        if let Ok(s) = std::fs::read_to_string(f) {
            out.push_str(&s);
            if !s.ends_with('\n') {
                out.push('\n');
            }
        }
    }
    out.push_str("==DF==\n");
    if let Ok(o) = std::process::Command::new("df").args(["-kP", "/"]).output() {
        if let Some(last) = String::from_utf8_lossy(&o.stdout).lines().last() {
            out.push_str(last);
            out.push('\n');
        }
    }
    out
}

/// macOS 本机快照（mac 本机监控轮）：无 procfs，全部走 mach/sysctl 原生计数器，
/// 拼出与 METRICS_SCRIPT 同形状的文本（前端解析零改动）。各段独立尽力而为：
/// 任一段失败只是缺该行（前端按既有缺省语义显示「—」），不整体消失。
///
/// 单位与形状对齐 /proc 口径（差分比值自洽即可）：
/// - cpu：HOST_CPU_LOAD_INFO 的累积 tick（user/nice/system/idle），按原值输出，
///   8 列形状同 /proc/stat（tick 是 u32，跨年被回绕；前端差分出负即丢弃该拍）。
/// - mem：hw.memsize 为 total；可用 = free+inactive+speculative+purgeable
///   （Activity Monitor「可用内存」同口径，含可回收页）。
/// - uptime：kern.boottime 与当前墙钟之差（浮点秒，同 /proc/uptime 形状）。
/// - loadavg：getloadavg 三值一行（前端首列即 load1）。
/// - net：net.link.generic.ifdata.<idx>.general 的 ifi_ibytes/ifi_obytes 求和，
///   跳过 IFF_LOOPBACK。**ifmibdata 是 packed(4)**，字段须 read_unaligned 取。
///   实测与 netstat 逐项对齐（64 位字节计数）；RTM_IFINFO2 路由消息里的同名字段
///   在 macOS 26 上恒为 32 位回绕值，不可用——故走 sysctl 而非 if_msghdr2。
/// - disk：statvfs("/")，总量/可用 kB 与已用百分比（同 df -kP 尾行形状）。
#[cfg(target_os = "macos")]
pub fn snapshot() -> String {
    use std::mem::size_of;
    let mut out = String::new();

    // SAFETY：全部只读系统调用；缓冲区与长度按 libc 声明的尺寸传入，失败即跳过。
    unsafe {
        // ---- CPU（user nice system idle）----
        #[allow(deprecated)] // libc 建议换 mach2，但本 crate 不为一个 MIG 调用新增依赖
        let host = libc::mach_host_self();
        let mut cpu: libc::host_cpu_load_info = std::mem::zeroed();
        let mut cnt = libc::HOST_CPU_LOAD_INFO_COUNT as libc::mach_msg_type_number_t;
        if libc::host_statistics(
            host,
            libc::HOST_CPU_LOAD_INFO as libc::host_flavor_t,
            &mut cpu as *mut _ as libc::host_info_t,
            &mut cnt,
        ) == libc::KERN_SUCCESS
        {
            let t = |i: libc::c_int| u64::from(cpu.cpu_ticks[i as usize]);
            out.push_str(&format!(
                "cpu  {} {} {} {} 0 0 0 0\n",
                t(libc::CPU_STATE_USER),
                t(libc::CPU_STATE_NICE),
                t(libc::CPU_STATE_SYSTEM),
                t(libc::CPU_STATE_IDLE),
            ));
        }

        // ---- 内存（MemTotal / MemAvailable，kB 口径）----
        let mut memsize: u64 = 0;
        let mut msz = size_of::<u64>();
        let ok_mem = libc::sysctlbyname(
            c"hw.memsize".as_ptr(),
            &mut memsize as *mut _ as *mut _,
            &mut msz,
            std::ptr::null_mut(),
            0,
        ) == 0;
        let mut vm: libc::vm_statistics64 = std::mem::zeroed();
        let mut vmcnt = libc::HOST_VM_INFO64_COUNT;
        let ok_vm = libc::host_statistics64(
            host,
            libc::HOST_VM_INFO64 as libc::host_flavor_t,
            &mut vm as *mut _ as libc::host_info64_t,
            &mut vmcnt,
        ) == libc::KERN_SUCCESS;
        // mach_host_self 每次调用都增加一个发送权引用。
        extern "C" {
            fn mach_port_deallocate(
                task: libc::mach_port_t,
                name: libc::mach_port_t,
            ) -> libc::c_int;
        }
        mach_port_deallocate(libc::mach_task_self_, host);
        if ok_mem && ok_vm {
            let mut pagesize: u64 = 0;
            let mut psz = size_of::<u64>();
            let ok_page = libc::sysctlbyname(
                c"hw.pagesize".as_ptr(),
                &mut pagesize as *mut _ as *mut _,
                &mut psz,
                std::ptr::null_mut(),
                0,
            ) == 0;
            if ok_page && pagesize > 0 {
                let avail_pages = u64::from(vm.free_count)
                    + u64::from(vm.inactive_count)
                    + u64::from(vm.speculative_count)
                    + u64::from(vm.purgeable_count);
                out.push_str(&format!(
                    "MemTotal:       {} kB\nMemAvailable:   {} kB\n",
                    memsize / 1024,
                    (avail_pages * pagesize) / 1024,
                ));
            }
        }

        // ---- 运行时长（kern.boottime → 浮点秒，同 /proc/uptime 形状）----
        let mut mib = [libc::CTL_KERN, libc::KERN_BOOTTIME];
        let mut boot: libc::timeval = std::mem::zeroed();
        let mut bsz = size_of::<libc::timeval>();
        if libc::sysctl(
            mib.as_mut_ptr(),
            2,
            &mut boot as *mut _ as *mut _,
            &mut bsz,
            std::ptr::null_mut(),
            0,
        ) == 0
            && boot.tv_sec > 0
        {
            let mut now: libc::timeval = std::mem::zeroed();
            if libc::gettimeofday(&mut now, std::ptr::null_mut()) == 0 {
                let up =
                    (now.tv_sec - boot.tv_sec) as f64 + (now.tv_usec - boot.tv_usec) as f64 / 1e6;
                if up >= 0.0 {
                    out.push_str(&format!("{up:.2} {up:.2}\n"));
                }
            }
        }

        // ---- 负载（三值一行；前端首列 load1）----
        let mut la = [0f64; 3];
        if libc::getloadavg(la.as_mut_ptr(), 3) > 0 {
            out.push_str(&format!("{:.2} {:.2} {:.2}\n", la[0], la[1], la[2]));
        }

        // ---- 网络（全部非环回网卡的 64 位收发字节求和）----
        let mut ifcount: i32 = 0;
        let mut isz = size_of::<i32>();
        if libc::sysctlbyname(
            c"net.link.generic.system.ifcount".as_ptr(),
            &mut ifcount as *mut _ as *mut _,
            &mut isz,
            std::ptr::null_mut(),
            0,
        ) == 0
        {
            let (mut rx, mut tx) = (0u64, 0u64);
            for idx in 1..=ifcount {
                // CTL_NET / PF_LINK / NETLINK_GENERIC / IFMIB_IFDATA / <ifindex> / IFDATA_GENERAL
                let mut nmib = [
                    libc::CTL_NET,
                    libc::PF_LINK,
                    libc::NETLINK_GENERIC,
                    libc::IFMIB_IFDATA,
                    idx,
                    libc::IFDATA_GENERAL,
                ];
                let mut data: libc::ifmibdata = std::mem::zeroed();
                let mut dsz = size_of::<libc::ifmibdata>();
                if libc::sysctl(
                    nmib.as_mut_ptr(),
                    nmib.len() as libc::c_uint,
                    &mut data as *mut _ as *mut _,
                    &mut dsz,
                    std::ptr::null_mut(),
                    0,
                ) != 0
                {
                    continue;
                }
                if data.ifmd_flags & libc::IFF_LOOPBACK as u32 != 0 {
                    continue;
                }
                let d = std::ptr::addr_of!(data.ifmd_data).read_unaligned();
                rx += d.ifi_ibytes;
                tx += d.ifi_obytes;
            }
            // 合成单行 net/dev（与 Windows 分支同形：解析器逐行求和、跳 lo）。
            out.push_str(&format!("net0: {rx} 0 0 0 0 0 0 0 {tx} 0 0 0 0 0 0 0\n"));
        }
    }

    // ---- 磁盘（statvfs("/")，按 Darwin 真实布局读取，见函数头注）----
    out.push_str("==DF==\n");
    if let Some((total_kb, avail_kb, pct)) = macos_root_disk() {
        out.push_str(&format!(
            "/: {total_kb} {} {avail_kb} {pct}% /\n",
            total_kb.saturating_sub(avail_kb)
        ));
    }
    out
}

/// 根卷用量（总量 kB / 可用 kB / 已用百分比）。statvfs 失败或总量为 0 → None。
/// libc 的 apple `statvfs` 声明与 Darwin 头一致（`fsblkcnt_t = c_uint`，故
/// f_blocks/f_bavail 是 u32，需转宽）。两点实测口径：
/// - 用 f_bavail 而非 f_bfree：APFS 上 f_bfree 含本地快照占位，bavail 才等于
///   `df` 的 Avail 列。
/// - 校准时别看 `df -h /`：Ventura+ 的 `/` 是密封只读系统卷（常报 4%），用户
///   数据在 `/System/Volumes/Data`（同一 APFS 卷组，statvfs("/") 报的是卷组
///   全量）。本实现与 `df -h /System/Volumes/Data` 同值。
#[cfg(target_os = "macos")]
fn macos_root_disk() -> Option<(u64, u64, u64)> {
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY：C 字面量以 NUL 结尾；syscall 只写调用方缓冲，长度由结构体定义。
    if unsafe { libc::statvfs(c"/".as_ptr(), &mut st) } != 0 {
        return None;
    }
    let frsize = st.f_frsize;
    let blocks = u64::from(st.f_blocks);
    let avail = u64::from(st.f_bavail);
    if frsize == 0 || blocks == 0 {
        return None;
    }
    let total_kb = blocks * frsize / 1024;
    let avail_kb = avail * frsize / 1024;
    let pct = ((blocks.saturating_sub(avail)) * 100 / blocks).min(100);
    Some((total_kb, avail_kb, pct))
}

#[cfg(not(any(windows, unix)))]
pub fn snapshot() -> String {
    String::new()
}

#[cfg(test)]
mod tests {
    #[test]
    fn snapshot_is_proc_shaped() {
        let s = super::snapshot();
        if s.is_empty() {
            return; // 不支持平台：空串=前端整条隐藏，契约即如此
        }
        assert!(s.contains("cpu "), "缺 cpu 行：{s:?}");
        assert!(s.contains("MemTotal:"), "缺 MemTotal：{s:?}");
        assert!(s.contains("==DF=="), "缺 DF 段：{s:?}");
        // cpu 行首 8 列可解析（前端 slice(1) 后取 8 列全为有限数才认）
        let cpu = s.lines().find(|l| l.starts_with("cpu ")).unwrap();
        let v: Vec<&str> = cpu.split_whitespace().skip(1).take(8).collect();
        assert_eq!(v.len(), 8, "cpu 行须 8 列：{cpu:?}");
        assert!(
            v.iter().all(|x| x.parse::<u64>().is_ok()),
            "cpu 列须非负整数：{cpu:?}"
        );
        // net 行：第 0 列 rx、第 8 列 tx（前端按位置取）。
        // windows 探针合成 net0: 行；unix 直读 /proc/net/dev（eth0:/lo: 原样），
        // 前端两形都认——按平台断言各自的形状（unix 分支在 CI ubuntu 首跑）。
        #[cfg(windows)]
        {
            let net = s
                .lines()
                .find(|l| l.starts_with("net0:"))
                .expect("缺 net0 行");
            let nums: Vec<u64> = net
                .split(':')
                .nth(1)
                .unwrap()
                .split_whitespace()
                .map(|x| x.parse().unwrap())
                .collect();
            assert!(nums.len() >= 9, "net 行须 ≥9 列：{net:?}");
        }
        #[cfg(unix)]
        {
            assert!(
                s.lines().any(|l| {
                    l.split_once(':').is_some_and(|(_, rest)| {
                        rest.split_whitespace()
                            .filter_map(|x| x.parse::<u64>().ok())
                            .count()
                            >= 16
                    })
                }),
                "缺 /proc/net/dev 接口行（接口: 16 列）：{s:?}"
            );
        }
        // DF 尾行须命中前端正则 `/^\S+\s+\d+\s+\d+\s+\d+\s+(\d+)%\s+\S+$/`
        //（metrics.tsx parseMetricsSample 的磁盘段）——三平台各写各的形状，
        // 拼错一个空格磁盘就整段「—」。
        let tail = s.split("==DF==\n").nth(1).unwrap_or("").trim_end();
        let cols: Vec<&str> = tail.split_whitespace().collect();
        assert!(
            cols.len() == 6
                && cols[1..4].iter().all(|c| c.parse::<u64>().is_ok())
                && cols[4].ends_with('%')
                && cols[4].trim_end_matches('%').parse::<u64>().is_ok(),
            "DF 尾行形状不符前端正则：{tail:?}"
        );
    }
}
