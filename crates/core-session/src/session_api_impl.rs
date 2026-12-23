//! `SessionApi` trait 的 `SessionManager` 实现（主机/凭据/会话/I-O/SFTP/转发/触发器）。

use super::*;

#[async_trait::async_trait]
impl SessionApi for SessionManager {
    // ---- 主机与凭据 ----
    async fn list_hosts(&self, _ctx: &Actor) -> Result<Vec<Host>> {
        // 移动端无本地终端：不生成「本机」条目（UI 能力表据此隐藏入口）
        if self.platform.local_terminal.supported() {
            self.ensure_local_host()?;
        }
        self.center.vault.list_hosts()
    }

    async fn upsert_host(&self, _ctx: &Actor, host: HostDraft) -> Result<HostId> {
        // 本地终端一等公民轮：「本机」是内置条目，不可编辑。ensure_local_host 直调
        // vault.upsert_host 不走此门，复活机制不受影响；Agent/MCP 通路同被拦。
        if host.id.as_deref() == Some("local") {
            return Err(Error::LocalHostImmutable);
        }
        // ProxyJump：跳板引用守卫（存在/非自引用/非本机/不成环/不超深）
        if let Some(jid) = &host.jump_host_id {
            self.validate_jump_ref(&host, jid)?;
        }
        let mut versions = self.host_revisions.lock().unwrap();
        let retire = if let Some(id) = &host.id {
            !matches!(host.auth, AuthDraft::None)
                || self
                    .center
                    .vault
                    .list_hosts()?
                    .iter()
                    .find(|saved| &saved.id == id)
                    .is_none_or(|saved| {
                        saved.address != host.address
                            || saved.port != host.port.unwrap_or(22)
                            || saved.username != host.username
                            || saved.jump_host_id != host.jump_host_id
                    })
        } else {
            false
        };
        let id = self.center.vault.upsert_host(&host)?;
        if retire {
            self.retire_host(&id, &mut versions);
        }
        Ok(id)
    }

    async fn delete_host(&self, _ctx: &Actor, id: HostId) -> Result<()> {
        if id == "local" {
            return Err(Error::LocalHostImmutable);
        }
        // ProxyJump：仍被其他主机的跳板设置引用时不可删（仿 DF8.4，附引用主机名）
        let jump_refs = self.center.vault.jump_host_refs(&id)?;
        if !jump_refs.is_empty() {
            return Err(Error::JumpHostInUse {
                host_names: jump_refs,
            });
        }
        let mut versions = self.host_revisions.lock().unwrap();
        self.center.vault.delete_host(&id)?;
        self.retire_host(&id, &mut versions);
        Ok(())
    }

    async fn list_identities(&self, _ctx: &Actor) -> Result<Vec<IdentityMeta>> {
        self.center.vault.list_identities()
    }

    async fn create_identity(&self, _ctx: &Actor, req: IdentityReq) -> Result<IdentityMeta> {
        let meta = self.center.vault.create_identity(&req)?;
        Ok(meta)
    }

    async fn delete_identity(&self, _ctx: &Actor, id: IdentityId) -> Result<()> {
        // DF8.4：凭据被存活主机引用时拒绝（附主机名），不落删除
        let refs = self.center.vault.identity_host_refs(&id)?;
        if !refs.is_empty() {
            return Err(Error::IdentityInUse { host_names: refs });
        }
        self.center.vault.delete_identity(&id)?;
        Ok(())
    }

    // ---- 偏好与主机元数据（C8/R15）----
    async fn get_workspace(&self, _ctx: &Actor) -> Result<Workspace> {
        self.center.vault.workspace()
    }

    async fn set_workspace(&self, _ctx: &Actor, ws: Workspace) -> Result<()> {
        self.center.vault.set_workspace(&ws)?;
        Ok(())
    }

    async fn set_host_favorite(&self, _ctx: &Actor, host_id: HostId, favorite: bool) -> Result<()> {
        self.center.vault.set_host_favorite(&host_id, favorite)?;
        Ok(())
    }

    async fn list_host_metadata(&self, _ctx: &Actor) -> Result<Vec<HostMeta>> {
        self.center.vault.list_host_metadata()
    }

    async fn list_recent_hosts(&self, _ctx: &Actor) -> Result<Vec<RecentHost>> {
        // 上限 5（DF8.5）
        self.center.vault.list_recent_hosts(5)
    }

