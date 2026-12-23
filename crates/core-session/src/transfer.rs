//! 文件传输编排（C5/C6）：staging 规划、冲突决策窗、原子发布、temp 清理与重启恢复。

use super::*;

/// 注册表条目：任务快照 + cancel 句柄（与会话级 SessionHandle.transfers 同一
/// token 的第二索引）+ 节流水位（事件合并 ~5 次/秒/任务、journal ≥1s/行）。
/// R34：decision_tx=AwaitingDecision 决策通道（Some=等待人类裁决；决定/取消/
/// 拒绝即取走）；verified=提交窗口发布原语成功标记（journal 同步写，重启恢复
/// 与 OutcomeUnknown 复核的唯一绑定证据——DF5.2）。
pub(crate) struct TransferRegEntry {
    pub(crate) task: TransferTask,
    pub(crate) cancel: CancellationToken,
    pub(crate) last_emit: std::time::Instant,
    pub(crate) last_journal: std::time::Instant,
    pub(crate) decision_tx: Option<tokio::sync::oneshot::Sender<CollisionDecision>>,
    pub(crate) verified: bool,
}

/// C6/R34：staging 规划（canonical 目标 + 同目录 temp + 同目标锁键）。
pub(crate) struct StagePlan {
    /// canonical 目标目录（无尾 /）
    dir: String,
    /// 原始目标名
    name: String,
    /// canonical 完整目标路径（锁键与预检/复检/发布一律用它）
    target: String,
    /// 分片 temp（.tinyssh-part-<task_id>-<name>，与目标同目录同文件系统）
    temp: String,
    /// 同目标锁键（r:=远端命名空间 / l:=本地命名空间）
    lock_key: String,
}

/// 稳定轮（余量项）：终态传输任务保留上限——注册表曾只进不出，完成/失败卡在
/// 长跑进程里无限堆积。清最旧终态条目；Queued/Running/Committing/Cancelling/
/// AwaitingDecision/OutcomeUnknown（活跃或待核实）一律不动。
pub(crate) const TRANSFER_TERMINAL_KEEP: usize = 50;

/// 决策窗超时（决策窗原子化轮）：AwaitingDecision 最长钉住时长，超时按取消
/// 语义收尾（journal 终态行即留痕，与 cancel 不发审计同约定）。在场人类裁决
/// 以秒计，5 分钟足够宽裕；无界待决会永久占用同目标锁与 staging temp。
/// 测试构建 1s 短窗——超时回归（r34）不必等 5 分钟，生产行为同路径。
#[cfg(not(test))]
pub(crate) const DECISION_TTL: std::time::Duration = std::time::Duration::from_secs(300);
#[cfg(test)]
pub(crate) const DECISION_TTL: std::time::Duration = std::time::Duration::from_secs(1);

/// 冲突裁决走向（conflict_resolve 返回值）：终态路径（跳过/上传覆盖阻止/取消/
/// 作废/Agent 结构化失败）任务内部已收尾；RenameTo/Replace 由调用方继续编排
/// （Replace=人类下载覆盖获批，stat=批准所见那份——提交窗复检 CAS 比对一致
/// 才替换发布，变了重新裁决）。
pub(crate) enum ResolveOutcome {
    Terminal,
    RenameTo(String),
    Replace(TargetStat),
}

impl SessionManager {
    /// C5/C6 传输编排（R34：staging + 唯一发布决策表 + 取消线性化）。
    ///
    /// 流程（上传/下载对称）：canonical 目标规划 → 同目标锁（DF6.4，排队保持
    /// Queued）→ 预检（数据阶段前——冲突先裁决，不白传字节）→ temp 分片写
    ///（.tinyssh-part-<tid>-<name>，同目录）→ temp 长度核对 → Committing →
    /// 复检（存在性+size+mtime，不一致一律按新冲突 DF6.3）→ 原子 no-clobber
    /// 发布（hardlink temp→目标；竞态失败=目标被抢建按冲突重裁决）→ journal
    /// verified 证据 → temp 清理 → Succeeded。
    ///
    /// DF6.1 冻结矩阵（G3）：no-clobber=hardlink（远端 hardlink@openssh.com
    /// 扩展声明 + 发布尝试即行为验证——链接要么原子建立要么失败且绝不改动
    /// 目标；本地 std::fs::hard_link 同语义）；覆盖发布所需「目标版本约束」
    ///（CAS）在 SFTP v3+OpenSSH 扩展集与本地 syscall 均无原语 → overwrite
    /// 一律 ReplaceUnsupported 阻止（原目标零改动、无双重命名降级/bak/回滚）。
    /// 发布应答丢失/通路失稳 → Ambiguous → OutcomeUnknown（temp 保留；journal
    /// 行保持 Committing 编码供重启恢复分类；不自动重发/覆盖/清理）。
    /// 取消线性化：publish 前检查点生效（确未提交，temp 清理+Cancelled）；
    /// publish 之后提交不可逆，收尾 Succeeded 对晚到取消幂等（取消不回滚）。
    pub(crate) async fn transfer(
        &self,
        ctx: &Actor,
        sid: SessionId,
        local: PathBuf,
        remote: String,
        is_upload: bool,
        collision: Option<CollisionDecision>,
        retry_of: Option<TransferId>,
    ) -> Result<TransferHandle> {
        let h = self.get(&sid)?;
        if collision.is_some() {
            return Err(Error::InvalidInput(
                "人类冲突经决策卡裁决，不支持预传 collision 参数".into(),
            ));
        }

        let mgr = self
            .self_weak
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|w| w.upgrade())
            .ok_or(Error::SessionClosed)?;

        let tid = format!("t-{}", uuid::Uuid::new_v4());
        let handle = TransferHandle {
            id: tid.clone(),
            session_id: sid.clone(),
            kind: if is_upload {
                TransferKind::Upload
            } else {
                TransferKind::Download
            },
            local: local.clone(),
            remote: remote.clone(),
        };
        let cancel = CancellationToken::new();
        h.transfers
            .lock()
            .unwrap()
            .insert(tid.clone(), cancel.clone());