    // ---- 会话 ----
    async fn list_sessions(&self, _ctx: &Actor) -> Result<Vec<SessionInfo>> {
        let handles: Vec<Arc<SessionHandle>> = {
            let sessions = self.sessions.lock().unwrap();
            sessions.values().cloned().collect()
        };
        let mut out = Vec::new();
        for h in handles {
            let (tmux_attached, tmux_bound) = if h.kind == "ssh" {
                let v = h.tmux_view.lock().unwrap();
                (v.session.clone(), v.bound.as_ref().map(|b| b.name.clone()))
            } else {
                (None, None)
            };
            out.push(SessionInfo {
                end_on_close: h.end_on_close.load(std::sync::atomic::Ordering::Acquire),
                persistent_read_only: h.channel.persistent_read_only(),
                persistent: h
                    .channel
                    .persistent_resume_report()
                    .map(|r| [r.session_id, r.session_epoch]),
                id: h.id.clone(),
                host_id: h.host.id.clone(),
                host_name: h.host.name.clone(),
                kind: h.kind.clone(),
                state: *h.state.lock().await,
                created_at: h.created_at,
                integration: *h.integration.lock().unwrap(),
                logging: h.log_path.lock().unwrap().is_some(),
                tmux: if h.kind == "ssh" {
                    Some(h.tmux.lock().unwrap().clone())
                } else {
                    None
                },
                // tmux_attached=此刻接着的会话（事实记录）；tmux_bound=本视图上一次接着的
                // 会话（断线重连后恢复现场的依据，见 tmux_view.rs）。一次加锁取齐。
                tmux_attached,
                tmux_bound,
                // tmux 面板：按愿望清单顺序产出（与重建顺序一致=前端堆叠序）。
                // 清单里无条目（重建在途/已死）不产出格子；掉线死亡条目保留
                // 但 alive=false（前端蒙灰，重建换装以新 pane_id 呈现）。
                panes: if h.kind == "ssh" {
                    let panes = h.panes.lock().unwrap();
                    h.pane_wishlist
                        .lock()
                        .unwrap()
                        .iter()
                        .filter_map(|n| {
                            panes
                                .values()
                                .find(|p| p.is_named(n))
                                .map(|p| session_api::PaneInfo {
                                    pane_id: p.id,
                                    tmux_session: p.name(),
                                    alive: !p.dead.load(std::sync::atomic::Ordering::SeqCst),
                                })
                        })
                        .collect()
                } else {
                    Vec::new()
                },
                // 本机标签用的 shell（仅 local 且有显式选择）；前端存档按标签记
                local_shell: if h.kind == "local" {
                    h.local_shell.lock().unwrap().clone()
                } else {
                    None
                },
                // 标签自定名与主视图身份：WebView 重载后前端内存态全丢，靠这两项
                // 把名字与存档认回活会话（KI-103 / view_id 全链路）
                tab_name: h.tab_name.lock().unwrap().clone(),
                view_id: h.view_id.lock().unwrap().clone(),
            });
        }
        // #51/#43：基础标签序=真实创建序。恢复建连会生成随机 UUID；若这里按 id
        // 排序，快照采集即使已按 created_at 排好，刷新列表后仍会再次随机重排。
        // 同刻用 id 只求确定；前端手拖后的 tabOrderRef 仍覆盖这份基础序。
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
        Ok(out)
    }

    /// R41（§6.6/S09）连接详情：连接时 Host 快照（handle 持有构造期副本，主机配置此后
    /// 被编辑/删除都不影响）+ 真实创建时刻 + 运行时态。
    async fn session_detail(
        &self,
        _ctx: &Actor,
        sid: SessionId,
    ) -> Result<session_api::SessionDetail> {
        let h = {
            let sessions = self.sessions.lock().unwrap();
            sessions.get(&sid).cloned()
        }
        .ok_or(Error::SessionNotFound)?;
        // 先取运行时态再组装：async 锁守卫不能跨到返回表达式末尾
        let state = *h.state.lock().await;
        let integration = *h.integration.lock().unwrap();
        Ok(session_api::SessionDetail {
            id: h.id.clone(),
            host_id: h.host.id.clone(),
            host_name: h.host.name.clone(),
            kind: h.kind.clone(),
            state,
            created_at: h.created_at,
            integration,
            address: h.host.address.clone(),
            port: h.host.port,
            username: h.host.username.clone(),
            auth_type: h.host.auth_type,
            identity_id: h.host.identity_id.clone(),
            jump_host_id: h.host.jump_host_id.clone(),
            jump_chain: h.jump_chain.clone(),
            fingerprint: h.host.fingerprint.clone(),
            charset: h.host.charset,
        })
    }

    async fn create_session(&self, ctx: &Actor, req: CreateSessionReq) -> Result<SessionId> {
        // v1 兼容路径（C1）：同步语义不变，不经 attempt 注册表。
        self.create_session_inner(ctx, req, None).await
    }

    async fn begin_connection(
        &self,
        ctx: &Actor,
        host_id: HostId,
        opts: BeginConnectionOpts,
    ) -> Result<AttemptInfo> {
        self.begin_connection_on(ctx, host_id, opts).await
    }

    async fn begin_connection_draft(
        &self,
        ctx: &Actor,
        draft: HostDraft,
        opts: BeginConnectionOpts,
    ) -> Result<AttemptInfo> {
        // 快速连接是人类 UI 特性：Agent 一律走已存主机路径（凭据引用可审计、
        // 目标可追责——一次性目标不该成为 Agent 的隐蔽入口）
        if !ctx.is_human() {
            return Err(Error::InvalidInput("快速连接仅供人类入口使用".into()));
        }
        let host = self.register_quick_host(draft)?;
        let result = self.begin_connection_on(ctx, host.id.clone(), opts).await;
        if result.is_err() {
            self.center.quick_hosts.lock().unwrap().remove(&host.id);
        }
        result
    }

    async fn connection_status(&self, ctx: &Actor, attempt_id: AttemptId) -> Result<AttemptInfo> {
        let entry = self
            .attempts
            .lock()
            .unwrap()
            .get(&attempt_id)
            .cloned()
            .ok_or(Error::SessionNotFound)?;
        // 跨 Actor 域不可见（DC1.5 互不可见；与 cancel 同口径 NotFound 不泄露存在性）
        if entry.info.actor != actor_domain(ctx) {
            return Err(Error::SessionNotFound);
        }
        let st = entry.st.lock().await;
        Ok(entry.snapshot(&st))
    }

    async fn set_session_logging(
        &self,
        _ctx: &Actor,
        sid: SessionId,
        enabled: bool,
    ) -> Result<Option<String>> {
        let h = {
            let sessions = self.sessions.lock().unwrap();
            sessions.get(&sid).cloned()
        }
        .ok_or(Error::SessionNotFound)?;
        if enabled {
            let existing = h.log_path.lock().unwrap().clone();
            if let Some(p) = existing {
                return Ok(Some(p.to_string_lossy().into_owned()));
            }
            // 文件名：主机名清 Windows 非法字符 + 开启时刻（本地时区）；追加式
            let safe: String = h
                .host
                .name
                .chars()
                .map(|c| {
                    if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                        '_'
                    } else {
                        c
                    }
                })
                .collect();
            let dir = self.data_dir.join("logs");
            std::fs::create_dir_all(&dir).map_err(|e| Error::Io(e.to_string()))?;
            let path = dir.join(format!(
                "{}_{}.log",
                safe,
                chrono::Local::now().format("%Y%m%d-%H%M%S")
            ));
            let file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .map_err(|e| Error::Io(e.to_string()))?;
            *h.log_path.lock().unwrap() = Some(path.clone());
            *h.log_file.lock().unwrap() = Some(handle::SessionLogFile::new(file, path.clone()));
            Ok(Some(path.to_string_lossy().into_owned()))
        } else {
            // 收口：先冲净 BufWriter 再关；路径一并清（SessionInfo.logging 归假）
            let closed = {
                let mut g = h.log_file.lock().unwrap();
                if let Some(l) = g.as_mut() {
                    let _ = std::io::Write::flush(&mut l.writer);
                }
                g.take()
            };
            let path = h.log_path.lock().unwrap().take();
            if let (Some(_), Some(_p)) = (closed, path) {
                return Ok(None);
            }
            Ok(None)
        }
    }

    async fn session_log_path(&self, _ctx: &Actor, sid: SessionId) -> Result<Option<String>> {
        let h = {
            let sessions = self.sessions.lock().unwrap();
            sessions.get(&sid).cloned()
        }
        .ok_or(Error::SessionNotFound)?;
        let p = h.log_path.lock().unwrap().clone();
        Ok(p.map(|q| q.to_string_lossy().into_owned()))
    }

    async fn cancel_connection(&self, ctx: &Actor, attempt_id: AttemptId) -> Result<CancelOutcome> {
        let weak = self.self_weak.lock().unwrap().clone();
        let this = weak
            .and_then(|w| w.upgrade())
            .ok_or_else(|| Error::Storage("SessionManager 未装配 Arc".into()))?;
        this.cancel_connection_on(ctx, attempt_id).await
    }

    fn subscribe_connections(&self) -> broadcast::Receiver<ConnectionEvent> {
        self.center.conn_tx.subscribe()
    }

    fn subscribe_shell_integration(&self) -> broadcast::Receiver<ShellIntegrationEvent> {
        self.center.shell_tx.subscribe()
    }

    async fn close_session(&self, _ctx: &Actor, sid: SessionId) -> Result<()> {
        let h = self
            .sessions
            .lock()
            .unwrap()
            .get(&sid)
            .cloned()
            .ok_or(Error::SessionNotFound)?;
        *h.state.lock().await = SessionState::Closed;
        h.invalidate_transfer_epoch();
        // 泵代际+1：正在 on_transport_reconnect 重试环里的旧泵醒后即退，
        // 不再对已关闭会话续跑 3 轮重试（只置 Closed 时它要到重试结束才自检）。
        h.pump_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        // tmux 面板收口：先清注册表/愿望清单再关主通道——面板泵死亡路径的
        // 自愈重建会被「状态门 Closed + 空清单」双重拦下，不会复活。
        {
            let panes: Vec<Arc<crate::handle::TmuxPane>> =
                h.panes.lock().unwrap().drain().map(|(_, v)| v).collect();
            h.pane_wishlist.lock().unwrap().clear();
            // 并发收格 + 每格预算（找茬四轮 A4）：串行 close 在写停滞时逐格吃
            // PANE_WRITE_STALL（20s/格），5 格全卡 = 关会话 ~100s（Tauri 命令直
            // await 无超时）。并发后最坏 = 单格预算。
            let joins: Vec<_> = panes
                .into_iter()
                .map(|p| {
                    tokio::spawn(async move {
                        let _ = tokio::time::timeout(PANE_CLOSE_BUDGET, p.ch.close()).await;
                    })
                })
                .collect();
            for j in joins {
                let _ = j.await;
            }
        }
        // F2：探针任务持有会话 Arc，close 后仍可空转到判型窗口结束——收掉。
        h.abort_probe_task();
        // Closed 已不可逆，传输关闭失败也要完成本地回收并通知所有视图。
        let closed = h.channel.close().await;
        h.emit_state(SessionState::Closed, None, None, None).await;
        self.sessions.lock().unwrap().remove(&sid);
        self.release_unused_quick_host(&h.host.id);
        // P2-b：触发器引擎清该会话的滚动行缓冲与冷却记录（防缓慢泄漏）
        self.center.triggers.lock().unwrap().drop_session(&sid);
        self.center.vault.close_session_row(&sid)?;
        closed
    }

    async fn resize(&self, _ctx: &Actor, sid: SessionId, cols: u16, rows: u16) -> Result<()> {
        let h = self.get(&sid)?;
        {
            let mut s = h.screen.lock().await;
            s.resize(cols, rows);
        }
        h.channel.resize(cols, rows).await
    }

    // ---- exec ----
    async fn exec(
        &self,
        ctx: &Actor,
        sid: SessionId,
        cmd: &str,
        opts: ExecOpts,
    ) -> Result<ExecResult> {
        let h = self.get(&sid)?;
        h.exec(ctx, cmd, opts).await
    }

    async fn cancel_exec(&self, _ctx: &Actor, sid: SessionId, exec_id: ExecId) -> Result<()> {
        let h = self.get(&sid)?;
        let found = h.live_execs.lock().unwrap().get(&exec_id).cloned();
        match found {
            Some(c) => {
                c.cancel();
                Ok(())
            }
            None => Err(Error::InvalidInput("exec not found or finished".into())),
        }
    }

    // ---- 交互式 ----
    async fn read_screen(&self, _ctx: &Actor, sid: SessionId) -> Result<ScreenSnapshot> {
        let h = self.get(&sid)?;
        // tmux 联动二：会话 attach 在 tmux 里时 PTY 画面是 tmux client 的全屏 UI
        //（状态栏/窗格框线），对模型是噪音——改走 capture-pane 抓「attach 会话当前
        // 窗格」的净文本（用户此刻看到的现场，去掉 tmux 铬件）。这是「不可见执行」
        // 之后读屏可靠性的质变：不依赖窗格是否被渲染进 PTY。失败（通道/超时）退回
        // PTY 画面，行为不劣于联动前。
        if h.kind == "ssh" {
            let attached = h.tmux_view.lock().unwrap().session.clone();
            if let Some(sess) = attached {
                let version = h.tmux.lock().unwrap().version.clone();
                let sel = Self::tmux_selector(version.as_deref(), &sess);
                // 目标尾冒号：capture-pane 是 **pane 类**目标，`=name` 会被当 pane
                // 名直查报 can't find pane（真机 3.4 实测坑 81）；`=name:` =
                // 精确会话 + 当前窗格。失败（含通道异常）退回 PTY 画面兜底。
                let cmd = format!(
                    "tmux capture-pane -p -t {}:",
                    crate::handle::sh_single_quote(&sel)
                );
                if let Some((text, Some(0))) = Self::tmux_exec(&h, &cmd, 64 * 1024).await {
                    let s = h.screen.lock().await;
                    return Ok(ScreenSnapshot {
                        cols: s.config().cols,
                        rows: s.config().rows,
                        text,
                        cursor_row: 0,
                        cursor_col: 0,
                        alt_screen: false,
                    });
                }
            }
        }
        let s = h.screen.lock().await;
        let (row, col) = s.cursor();
        Ok(ScreenSnapshot {
            cols: s.config().cols,
            rows: s.config().rows,
            text: s.screen_only_text(),
            cursor_row: row,
            cursor_col: col,
            alt_screen: s.alt_screen(),
        })
    }

    // 五轮架构：FE 尺寸对账专用轻探针（trait 默认实现返回不支持，这里覆盖）。
    // 只取 screen config 里的 cols/rows，不走整屏网格序列化。
    async fn pty_size(&self, _ctx: &Actor, sid: SessionId) -> Result<(u16, u16)> {
        let h = self.get(&sid)?;
        let s = h.screen.lock().await;
        Ok((s.config().cols, s.config().rows))
    }

    async fn send_keys(&self, ctx: &Actor, sid: SessionId, keys: &str) -> Result<()> {
        let h = self.get(&sid)?;
        match ctx {
            Actor::Human => {
                *h.last_human_input.lock().await = Some(std::time::Instant::now());
                // 人类键入同样要登记：否则 B→C 键入捕获缺失，命令块 command 为空（简报/交接失明）。
                // ESC 开头的 meta/导航序列（⌥← 发 \x1bb、⌥⌫ 发 \x17 等）不是命令文本——
                // 登记的话裸 ESC 后的字母会残留在简报里（"…ddd"+\x1bb+Z 显示成 "dddbZ"）。
                if !keys.contains('\x1b') {
                    let mut s = h.screen.lock().await;
                    s.register_outgoing(keys.as_bytes(), term_core::BlockSource::Human);
                }
                let r = h
                    .channel
                    .write_keys(&charset::encode(h.host.charset, keys))
                    .await;
                // 重连后人类在终端里回车提交命令：写成功即证明新连接可用，
                // 退出 Reconfirming（KI-002；此前只覆盖 exec/命令框路径）。
                if r.is_ok() && SessionHandle::is_command_submit(keys) {
                    h.complete_reconfirm().await;
                }
                // tmux：带「待恢复的现场」重连回来、用户不等恢复自己开始敲键（写成功
                // 才算——没发出去的按键不代表用户接管了视图）= 本轮连接不恢复，
                // 绑定随之作废（`TmuxView::user_takes_over`）。只认人类键入：Agent
                // 接管里敲的命令不代表用户对恢复现场表过态。
                if r.is_ok() && h.kind == "ssh" {
                    h.tmux_view.lock().unwrap().user_takes_over();
                }
                r
            }
        }
    }

    async fn wait_output(
        &self,
        _ctx: &Actor,
        sid: SessionId,
        opts: WaitOpts,
    ) -> Result<OutputChunk> {
        let h = self.get(&sid)?;
        let timeout_d = opts.timeout.unwrap_or(DEFAULT_WAIT_TIMEOUT);
        let quiet_ms = opts.quiet_ms.unwrap_or(DEFAULT_QUIET_MS);
        let re = match &opts.regex {
            Some(r) => Some(
                regex::Regex::new(r).map_err(|e| Error::InvalidInput(format!("bad regex: {e}")))?,
            ),
            None => None,
        };
        let deadline = tokio::time::Instant::now() + timeout_d;
        let (watermark, notify) = {
            let s = h.screen.lock().await;
            // 绝对水位（淘汰基数 + 存活长度）：deque 下标随环淘汰整体前滑，相对
            // 下标水位会把水位与队头之间从未消费的输出静默跳过——漏匹配 → 假
            // 超时（违背 ADR-7「有界环形缓冲杜绝丢块漏匹配」，十轮修复）。
            (s.lossless_abs(), s.lossless_notify())
        };
        loop {
            {
                let s = h.screen.lock().await;
                let text = s.text_since_abs(watermark);
                // 水位之前仍有存活前已淘汰 → 本次返回不完整（调用方可感知截断，
                // 不再恒 false 伪装无损）
                let truncated = s.lossless_evicted() > watermark;
                let matched = re.as_ref().map(|r| r.is_match(&text)).unwrap_or(false);
                if matched {
                    return Ok(OutputChunk {
                        text,
                        matched: true,
                        truncated_to_cap: truncated,
                    });
                }
                let quiet = std::time::Duration::from_millis(quiet_ms);
                let is_quiet = s
                    .tail_ts()
                    .map(|t| (chrono::Utc::now() - t).to_std().unwrap_or_default() >= quiet)
                    .unwrap_or(false);
                if is_quiet && !text.is_empty() {
                    return Ok(OutputChunk {
                        text,
                        matched: false,
                        truncated_to_cap: truncated,
                    });
                }
            }
            tokio::select! {
                _ = notify.notified() => {}
                _ = tokio::time::sleep(std::time::Duration::from_millis(50)) => {}
                _ = tokio::time::sleep_until(deadline) => return Err(Error::ExecTimeout),
            }
        }
    }

    /// C3（DC3.3）：能力只读快照。
    async fn shell_capability(&self, _ctx: &Actor, sid: SessionId) -> Result<ShellCapability> {
        let h = self.get(&sid)?;
        let s = h.screen.lock().await;
        Ok(ShellCapability {
            integration_present: s.shell_integration_present(),
            prompt_ready: s.prompt_ready(),
            host_setting: h.host.shell_integration == Some(true),
        })
    }

    // ---- 传输 ----
    async fn upload(
        &self,
        ctx: &Actor,
        sid: SessionId,
        local: &Path,
        remote: &str,
        collision: Option<CollisionDecision>,
    ) -> Result<TransferHandle> {
        self.transfer(
            ctx,
            sid,
            local.to_path_buf(),
            remote.to_string(),
            true,
            collision,
            None,
        )
        .await
    }

    async fn download(
        &self,
        ctx: &Actor,
        sid: SessionId,
        remote: &str,
        local: &Path,
        collision: Option<CollisionDecision>,
    ) -> Result<TransferHandle> {
        self.transfer(
            ctx,
            sid,
            local.to_path_buf(),
            remote.to_string(),
            false,
            collision,
            None,
        )
        .await
    }

    async fn cancel_transfer(&self, _ctx: &Actor, t: TransferId) -> Result<()> {
        // 取句柄：终态幂等返回（重复点取消/晚到取消无害）；进行中 → Cancelling 可见
        // 再置位 token（传输循环尽快返回 Cancelled，终态由任务收尾统一落账）。
        let (cancel, _sid) = {
            let reg = self.transfers.lock().unwrap();
            let e = reg
                .get(&t)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            if e.task.status.is_terminal() {
                return Ok(());
            }
            (e.cancel.clone(), e.task.session_id.clone())
        };
        self.transfer_apply(&t, |task| {
            if !task.status.is_terminal() {
                task.status = TransferStatus::Cancelling;
            }
        });
        cancel.cancel();
        Ok(())
    }

    /// C6/R34：冲突裁决提交（仅人类 UI；仅 AwaitingDecision 可调）。
    /// 乐观锁：revision 不匹配 → StaleDecision{当前 revision}（任务不因本次
    /// 提交推进）；重复提交/非待决态 → InvalidTransferState。生效 = 冲突通道
    /// 投递决定 + collision_decision 落账（revision+1 事件帧出），任务按唯一
    /// 发布决策表推进。
    async fn submit_collision_decision(
        &self,
        ctx: &Actor,
        t: TransferId,
        decision: CollisionDecision,
        expect_revision: u64,
    ) -> Result<TransferTask> {
        if !ctx.is_human() {
            // Agent 任务/调用方均不在此裁决（DF6.2：Agent 冲突走结构化错误）
            let state = self
                .transfers
                .lock()
                .unwrap()
                .get(&t)
                .map(|e| e.task.status)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            return Err(Error::InvalidTransferState { task_id: t, state });
        }
        let (snapshot, tx) = {
            let mut reg = self.transfers.lock().unwrap();
            let e = reg
                .get_mut(&t)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            if e.task.status != TransferStatus::AwaitingDecision {
                return Err(Error::InvalidTransferState {
                    task_id: t,
                    state: e.task.status,
                });
            }
            if e.task.revision != expect_revision {
                return Err(Error::StaleDecision {
                    expect_revision: e.task.revision,
                });
            }
            let Some(tx) = e.decision_tx.take() else {
                return Err(Error::InvalidTransferState {
                    task_id: t,
                    state: e.task.status,
                });
            };
            e.task.collision_decision = Some(decision);
            e.task.revision += 1;
            let _ = self.transfer_tx.send(e.task.clone());
            (e.task.clone(), tx)
        };
        // 投递失败=等待端已消失（取消竞窗）：任务终态已落，本次提交按过期处置
        if tx.send(decision).is_err() {
            return Err(Error::StaleDecision {
                expect_revision: snapshot.revision,
            });
        }
        Ok(snapshot)
    }

    /// C5/R34：人类 UI 显式作废过期决策卡。AwaitingDecision → 作废为 Cancelled
    ///（temp 确未提交即清，审计 transfer_decision_rejected）；否则幂等 no-op。
    async fn reject_expired_decision(&self, ctx: &Actor, t: TransferId) -> Result<()> {
        if !ctx.is_human() {
            let state = self
                .transfers
                .lock()
                .unwrap()
                .get(&t)
                .map(|e| e.task.status)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            return Err(Error::InvalidTransferState { task_id: t, state });
        }
        let _sid = {
            let mut reg = self.transfers.lock().unwrap();
            let e = reg
                .get_mut(&t)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            if e.task.status != TransferStatus::AwaitingDecision {
                return Ok(()); // 幂等：不在待决态即无卡可作废
            }
            e.decision_tx.take(); // 等待端收到通道关闭 → 作废收尾
            e.task.session_id.clone()
        };
        Ok(())
    }

    /// C6/R34：OutcomeUnknown 复核（仅人类 UI）。唯一绑定证据=journal verified
    /// 标记：true → Succeeded{verified}；false → 保持 OutcomeUnknown（同大小/
    /// temp 消失/摘要等单独不足以判定——契约明文；不自动重发/覆盖/清理）。
    async fn verify_transfer_outcome(&self, ctx: &Actor, t: TransferId) -> Result<TransferTask> {
        if !ctx.is_human() {
            let state = self
                .transfers
                .lock()
                .unwrap()
                .get(&t)
                .map(|e| e.task.status)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            return Err(Error::InvalidTransferState { task_id: t, state });
        }
        let (sid, now_verified) = {
            let reg = self.transfers.lock().unwrap();
            let e = reg
                .get(&t)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            if e.task.status != TransferStatus::OutcomeUnknown {
                return Err(Error::InvalidTransferState {
                    task_id: t,
                    state: e.task.status,
                });
            }
            (e.task.session_id.clone(), e.verified)
        };
        let journal = self.center.vault.transfer_journal_get(&t)?;
        let verified = now_verified || journal.map(|(_, v)| v).unwrap_or(false);
        let now = now_unix();
        if verified {
            // 「已确认提交归成功」——journal 证据绑定本次发布（发布原语成功后落账）
            {
                let mut reg = self.transfers.lock().unwrap();
                if let Some(e) = reg.get_mut(&t) {
                    e.verified = true; // 与 journal 同步（restart 场景 journal 已为 true）
                }
            }
            self.transfer_apply(&t, |task| {
                task.status = TransferStatus::Succeeded;
                task.error = None;
                if task.finished_at.is_none() {
                    task.finished_at = Some(now);
                }
            });
            // 十轮：已确认提交 → temp 冗余可清（与重启恢复 Succeeded{verified} 同
            // 口径）——上传=远端 temp（会话在场才清）；下载=本地 temp。顺带清重启
            // 登记的旧 temp。
            if let Ok(h) = self.get(&sid) {
                Self::drain_pending_remote_temps(self, &h).await;
                let task = self
                    .transfers
                    .lock()
                    .unwrap()
                    .get(&t)
                    .map(|e| e.task.clone());
                if let Some(task) = task {
                    if let Some(temp) = Self::remote_temp_of(&h, &task).await {
                        if let Err(_e) = h.channel.remove_file(&temp).await {}
                    } else if task.kind == TransferKind::Download {
                        Self::cleanup_local_temp(&task);
                    }
                }
            }
        } else {
            // 无绑定证据：保持未知（journal 行保持 Committing/verified=false 编码，
            // 重启恢复面继续可见；本次仅刷新复核说明，revision+1 事件帧出）
            {
                let mut reg = self.transfers.lock().unwrap();
                if let Some(e) = reg.get_mut(&t) {
                    e.task.error = Some(
                        "重新核实：无绑定证据（verified=false），保持结果未知——temp 与恢复资料保留"
                            .into(),
                    );
                    e.task.revision += 1;
                    let snapshot = e.task.clone();
                    let _ = self.transfer_tx.send(snapshot.clone());
                }
            }
        }
        let reg = self.transfers.lock().unwrap();
        reg.get(&t)
            .map(|e| e.task.clone())
            .ok_or(Error::InvalidInput("transfer not found".into()))
    }

    // C5（§547）：注册表全量快照（创建倒序）。事件可丢，查询是权威对账面。
    // 稳定轮：随查询顺带收最旧终态条目（TRANSFER_TERMINAL_KEEP），注册表不再只进不出。
    async fn list_transfers(&self, _ctx: &Actor) -> Result<Vec<TransferTask>> {
        let mut reg = self.transfers.lock().unwrap();
        Self::gc_transfers_terminal(&mut reg, TRANSFER_TERMINAL_KEEP);
        let mut v: Vec<TransferTask> = reg.values().map(|e| e.task.clone()).collect();
        v.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.id.cmp(&a.id)));
        Ok(v)
    }

    /// C5/R35：失败重试（编排面同 transfer；见 retry_transfer 文档）。
    async fn retry_transfer(&self, ctx: &Actor, task_id: TransferId) -> Result<TransferHandle> {
        SessionManager::retry_transfer(self, ctx, &task_id).await
    }

    // 人类浏览远端目录（FR-7）：只读、不经审批、不入审计（浏览非动作）；
    // Agent 无此入口（MCP 无 list 工具——上传下载仍走 upload/download 必审口径）
    async fn sftp_list(&self, ctx: &Actor, sid: SessionId, path: &str) -> Result<Vec<DirEntryS>> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput("sftp_list 仅人类浏览入口".into()));
        }
        let h = self.get(&sid)?;
        h.channel.list_dir(path).await
    }

    // C4（R30）：路径规范化（canonical path / 初始目录）。Human 浏览口径同 sftp_list。
    async fn sftp_resolve_path(
        &self,
        ctx: &Actor,
        sid: SessionId,
        path: Option<String>,
    ) -> Result<PathResolved> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput(
                "sftp_resolve_path 仅人类浏览入口".into(),
            ));
        }
        let h = self.get(&sid)?;
        h.channel.resolve_path(path.as_deref()).await
    }

    // C4（R30）：条目元数据（kind/symlink/未知字段）。Human 浏览口径同 sftp_list。
    async fn sftp_stat(&self, ctx: &Actor, sid: SessionId, path: String) -> Result<EntryStat> {
        // R34：Agent 放行（只读元数据）——DF6.2 MCP collision=fail 预检结构化
        // ConflictDetected 需目标 stat；浏览面（sftp_list）仍仅人类（R30 语义不变）
        let h = self.get(&sid)?;
        let st = h.channel.stat_entry(&path).await?;
        if !ctx.is_human() {}
        Ok(st)
    }

    // #29 文件管理：删除条目。人类专属入口（UI 二次确认后才到这里）；按 lstat
    // 种类分流——目录走**不递归** rmdir（非空即失败），文件/链接/其他走 remove_file
    // （删链接本身，绝不跟随目标误删目录）。破坏性动作入审计（只读浏览面不入）。
    async fn sftp_delete(&self, ctx: &Actor, sid: SessionId, path: String) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput("sftp_delete 仅人类文件管理入口".into()));
        }
        let h = self.get(&sid)?;
        let st = h.channel.stat_entry(&path).await?;
        let is_dir = st.kind == Some(session_api::EntryKind::Dir);
        let r = if is_dir {
            h.channel.remove_dir(&path).await
        } else {
            h.channel.remove_file(&path).await
        };
        r
    }

    // #29 文件管理：同目录重命名（no-clobber）。new_name 是基名——显式拒绝路径
    // 分隔符与 . / ..，不借改名做路径穿越；目标路径由服务端父目录拼出，前端不猜。
    async fn sftp_rename(
        &self,
        ctx: &Actor,
        sid: SessionId,
        path: String,
        new_name: String,
    ) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput("sftp_rename 仅人类文件管理入口".into()));
        }
        let n = new_name.trim();
        if n.is_empty() || n == "." || n == ".." || n.contains('/') || n.contains('\\') {
            return Err(Error::InvalidInput(format!("新名称无效：{new_name}")));
        }
        let h = self.get(&sid)?;
        let sep = h.channel.path_separator();
        let trimmed = trim_path_end(&path, sep);
        let (dir, old) = split_path_child(trimmed, sep)
            .ok_or_else(|| Error::InvalidInput(format!("路径无效：{path}")))?;
        if old == n {
            return Err(Error::InvalidInput("新名称与原名称相同".into()));
        }
        let to = join_path_segment(dir, sep, n);
        let r = h.channel.rename_entry(trimmed, &to).await;
        r
    }

    // #29 文件管理：在 dir 下新建文件夹（不递归、no-clobber）。name 是基名——与
    // 重命名同一套校验（显式拒绝空名、. / .. 与路径分隔符，不借建目录做路径穿越）。
    // 目标路径由当前目录拼出，dir 须为绝对路径（相对路径会落到进程/SFTP 初始目录，
    // 不是用户看到的那一层）。写入动作入审计。
    async fn sftp_mkdir(
        &self,
        ctx: &Actor,
        sid: SessionId,
        dir: String,
        name: String,
    ) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput("sftp_mkdir 仅人类文件管理入口".into()));
        }
        let n = name.trim();
        if n.is_empty() || n == "." || n == ".." || n.contains('/') || n.contains('\\') {
            return Err(Error::InvalidInput(format!("文件夹名称无效：{name}")));
        }
        // dir 须为绝对路径：POSIX 以 `/` 开头；本机 Windows 会话的目录是 canonicalize
        // 给出的 `\\?\C:\…` 形态（盘符 `C:\`、UNC `\\server\share` 同理），同样算绝对。
        // 只带盘符的 `C:foo` 是「C 盘当前目录」下的相对路径，照拒。
        let b = dir.as_bytes();
        let drive_abs = b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && matches!(b[2], b'/' | b'\\');
        if !(dir.starts_with('/') || dir.starts_with(r"\\") || drive_abs) {
            return Err(Error::InvalidInput(format!("路径无效：{dir}")));
        }
        let h = self.get(&sid)?;
        if h.channel.path_separator() == '/' && !dir.starts_with('/') {
            return Err(Error::InvalidInput(format!("路径无效：{dir}")));
        }
        // 路径语法属于通路（远端恒 POSIX，本机随平台）：分隔符向通道要，基名是单段
        // 字面量，直接接在目录后面
        let sep = h.channel.path_separator();
        let base = dir.trim_end_matches(['/', sep]);
        let to = if base.is_empty() {
            format!("{sep}{n}")
        } else {
            format!("{base}{sep}{n}")
        };
        let r = h.channel.make_dir(&to).await;
        r
    }

    // ---- 端口转发（FR-8，T42/T44）：人类直建；Agent 经逐段审批（V1 收口）；
    // 查询任何 Actor 可用（PRD「MCP 可查询状态」）。转发是持续存在的动作，审计留痕。----
    async fn list_forwards(&self, _ctx: &Actor, sid: SessionId) -> Result<Vec<ForwardInfo>> {
        let h = self.get(&sid)?;
        h.channel.list_forwards().await
    }

    async fn start_forward(
        &self,
        _ctx: &Actor,
        sid: SessionId,
        spec: ForwardSpec,
    ) -> Result<ForwardId> {
        let h = self.get(&sid)?;
        h.channel.start_forward(spec).await
    }

    async fn stop_forward(&self, _ctx: &Actor, sid: SessionId, fid: ForwardId) -> Result<()> {
        let h = self.get(&sid)?;
        h.channel.stop_forward(&fid).await
    }

    fn subscribe_forwards(&self) -> broadcast::Receiver<session_api::ForwardEvent> {
        self.center.forwards_tx.subscribe()
    }

    // ---- 主机指纹门（路线图⑤ TOFU）----
    async fn pending_host_keys(&self, _ctx: &Actor) -> Result<Vec<PendingHostKey>> {
        Ok(self
            .center
            .hk_pending
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect())
    }

    fn subscribe_host_keys(&self) -> broadcast::Receiver<PendingHostKey> {
        self.center.hk_tx.subscribe()
    }

    async fn decide_host_key(&self, _ctx: &Actor, id: &str, accept: bool) -> Result<()> {
        let tx = self.center.hk_decisions.lock().unwrap().remove(id);
        let item = self.center.hk_pending.lock().unwrap().remove(id);
        match (tx, item) {
            (Some(tx), Some(_item)) => tx
                .send(accept)
                .map_err(|_| Error::Storage("host key gate receiver dropped".into())),
            _ => Err(Error::InvalidInput(
                "no pending host key with this id".into(),
            )),
        }
    }

    // ---- 2FA 人工应答门（路线图⑩）----
    async fn pending_auth_prompts(&self, _ctx: &Actor) -> Result<Vec<PendingAuthPrompt>> {
        Ok(self
            .center
            .ap_pending
            .lock()
            .unwrap()
            .values()
            .map(|(item, _)| item.clone())
            .collect())
    }

    fn subscribe_auth_prompts(&self) -> broadcast::Receiver<PendingAuthPrompt> {
        self.center.ap_tx.subscribe()
    }

    async fn answer_auth_prompt(&self, _ctx: &Actor, id: &str, answer: &str) -> Result<()> {
        let (_item, tx) = self
            .center
            .ap_pending
            .lock()
            .unwrap()
            .remove(id)
            .ok_or_else(|| Error::InvalidInput("no pending auth prompt with this id".into()))?;
        if answer.is_empty() {
            drop(tx);
            Ok(())
        } else {
            tx.send(answer.to_string())
                .map_err(|_| Error::Storage("auth prompt gate receiver dropped".into()))
        }
    }

    // ---- 会话当前工作目录 ----
    async fn session_cwd(&self, _ctx: &Actor, sid: SessionId) -> Result<Option<String>> {
        let h = self.get(&sid)?;
        Ok(h.current_cwd().await)
    }

    // ---- 命令块（FR-10 V2 / P1-b + 2.0 彩色 SGR 与运行中实时投影）----
    async fn read_blocks(
        &self,
        _ctx: &Actor,
        sid: SessionId,
        limit: u32,
    ) -> Result<Vec<BlockInfo>> {
        let h = self.get(&sid)?;
        let s = h.screen.lock().await;
        let n = limit.clamp(1, 200) as usize;
        Ok(s.snapshot_blocks(n)
            .into_iter()
            .map(|b| BlockInfo {
                command: b.command,
                start: b.start,
                end: b.end,
                exit_code: b.exit_code,
                source: b.source.describe(),
                exec_id: b.exec_id,
                output: b.output,
                output_ansi: b.output_ansi,
                output_truncated: b.output_truncated,
                interactive_screen: b.interactive_screen,
            })
            .collect())
    }

    // ---- P2-b 输出触发器（通知型规则）----
    async fn read_triggers(&self, _ctx: &Actor) -> Result<Vec<TriggerRule>> {
        match self
            .center
            .vault
            .get_setting(session_api::TRIGGERS_KV_KEY)?
        {
            None => Ok(Vec::new()),
            Some(raw) => serde_json::from_str(&raw)
                .map_err(|e| Error::InvalidInput(format!("触发器配置损坏（重存即可修复）：{e}"))),
        }
    }

    async fn save_triggers(
        &self,
        _ctx: &Actor,
        rules: Vec<TriggerRule>,
    ) -> Result<Vec<TriggerRule>> {
        let norm = self.center.triggers.lock().unwrap().set_rules(rules)?;
        self.center.vault.set_setting(
            session_api::TRIGGERS_KV_KEY,
            &serde_json::to_string(&norm)
                .map_err(|e| Error::Storage(format!("serialize triggers: {e}")))?,
        )?;
        Ok(norm)
    }
}