        // C5（§560）：创建先注册返回任务 ID 再开始读写——Queued 即注册表/journal/事件可见
        let task = TransferTask {
            id: tid.clone(),
            session_id: sid.clone(),
            kind: handle.kind,
            source: if is_upload {
                local.display().to_string()
            } else {
                remote.clone()
            },
            dest: if is_upload {
                remote.clone()
            } else {
                local.display().to_string()
            },
            status: TransferStatus::Queued,
            bytes_done: 0,
            total: None,
            revision: 1,
            created_at: now_unix(),
            finished_at: None,
            error: None,
            retry_of: retry_of.clone(),
            collision_decision: None,
            decision_prompt: None,
        };
        let _ = self.center.vault.transfer_journal_insert(&task);
        self.transfer_register(task, cancel.clone());

        // 执行任务（串行化并入 exec 队列之外的独立通道；MVP 直接执行）
        let h2 = h.clone();
        let _sid2 = sid.clone();
        let tid2 = tid.clone();
        let ctx2 = ctx.clone();
        let gen = h.generation.load(std::sync::atomic::Ordering::SeqCst);
        let remote2 = remote.clone();
        let local2 = local.clone();
        tokio::spawn(async move {
            if h2.generation.load(std::sync::atomic::Ordering::SeqCst) != gen {
                // 交接作废：任务从未开始读写——按 Cancelled 落账（§6.5 人类主权）
                mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("接管作废".into()));
                h2.transfers.lock().unwrap().remove(&tid2);
                return;
            }
            // R35 §366 并发闸：窗口全局 4、每会话 2，其余保持 Queued 排队。
            // 闸先于同目标锁（排队不占锁）；排队中取消/交接即时响应。
            // 先会话后全局：全局许可只发给已持会话槽、即将开跑的任务——避免「全局
            // 许可被卡在会话槽上的任务白占」的队首阻塞（否则单会话多排队会饿死他会话）。
            let mut gate_s = tokio::select! {
                s = h2.xfer_gate_session.clone().acquire_owned() => s,
                _ = cancel.cancelled() => {
                    mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("已取消（排队中）".into()));
                    h2.transfers.lock().unwrap().remove(&tid2);
                    return;
                }
            };
            let mut gate_g = tokio::select! {
                g = mgr.xfer_gate_global.clone().acquire_owned() => g,
                _ = cancel.cancelled() => {
                    mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("已取消（排队中）".into()));
                    h2.transfers.lock().unwrap().remove(&tid2);
                    return;
                }
            };
            // 闸后复查交接（排队期间接管=从未开始，按作废落账）
            if h2.generation.load(std::sync::atomic::Ordering::SeqCst) != gen {
                drop((gate_g, gate_s));
                mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("接管作废".into()));
                h2.transfers.lock().unwrap().remove(&tid2);
                return;
            }
            // R35：目录与非常规特殊文件（FIFO/设备/套接字）明确不支持。
            // NotFound 同样在此如实失败（优于后续 File::open 的含糊 IO 文案）。
            let src_path = if is_upload {
                local2.display().to_string()
            } else {
                remote2.clone()
            };
            match SessionManager::ns_stat(&h2, !is_upload, &src_path).await {
                Ok(st) if st.is_dir => {
                    let msg = "目录传输不支持：仅支持单文件（目录请先打包）".to_string();
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(msg.clone()));
                    h2.transfers.lock().unwrap().remove(&tid2);
                    return;
                }
                Ok(st) if is_upload && st.kind == Some(EntryKind::Other) => {
                    let msg = format!("仅支持普通文件上传，不支持特殊文件：{src_path}");
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(msg));
                    h2.transfers.lock().unwrap().remove(&tid2);
                    return;
                }
                Err(Error::SftpPathNotFound { .. }) => {
                    let msg = format!("源文件不存在：{src_path}");
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(msg.clone()));
                    h2.transfers.lock().unwrap().remove(&tid2);
                    return;
                }
                _ => {} // 其余 stat 错误不拦截——数据阶段以真实读写错误落账
            }
            let human_path = ctx2.is_human();
            // 远端上传能力预检：若服务端未声明 hardlink@openssh.com，数据阶段前快速失败，
            // 避免完整上传 100% 字节后才在提交窗口报错浪费流量。
            if is_upload {
                match h2.channel.supports_hardlink_publish().await {
                    Ok(true) => {}
                    Ok(false) => {
                        let msg = Error::ReplaceUnsupported {
                            capability: "hardlink".into(),
                        }
                        .to_string();
                        mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(msg));
                        h2.transfers.lock().unwrap().remove(&tid2);
                        return;
                    }
                    Err(e) => {
                        mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(e.to_string()));
                        h2.transfers.lock().unwrap().remove(&tid2);
                        return;
                    }
                }
            }
            // C6/R34：canonical 目标规划（预检前置）。失败=确未提交，直接失败。
            // 十轮：通道已就绪——补偿清理重启恢复登记的远端 temp（尽力而为，
            // 失败保留登记下次再试；Queued 未起传任务推导的 temp 不存在，连续
            // 失败 3 次自动作废）
            mgr.drain_pending_remote_temps(&h2).await;
            let plan =
                match SessionManager::stage_plan(&h2, is_upload, &local2, &remote2, &tid2).await {
                    Ok(p) => p,
                    Err(e) => {
                        mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(e.to_string()));
                        h2.transfers.lock().unwrap().remove(&tid2);
                        return;
                    }
                };
            // 同目标串行（DF6.4）：排队保持 Queued，持锁至终态（统一收尾释放）。
            // 锁内复查交接（排队期间接管=从未开始，按作废落账）。
            let lock = mgr.target_lock(&plan.lock_key);
            let mut _guard = lock.lock().await;
            if h2.generation.load(std::sync::atomic::Ordering::SeqCst) != gen {
                mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("接管作废".into()));
                h2.transfers.lock().unwrap().remove(&tid2);
                return;
            }
            let cancel2 = cancel.clone();
            // 统一收尾（锁释放 + 会话级句柄清理）；显式调用保证每条路径只走一次
            struct Guard {
                h: Arc<SessionHandle>,
                tid: String,
            }
            impl Guard {
                fn done(self) {} // 消费即放弃显式清理（drop 仍兜底）
            }
            impl Drop for Guard {
                fn drop(&mut self) {
                    self.h.transfers.lock().unwrap().remove(&self.tid);
                }
            }
            let g = Guard {
                h: h2.clone(),
                tid: tid2.clone(),
            };

            // ---- 预检（数据阶段前；冲突先裁决不白传字节）----
            let mut intent: Option<String> = None; // None=原目标名（新文件）；Some=keep-both 候选名
                                                   // 人类下载覆盖获批（2026-10-30）：Some(stat)=批准所见那份，提交窗复检
                                                   // CAS 比对一致才替换发布（变了重新裁决——覆盖授权只针对看到的文件）
            let mut replace_approved: Option<TargetStat> = None;
            match SessionManager::ns_stat(&h2, is_upload, &plan.target).await {
                Ok(st) => {
                    let tstat = Some(TargetStat {
                        size: st.size,
                        mtime: st.mtime,
                    });
                    if human_path {
                        // 预检阶段尚未写任何临时文件：等待人类裁决（最长 300s）期间释放
                        // 目标锁与并发闸，避免 2/4 张待决冲突卡饿死其余正常传输；裁决后按
                        // 全局固定锁序（gate_s → gate_g → target_lock）重取，零死锁风险。
                        drop(_guard);
                        drop(gate_g);
                        drop(gate_s);
                        let decision = mgr
                            .transfer_await_decision(
                                &tid2,
                                &plan.target,
                                tstat.clone(),
                                "target_exists",
                                &cancel2,
                            )
                            .await;
                        let Some(decision) = decision else {
                            g.done();
                            return;
                        };
                        match decision {
                            CollisionDecision::Skip => {
                                mgr.transfer_finish(&tid2, TransferStatus::Skipped, 0, None);
                                g.done();
                                return;
                            }
                            CollisionDecision::Overwrite if is_upload => {
                                let msg = Error::ReplaceUnsupported {
                                    capability: "target_version_constraint".into(),
                                }
                                .to_string();
                                mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(msg));
                                g.done();
                                return;
                            }
                            CollisionDecision::Overwrite => {
                                let Some(st) = tstat else {
                                    let msg = Error::ReplaceUnsupported {
                                        capability: "target_version_constraint".into(),
                                    }
                                    .to_string();
                                    mgr.transfer_finish(
                                        &tid2,
                                        TransferStatus::Failed,
                                        0,
                                        Some(msg),
                                    );
                                    g.done();
                                    return;
                                };
                                replace_approved = Some(st);
                            }
                            CollisionDecision::KeepBoth => {}
                        }
                        // 按原全局顺序重取并发闸与同目标锁
                        gate_s = tokio::select! {
                            s = h2.xfer_gate_session.clone().acquire_owned() => s,
                            _ = cancel2.cancelled() => {
                                mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("已取消（排队中）".into()));
                                g.done();
                                return;
                            }
                        };
                        gate_g = tokio::select! {
                            g_perm = mgr.xfer_gate_global.clone().acquire_owned() => g_perm,
                            _ = cancel2.cancelled() => {
                                mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("已取消（排队中）".into()));
                                g.done();
                                return;
                            }
                        };
                        if h2.generation.load(std::sync::atomic::Ordering::SeqCst) != gen {
                            drop((gate_g, gate_s));
                            mgr.transfer_finish(
                                &tid2,
                                TransferStatus::Cancelled,
                                0,
                                Some("接管作废".into()),
                            );
                            g.done();
                            return;
                        }
                        _guard = lock.lock().await;
                        if h2.generation.load(std::sync::atomic::Ordering::SeqCst) != gen {
                            drop((_guard, gate_g, gate_s));
                            mgr.transfer_finish(
                                &tid2,
                                TransferStatus::Cancelled,
                                0,
                                Some("接管作废".into()),
                            );
                            g.done();
                            return;
                        }
                        if cancel2.is_cancelled() {
                            mgr.transfer_finish(
                                &tid2,
                                TransferStatus::Cancelled,
                                0,
                                Some("已取消".into()),
                            );
                            g.done();
                            return;
                        }
                        if matches!(decision, CollisionDecision::KeepBoth) {
                            match SessionManager::keep_both_candidate(
                                &h2, is_upload, &plan.dir, &plan.name,
                            )
                            .await
                            {
                                Ok(cand) => intent = Some(cand),
                                Err(e) => {
                                    mgr.transfer_finish(
                                        &tid2,
                                        TransferStatus::Failed,
                                        0,
                                        Some(e.to_string()),
                                    );
                                    g.done();
                                    return;
                                }
                            }
                        }
                    } else {
                        match SessionManager::conflict_resolve(
                            &mgr,
                            &h2,
                            &tid2,
                            &cancel2,
                            human_path,
                            collision,
                            is_upload,
                            &plan.target,
                            tstat,
                            "target_exists",
                            &plan.dir,
                            &plan.name,
                            &plan.temp,
                            "preflight",
                        )
                        .await
                        {
                            ResolveOutcome::RenameTo(cand) => intent = Some(cand),
                            ResolveOutcome::Replace(st) => replace_approved = Some(st),
                            ResolveOutcome::Terminal => {
                                g.done();
                                return;
                            } // 终态已落（跳过/阻止/结构化失败）
                        }
                    }
                }
                Err(Error::SftpPathNotFound { .. }) => {} // 新文件路径
                Err(e) => {
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(e.to_string()));
                    g.done();
                    return;
                }
            }

            // ---- 数据阶段（temp staging）----
            // rev-r32 低-2 沿袭：仅 Queued→Running（取消竞窗不回跳）；
            // R34：预检决策完成回 Running（决策卡关闭，提示载荷留待 finish 清）
            mgr.transfer_apply(&tid2, |t| {
                if t.status == TransferStatus::Queued {
                    t.status = TransferStatus::Running;
                } else if t.status == TransferStatus::AwaitingDecision {
                    t.status = TransferStatus::Running;
                }
            });
            let p_tid = tid2.clone();
            let p_mgr = mgr.clone();
            let p_origin = std::time::Instant::now();
            let p_last_ms = std::sync::atomic::AtomicU64::new(0);
            let progress = move |done: u64, total: Option<u64>| {
                let elapsed = p_origin.elapsed().as_millis() as u64;
                let last = p_last_ms.load(std::sync::atomic::Ordering::Relaxed);
                let is_end = total.is_some_and(|t| done >= t);
                if !is_end && last != 0 && elapsed.saturating_sub(last) < 100 {
                    return;
                }
                p_last_ms.store(elapsed.max(1), std::sync::atomic::Ordering::Relaxed);
                p_mgr.transfer_apply(&p_tid, |t| {
                    t.bytes_done = done;
                    t.total = total;
                });
            };
            let temp_path = std::path::PathBuf::from(&plan.temp);
            // cancel 即时性轮（挂死 IO）：编排层 select 包传输——此前裸 await，
            // 取消只靠传输环内分片间检查，死网络上单个 write_all 挂死=「取消中」
            // 永不收敛（同目标锁+会话槽全被钉住）。select 掉 future=IO await 点
            // 即断（russh sftp 请求丢弃安全，连接由 close 收尾），挂死传输秒级
            // 转 Cancelled。
            let r = if is_upload {
                tokio::select! {
                    r = h2.channel.upload(&local2, &plan.temp, &cancel2, &progress) => r,
                    _ = cancel2.cancelled() => Err(Error::Cancelled),
                }
            } else {
                tokio::select! {
                    r = h2.channel.download(&remote2, &temp_path, &cancel2, &progress) => r,
                    _ = cancel2.cancelled() => Err(Error::Cancelled),
                }
            };
            let staged_bytes = match r {
                Ok(b) => b,
                Err(Error::Cancelled) => {
                    // 确未提交：temp 清理（远端清理失败则入补偿队列，后续传输自动补清）
                    if !SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await && is_upload
                    {
                        mgr.enqueue_pending_remote_temp(&h2, &tid2);
                    }
                    mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("已取消".into()));
                    g.done();
                    return;
                }
                Err(e) => {
                    if !SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await && is_upload
                    {
                        mgr.enqueue_pending_remote_temp(&h2, &tid2);
                    }
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(e.to_string()));
                    g.done();
                    return;
                }
            };
            // temp 长度核对（契约：stat 临时文件核对长度；不符=staging 不完整）
            match SessionManager::ns_stat(&h2, is_upload, &plan.temp).await {
                Ok(st) if st.size == Some(staged_bytes) => {}
                other => {
                    SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                    let msg = format!(
                        "temp 长度核对不符（写 {staged_bytes}，stat {:?}）——未提交",
                        other.ok().and_then(|s| s.size)
                    );
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(msg.clone()));
                    g.done();
                    return;
                }
            }

            // ---- 提交窗口（Committing）：复检 → 发布 → 证据 → 清理 ----
            mgr.transfer_apply(&tid2, |t| {
                if !t.status.is_terminal() {
                    t.status = TransferStatus::Committing;
                }
            });
            let mut rounds = 0u32;
            loop {
                rounds += 1;
                if rounds > 16 {
                    // 病态竞态回环防线：每轮复检不一致都真实重裁决，16 轮远超正常
                    SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                    mgr.transfer_finish(
                        &tid2,
                        TransferStatus::Failed,
                        0,
                        Some("发布复检竞态回环超限，已阻止提交".into()),
                    );
                    g.done();
                    return;
                }
                let final_name = intent.clone().unwrap_or_else(|| plan.name.clone());
                // 上传也按会话通路取分隔符：远端 SFTP 是 '/'，本机 Windows 是 '\'。
                // Windows canonicalize 的 \\?\ 前缀下不能混入 '/'。
                let final_path = if is_upload {
                    join_path_segment(&plan.dir, h2.channel.path_separator(), &final_name)
                } else {
                    std::path::Path::new(&plan.dir)
                        .join(&final_name)
                        .to_string_lossy()
                        .into_owned()
                };
                // 复检（DF6.3 存在性+size+mtime）：发布路径一律复检；不一致一律按
                // 新冲突（L3：显式 overwrite 只针对批准所见那份——覆盖获批时 stat
                // 一致即 CAS 通过直接替换发布，变了才重新裁决）
                match SessionManager::ns_stat(&h2, is_upload, &final_path).await {
                    Ok(st) => {
                        let tstat = Some(TargetStat {
                            size: st.size,
                            mtime: st.mtime,
                        });
                        if replace_approved.as_ref() != tstat.as_ref() {
                            match SessionManager::conflict_resolve(
                                &mgr,
                                &h2,
                                &tid2,
                                &cancel2,
                                human_path,
                                collision,
                                is_upload,
                                &final_path,
                                tstat,
                                "stat_changed_since_preflight",
                                &plan.dir,
                                &plan.name,
                                &plan.temp,
                                "recheck",
                            )
                            .await
                            {
                                ResolveOutcome::RenameTo(cand) => {
                                    // 换道 keep-both 即放弃覆盖授权：不清会泄漏到
                                    // cand 路径（授权只属于被批准的那份目标）
                                    replace_approved = None;
                                    intent = Some(cand);
                                    continue;
                                }
                                ResolveOutcome::Replace(st) => {
                                    // CAS 闭环：批准所见=刚复检的这份，但决策窗内
                                    // 目标仍可能被外部改动——必须回环重 stat 复验，
                                    // 一致才落发布，变了重新裁决（与预检路径同编排）
                                    replace_approved = Some(st);
                                    continue;
                                }
                                ResolveOutcome::Terminal => {
                                    g.done();
                                    return;
                                }
                            }
                        }
                    }
                    Err(Error::SftpPathNotFound { .. }) => {} // 复检一致：目标不存在
                    Err(e) => {
                        // 复检通路失败=无法判定（提交未开始，确未提交）
                        SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                        mgr.transfer_finish(
                            &tid2,
                            TransferStatus::Failed,
                            0,
                            Some(format!("复检失败（未提交）：{e}")),
                        );
                        g.done();
                        return;
                    }
                }
                // 取消检查点（线性化点=下方 publish）：publish 前 → 确未提交
                if cancel2.is_cancelled() {
                    SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                    mgr.transfer_finish(
                        &tid2,
                        TransferStatus::Cancelled,
                        0,
                        Some("已取消（提交窗口内）".into()),
                    );
                    g.done();
                    return;
                }
                if fault::active("pre_publish") {}
                fault::pause("pre_publish").await;
                // 暂停窗内到达的取消仍线性化在 publish 前（线性化点=publish 本身，
                // 不是暂停起点——否则「取消」后目标仍被写入）
                if cancel2.is_cancelled() {
                    SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                    mgr.transfer_finish(
                        &tid2,
                        TransferStatus::Cancelled,
                        0,
                        Some("已取消（提交窗口内）".into()),
                    );
                    g.done();
                    return;
                }
                let publish_res = if fault::active("drop_link_response") && is_upload {
                    // C13 注入（分离续跑）：请求照发——服务端真实提交；应答弃收，
                    // 本侧按 Ambiguous 归一（提交与否不可知）。仅远端通路可注入
                    // （本地 syscall 无「应答丢失」形态）。
                    let h3 = h2.clone();
                    let t3 = plan.temp.clone();
                    let f3 = final_path.clone();
                    tokio::spawn(async move {
                        let _ = h3.channel.publish_hardlink(&t3, &f3).await;
                    });
                    Ok(PublishOutcome::Ambiguous)
                } else if !is_upload && replace_approved.is_some() {
                    // 人类下载覆盖获批（复检 CAS 已过——目标仍是批准所见那份）：
                    // 本地 rename 原子替换。Rejected（目标被占用等）→ 确未提交，
                    // 走下方 Rejected 臂重裁决
                    Ok(session_api::local_publish_replace(&plan.temp, &final_path))
                } else {
                    SessionManager::ns_publish(&h2, is_upload, &plan.temp, &final_path).await
                };
                match publish_res {
                    Ok(PublishOutcome::Committed) => {
                        // 证据先行（DF5.2/C13）：verified 落 journal——此点之后崩溃
                        // 重启可判「已确认提交归成功」
                        mgr.transfer_mark_verified(&tid2);
                        if fault::active("post_verified") {}
                        fault::pause("post_verified").await;
                        // temp 已提交为冗余：清理（失败非致命；远端清理失败登记到补偿队列，
                        // 注意须在 keep-both 回写 t.dest 之前快照原 dest 以推导原 temp 名）
                        if let Err(_e) = SessionManager::ns_remove(&h2, is_upload, &plan.temp).await
                        {
                            if is_upload {
                                mgr.enqueue_pending_remote_temp(&h2, &tid2);
                            }
                        }
                        // 覆盖发布留痕（破坏性动作可追责）：记录批准所见 stat——
                        // 与决策卡展示的那份对账
                        if let Some(_approved) = &replace_approved {}
                        // keepboth 发布名与请求目标不同：任务 dest 回写实际发布路径
                        // （账实相符——卡面/对账面不显示旧目标）
                        if final_name != plan.name {
                            let fp = final_path.clone();
                            mgr.transfer_apply(&tid2, |t| {
                                if !t.status.is_terminal() {
                                    t.dest = fp;
                                }
                            });
                        }
                        mgr.transfer_finish(&tid2, TransferStatus::Succeeded, staged_bytes, None);
                        g.done();
                        return;
                    }
                    Ok(PublishOutcome::Unsupported) => {
                        // DF6.1：无经验证 no-clobber 能力 → 阻止发布（确未提交）
                        SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                        let msg = Error::ReplaceUnsupported {
                            capability: "hardlink".into(),
                        }
                        .to_string();
                        mgr.transfer_finish(
                            &tid2,
                            TransferStatus::Failed,
                            staged_bytes,
                            Some(msg.clone()),
                        );
                        g.done();
                        return;
                    }
                    Ok(PublishOutcome::Rejected(reason)) => {
                        // 链接失败绝不改动目标（原子 create-or-fail）→ 确定未提交；
                        // 目标此刻存在=竞态抢建 → 按冲突重裁决，否则真实错误
                        match SessionManager::ns_stat(&h2, is_upload, &final_path).await {
                            Ok(st) => {
                                let tstat = Some(TargetStat {
                                    size: st.size,
                                    mtime: st.mtime,
                                });
                                match SessionManager::conflict_resolve(
                                    &mgr,
                                    &h2,
                                    &tid2,
                                    &cancel2,
                                    human_path,
                                    collision,
                                    is_upload,
                                    &final_path,
                                    tstat,
                                    "stat_changed_since_preflight",
                                    &plan.dir,
                                    &plan.name,
                                    &plan.temp,
                                    "publish_raced",
                                )
                                .await
                                {
                                    ResolveOutcome::RenameTo(cand) => {
                                        // 同 recheck 臂：keep-both 清覆盖授权
                                        replace_approved = None;
                                        intent = Some(cand);
                                        continue;
                                    }
                                    ResolveOutcome::Replace(st) => {
                                        replace_approved = Some(st);
                                        continue;
                                    }
                                    ResolveOutcome::Terminal => {
                                        g.done();
                                        return;
                                    }
                                }
                            }
                            Err(_) => {
                                SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                                mgr.transfer_finish(
                                    &tid2,
                                    TransferStatus::Failed,
                                    staged_bytes,
                                    Some(format!("发布被拒（未提交）：{reason}")),
                                );
                                g.done();
                                return;
                            }
                        }
                    }
                    Ok(PublishOutcome::Ambiguous) => {
                        // C13：请求已发出、应答丢失——提交与否不可知。OutcomeUnknown
                        // 终态；temp 保留（唯一恢复资料）；journal 行保持 Committing
                        // 编码（重启恢复分类继续可见）；不自动重发/覆盖/清理。
                        mgr.transfer_apply(&tid2, |t| {
                            if !t.status.is_terminal() {
                                t.status = TransferStatus::OutcomeUnknown;
                                t.error = Some(
                                    "发布应答丢失，提交结果未知（temp 保留；可在卡片「重新核实」）"
                                        .into(),
                                );
                                if t.finished_at.is_none() {
                                    t.finished_at = Some(now_unix());
                                }
                            }
                        });
                        g.done();
                        return;
                    }
                    Err(e) => {
                        // 发布调用未发出（通路失败）→ 确定未提交
                        SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                        mgr.transfer_finish(
                            &tid2,
                            TransferStatus::Failed,
                            staged_bytes,
                            Some(e.to_string()),
                        );
                        g.done();
                        return;
                    }
                }
            }
        });
        Ok(handle)
    }

    /// C5/R35 失败重试（§364）：以原参数创建**新任务**（retry_of=旧任务），
    /// 重新走完整 transfer 编排——连接、源文件与冲突全部重校验；不承诺断点
    /// 续传；重试不带 collision（不自动重试已授权覆盖，冲突重新裁决）。
    /// 仅终态 Failed/Cancelled/Skipped/Interrupted 可重试：OutcomeUnknown
    /// 只能「重新核实」（§374 通用重试绝不作为默认动作）；Succeeded 无重试
    /// 语义；Queued/Running/Cancelling/Committing/AwaitingDecision 未终态。
    /// keepboth 已发布成功会改写 dest——但 Succeeded 不可重试，可重试状态的
    /// dest 均为原始请求目标（skip/failed/cancelled 不改写），无需额外记录。
    pub(crate) async fn retry_transfer(
        &self,
        ctx: &Actor,
        task_id: &TransferId,
    ) -> Result<TransferHandle> {
        let old = {
            let reg = self.transfers.lock().unwrap();
            let e = reg
                .get(task_id)
                .ok_or_else(|| Error::InvalidInput(format!("transfer not found: {task_id}")))?;
            e.task.clone()
        };
        match old.status {
            TransferStatus::Failed
            | TransferStatus::Cancelled
            | TransferStatus::Skipped
            | TransferStatus::Interrupted => {}
            TransferStatus::OutcomeUnknown => {
                // §374：通用重试绝不作为 unknown 的默认动作——只能「重新核实」
                return Err(Error::InvalidTransferState {
                    task_id: task_id.clone(),
                    state: old.status,
                });
            }
            other => {
                return Err(Error::InvalidTransferState {
                    task_id: task_id.clone(),
                    state: other,
                });
            }
        }
        let sid = old.session_id.clone();
        let (local, remote, is_upload) = if old.kind == TransferKind::Upload {
            (
                std::path::PathBuf::from(&old.source),
                old.dest.clone(),
                true,
            )
        } else {
            (
                std::path::PathBuf::from(&old.dest),
                old.source.clone(),
                false,
            )
        };
        let _h = self.get(&sid)?;
        let handle = self
            .transfer(
                ctx,
                sid,
                local,
                remote,
                is_upload,
                None,
                Some(task_id.clone()),
            )
            .await?;
        Ok(handle)
    }

    /// C6/R34：staging 规划——canonical 目标、temp（同目录 .tinyssh-part-<tid>-<name>）、
    /// 同目标锁键。上传=远端父目录 realpath+基名（基名不解析，服务端语义归一归父目录
    /// 层）；下载=本地父目录 canonicalize+基名。
    // ---- rev-r34 高-1：提交窗口文件系统操作的命名空间分流 ----
    // 下载任务的预检/temp 核对/复检/发布/清理全落在**本地**路径上（stage_plan
    // 下载分支产本地 canonical），绝不经 ChannelHandle 路由——SSH 通路的这些
    // 方法是远端 SFTP 语义，本地路径会恒 NotFound（temp 核对必失败、下载冲突
    // 面失效）。本地语义唯一源=session_api::local_*（transport-pty 同源委托）。
    pub(crate) async fn ns_stat(
        h: &Arc<SessionHandle>,
        is_upload: bool,
        path: &str,
    ) -> Result<EntryStat> {
        if is_upload {
            h.channel.stat_entry(path).await
        } else {
            session_api::local_stat_entry(path)
        }
    }

    pub(crate) async fn ns_publish(
        h: &Arc<SessionHandle>,
        is_upload: bool,
        temp: &str,
        target: &str,
    ) -> Result<PublishOutcome> {
        if is_upload {
            h.channel.publish_hardlink(temp, target).await
        } else {
            Ok(session_api::local_publish_hardlink(temp, target))
        }
    }

    pub(crate) async fn ns_remove(
        h: &Arc<SessionHandle>,
        is_upload: bool,
        path: &str,
    ) -> Result<()> {
        if is_upload {
            h.channel.remove_file(path).await
        } else {
            session_api::local_remove_file(path)
        }
    }

    pub(crate) async fn stage_plan(
        h: &Arc<SessionHandle>,
        is_upload: bool,
        local: &Path,
        remote: &str,
        tid: &str,
    ) -> Result<StagePlan> {
        if is_upload {
            let sep = h.channel.path_separator();
            let trimmed = trim_path_end(remote, sep);
            if trimmed.is_empty() {
                return Err(Error::InvalidInput(format!("上传目标无效：{remote}")));
            }
            if remote.ends_with('/') || remote.ends_with(sep) {
                return Err(Error::InvalidInput(format!(
                    "上传目标以分隔符结尾：{remote}"
                )));
            }
            let (dir, name) = match split_path_child(trimmed, sep) {
                Some((d, n)) => (d.to_string(), n.to_string()),
                None => (".".to_string(), trimmed.to_string()),
            };
            let canon = h.channel.resolve_path(Some(&dir)).await?.canonical;
            let dir_c = trim_path_end(&canon, sep).to_string();
            let target = join_path_segment(&dir_c, sep, &name);
            let temp_name = Self::part_temp_name(tid, &name);
            Ok(StagePlan {
                dir: dir_c.clone(),
                name: name.clone(),
                target: target.clone(),
                temp: join_path_segment(&dir_c, sep, &temp_name),
                lock_key: if h.kind == "ssh" {
                    format!("r:{}:{target}", h.host.id)
                } else {
                    format!("l:{target}")
                },
            })
        } else {
            let path = std::path::Path::new(local);
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| Error::InvalidInput(format!("下载目标缺文件名：{remote}")))?
                .to_string();
            let dir = path
                .parent()
                .ok_or_else(|| Error::InvalidInput(format!("下载目标缺目录：{remote}")))?;
            tokio::fs::create_dir_all(dir)
                .await
                .map_err(|e| Error::Io(format!("mkdir {}: {e}", dir.display())))?;
            let canon = tokio::fs::canonicalize(dir)
                .await
                .map_err(|e| Error::Io(format!("canonicalize {}: {e}", dir.display())))?;
            // 本地分支以平台分隔符拼（Windows canonicalize 产 \\?\ 前缀，其下 '/'
            // 不再归一化，字符串拼 '/' 恒 ERROR_INVALID_NAME）；dir/target/temp 全走
            // PathBuf::join。远端分支（上方）保持 POSIX '/'。
            let dir_c = canon.to_string_lossy().into_owned();
            let target = canon.join(&name).to_string_lossy().into_owned();
            let temp_name = Self::part_temp_name(tid, &name);
            let temp = canon.join(&temp_name).to_string_lossy().into_owned();
            Ok(StagePlan {
                dir: dir_c.clone(),
                name: name.clone(),
                target: target.clone(),
                temp,
                lock_key: format!("l:{target}"),
            })
        }
    }

    /// 分片临时文件名：默认 `.tinyssh-part-{tid}-{name}` 保持可读与兼容；
    /// 超过 POSIX `NAME_MAX`（255 字节，例如长 UTF-8 中文名）时退化为定长 `.tinyssh-part-{tid}`，
    /// 避免触发 `ENAMETOOLONG`。
    pub(crate) fn part_temp_name(tid: &str, name: &str) -> String {
        let full = format!(".tinyssh-part-{tid}-{name}");
        if full.len() <= 255 {
            full
        } else {
            format!(".tinyssh-part-{tid}")
        }
    }

    /// C6/R34：temp 清理（确未提交路径专用；尽力而为，返回是否已确认清理）。
    pub(crate) async fn cleanup_temp(h: &Arc<SessionHandle>, is_upload: bool, temp: &str) -> bool {
        if !is_upload {
            // 本地 temp 直接删（不占通路；不存在=幂等）
            return match tokio::fs::remove_file(temp).await {
                Ok(()) => true,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
                Err(_) => false,
            };
        }
        h.channel.remove_file(temp).await.is_ok()
    }

    /// 将当前未清理成功的远端上传任务登记至补偿清理队列，待下次传输前重试删除。
    pub(crate) fn enqueue_pending_remote_temp(&self, h: &Arc<SessionHandle>, tid: &TransferId) {
        let snap = self
            .transfers
            .lock()
            .unwrap()
            .get(tid)
            .map(|e| e.task.clone());
        if let Some(task) = snap {
            if task.kind == TransferKind::Upload {
                self.pending_remote_temps
                    .lock()
                    .unwrap()
                    .entry(h.id.clone())
                    .or_default()
                    .push((task, 0));
            }
        }
    }

    /// C6/R34：重启恢复的本地 temp 清理（下载任务确未提交/已确认提交）。temp 名
    /// 与提交路径同源，不存在=幂等。上传侧远端 temp 走 [`Self::drain_pending_remote_temps`]。
    pub(crate) fn cleanup_local_temp(t: &TransferTask) {
        if t.kind != TransferKind::Download {
            return;
        }
        let dest = std::path::Path::new(&t.dest);
        let Some(dir) = dest.parent() else { return };
        let Some(name) = dest.file_name().and_then(|n| n.to_str()) else {
            return;
        };
        let tmp = dir.join(Self::part_temp_name(&t.id, name));
        if tmp.exists() {
            let _ = std::fs::remove_file(&tmp);
        }
    }

    /// 由持久化任务记录推导远端 temp（十轮补偿清理）：与 `stage_plan` 上传分支
    /// 同构——dest → (dir, name) → canonical dir。目标目录已不存在等推导失败 →
    /// None（temp 也必然不存在，条目作废即可）。
    pub(crate) async fn remote_temp_of(h: &Arc<SessionHandle>, t: &TransferTask) -> Option<String> {
        if t.kind != TransferKind::Upload {
            return None;
        }
        let sep = h.channel.path_separator();
        let trimmed = trim_path_end(&t.dest, sep);
        if trimmed.is_empty() {
            return None;
        }
        let (dir, name) = match split_path_child(trimmed, sep) {
            Some((d, n)) => (d.to_string(), n.to_string()),
            None => (".".to_string(), trimmed.to_string()),
        };
        let canon = h.channel.resolve_path(Some(&dir)).await.ok()?.canonical;
        Some(join_path_segment(
            trim_path_end(&canon, sep),
            sep,
            &Self::part_temp_name(&t.id, &name),
        ))
    }

    /// 补偿清理（十轮）：清理重启恢复登记的远端 temp。仅在通道可用时调用（新
    /// 传输启动前 / OutcomeUnknown 核实成功后）；remove 失败保留登记下次再试，
    /// 连续 3 次失败作废并审计留痕（防「远端已无此文件」类死循环重登）。
    pub(crate) async fn drain_pending_remote_temps(&self, h: &Arc<SessionHandle>) {
        let mut tasks: Vec<(TransferTask, u8)> = {
            let mut map = self.pending_remote_temps.lock().unwrap();
            map.remove(&h.id).unwrap_or_default()
        };
        for (t, mut fails) in tasks.drain(..) {
            let Some(temp) = Self::remote_temp_of(h, &t).await else {
                continue;
            };
            match h.channel.remove_file(&temp).await {
                Ok(_) => {}
                Err(_e) => {
                    fails += 1;
                    if fails < 3 {
                        self.pending_remote_temps
                            .lock()
                            .unwrap()
                            .entry(h.id.clone())
                            .or_default()
                            .push((t, fails));
                    } else {
                    }
                }
            }
        }
    }

    /// C6/R34：keep-both 候选名探位——name.tinyssh-N.ext（无扩展名则 name.tinyssh-N），
    /// N 递增至首个不存在位（上限 9999）；候选位竞态由发布原语 no-clobber 兜底
    ///（链接失败 → 冲突重裁决自然进位）。
    pub(crate) async fn keep_both_candidate(
        h: &Arc<SessionHandle>,
        is_upload: bool,
        dir: &str,
        name: &str,
    ) -> Result<String> {
        let (stem, ext) = match name.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, Some(e)),
            _ => (name, None),
        };
        for n in 1..=9999u32 {
            let cand = match ext {
                Some(e) => format!("{stem}.tinyssh-{n}.{e}"),
                None => format!("{name}.tinyssh-{n}"),
            };
            // 上传也向会话通路取分隔符；下载走本地 PathBuf（同 stage_plan）。
            let p = if is_upload {
                join_path_segment(dir, h.channel.path_separator(), &cand)
            } else {
                std::path::Path::new(dir)
                    .join(&cand)
                    .to_string_lossy()
                    .into_owned()
            };
            match SessionManager::ns_stat(h, is_upload, &p).await {
                Err(Error::SftpPathNotFound { .. }) => return Ok(cand),
                Ok(_) => continue, // 已占用 → 下一位
                Err(e) => return Err(e),
            }
        }
        Err(Error::InvalidInput(format!(
            "keep-both 候选名耗尽（{name}）"
        )))
    }

    /// C6/R34：冲突共径（预检/复检/发布竞态三入口）。人类 → AwaitingDecision
    /// 决策卡；Agent → collision 处置（skip=Skipped / overwrite=ReplaceUnsupported
    /// 阻止 / fail（None）=ConflictDetected 结构化失败——永不进入待决态）。
    /// 返回 RenameTo(候选名)=KeepBoth 探位成功继续发布；Replace(stat)=人类下载覆盖
    /// 获批（stat=批准所见那份，提交窗复检 CAS 比对一致才替换发布）；Terminal=已
    /// 终态收尾。
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn conflict_resolve(
        mgr: &Arc<SessionManager>,
        h: &Arc<SessionHandle>,
        tid: &TransferId,
        cancel: &CancellationToken,
        human: bool,
        agent_collision: Option<CollisionDecision>,
        is_upload: bool,
        target_path: &str,
        target_stat: Option<TargetStat>,
        reason: &str,
        dir: &str,
        orig_name: &str,
        temp: &str,
        _phase: &str,
    ) -> ResolveOutcome {
        if human {
            match mgr
                .transfer_await_decision(tid, target_path, target_stat.clone(), reason, cancel)
                .await
            {
                None => ResolveOutcome::Terminal, // 取消/作废：终态已落
                Some(CollisionDecision::Skip) => {
                    SessionManager::cleanup_temp(h, is_upload, temp).await;
                    mgr.transfer_finish(tid, TransferStatus::Skipped, 0, None);
                    ResolveOutcome::Terminal
                }
                Some(CollisionDecision::Overwrite) => {
                    if is_upload {
                        // DF6.1（上传面维持冻结）：远端无原子替换原语（SFTP v3 rename
                        // 目标存在即败、posix-rename 扩展不在 russh-sftp 面）——覆盖
                        // 发布阻止，原目标零改动；确未提交 → temp 清理
                        SessionManager::cleanup_temp(h, is_upload, temp).await;
                        let msg = Error::ReplaceUnsupported {
                            capability: "target_version_constraint".into(),
                        }
                        .to_string();
                        mgr.transfer_finish(tid, TransferStatus::Failed, 0, Some(msg));
                        ResolveOutcome::Terminal
                    } else {
                        // 下载覆盖解冻（2026-10-30 用户拍板）：本地 rename 原子替换。
                        // 信任模型不降级——覆盖只针对批准所见那份（stat 随决策卡展示），
                        // 提交窗复检 CAS 比对一致才发、变化则重新裁决（调用方编排）。
                        match target_stat {
                            Some(st) => ResolveOutcome::Replace(st),
                            None => {
                                // 防御：决策卡只在目标存在时出现，stat 缺失按阻止收尾
                                SessionManager::cleanup_temp(h, is_upload, temp).await;
                                let msg = Error::ReplaceUnsupported {
                                    capability: "target_version_constraint".into(),
                                }
                                .to_string();
                                mgr.transfer_finish(tid, TransferStatus::Failed, 0, Some(msg));
                                ResolveOutcome::Terminal
                            }
                        }
                    }
                }
                Some(CollisionDecision::KeepBoth) => {
                    match SessionManager::keep_both_candidate(h, is_upload, dir, orig_name).await {
                        Ok(c) => ResolveOutcome::RenameTo(c),
                        Err(e) => {
                            SessionManager::cleanup_temp(h, is_upload, temp).await;
                            mgr.transfer_finish(
                                tid,
                                TransferStatus::Failed,
                                0,
                                Some(e.to_string()),
                            );
                            ResolveOutcome::Terminal
                        }
                    }
                }
            }
        } else {
            match agent_collision {
                Some(CollisionDecision::Skip) => {
                    SessionManager::cleanup_temp(h, is_upload, temp).await;
                    mgr.transfer_finish(tid, TransferStatus::Skipped, 0, None);
                    ResolveOutcome::Terminal
                }
                Some(CollisionDecision::Overwrite) => {
                    SessionManager::cleanup_temp(h, is_upload, temp).await;
                    let msg = Error::ReplaceUnsupported {
                        capability: "target_version_constraint".into(),
                    }
                    .to_string();
                    mgr.transfer_finish(tid, TransferStatus::Failed, 0, Some(msg));
                    ResolveOutcome::Terminal
                }
                _ => {
                    // fail（MCP 缺省）：结构化冲突——预检所见那份的 stat 随错误返回
                    SessionManager::cleanup_temp(h, is_upload, temp).await;
                    let msg = Error::ConflictDetected {
                        target_path: target_path.to_string(),
                        target_stat: target_stat.clone(),
                    }
                    .to_string();
                    mgr.transfer_finish(tid, TransferStatus::Failed, 0, Some(msg));
                    ResolveOutcome::Terminal
                }
            }
        }
    }
}
