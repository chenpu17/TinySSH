//! 建连尝试状态机（C1）、跳板链/TOFU/2FA 门禁、快速连接注册、会话建立与主/面板输出泵。

use super::*;

struct OpeningRemote<'a>(&'a SessionManager, (String, String, String));

impl Drop for OpeningRemote<'_> {
    fn drop(&mut self) {
        self.0.persistent_opening.lock().unwrap().remove(&self.1);
    }
}

impl SessionManager {
    #[cfg(not(feature = "mobile"))]
    pub fn reconcile_beta(
        &self,
        home: &std::path::Path,
        token: Option<&str>,
        selected: &[String],
    ) -> Result<tinyssh_vault::desktop::reconcile::Preview> {
        if token.is_none() {
            return self.center.vault.reconcile_beta(home, None, selected);
        }
        let mut versions = self.host_revisions.lock().unwrap();
        let plan = self.center.vault.reconcile_beta(home, token, selected)?;
        for id in &plan.changed_hosts {
            self.retire_host(id, &mut versions);
        }
        Ok(plan)
    }

    /// create_session 主体（C1 抽取）：`attempt=None` 即 v1 同步兼容路径，
    /// 行为与抽取前逐字节等价；`attempt=Some` 时相位经事件表达、门感知取消。
    pub(crate) async fn create_session_inner(
        &self,
        ctx: &Actor,
        req: CreateSessionReq,
        attempt: Option<&Arc<AttemptEntry>>,
    ) -> Result<SessionId> {
        let (mut host, kind) = if req.host_id == "local" {
            // 移动端无本地终端：明确拒绝，不静默降级成远端会话
            if !self.platform.local_terminal.supported() {
                return Err(Error::Unsupported("当前平台不提供本地终端".into()));
            }
            (self.ensure_local_host()?, "local".to_string())
        } else if let Some(qh) = self.center.quick_hosts.lock().unwrap().get(&req.host_id) {
            // 十七轮：内存态快速连接主机（vault 无行，注册表优先可见性一致）
            (qh.host.clone(), "ssh".to_string())
        } else {
            let host = self
                .center
                .vault
                .list_hosts()?
                .into_iter()
                .find(|h| h.id == req.host_id)
                .ok_or(Error::SessionNotFound)?;
            (host, "ssh".to_string())
        };

        let sid = format!("s-{}", uuid::Uuid::new_v4());
        let cols = 120u16;
        let rows = 32u16;

        // ProxyJump（FR-9）：展平跳板链（快速连接主机无 vault 行恒直连；本机
        // kind="local" 无 jump_host_id）。每跳独立凭据/TOFU/2FA 门——门卡
        // jump_note 标注「第N跳」，指纹按各跳主机落 vault；失败文案归因到跳。
        let (jump_hops, mut jump_chain) = resolve_jump_hops(&self.center, ctx, attempt, &host)?;
        let channel: Arc<dyn ChannelHandle> = if kind == "local" {
            // 本地终端一等公民轮：shell override 从 attempt opts 带入（None=默认解析）；
            // override 随通路存续，重连 respawn 复用同一选择
            let shell = attempt.and_then(|a| a.local_shell.clone());
            let (ch, _cleanup) = self
                .platform
                .local_terminal
                .spawn(cols, rows, shell, attempt.and_then(|a| a.local_cwd.clone()))
                .await?;
            ch
        } else {
            // 十七轮：快速连接主机凭据在注册表内存（注册时即席解出），不经 vault
            let (auth_type, secret) = match self.center.quick_hosts.lock().unwrap().get(&host.id) {
                Some(qh) => (host.auth_type, qh.secret.clone()),
                None => self.center.vault.host_secret(&host)?,
            };
            // TOFU 指纹门（路线图⑤）：闭包只捕获 ApprovalCenter，避免回指 SessionManager
            let center = self.center.clone();
            let gate_host = host.clone();
            let gate_ctx = ctx.clone();
            let gate_attempt = attempt.cloned();
            let gate: transport_ssh::HostKeyCheck = Arc::new(move |fp| {
                let center = center.clone();
                let host = gate_host.clone();
                let ctx = gate_ctx.clone();
                let attempt = gate_attempt.clone();
                let fp = fp.to_string(); // owned 后再装箱：future 不借入参（HRTB 约束）
                Box::pin(async move {
                    host_key_gate(&center, &ctx, &host, &fp, attempt.as_ref(), None).await
                })
            });
            // 2FA 人工应答门（路线图⑩）：kb 非密码提示 → 挂起等人类（同指纹门模式）
            let kb_center = self.center.clone();
            let kb_host = host.clone();
            let kb_ctx = ctx.clone();
            let kb_attempt = attempt.cloned();
            let kb_gate: transport_ssh::KbPromptCheck = Arc::new(move |prompt, echo| {
                let center = kb_center.clone();
                let host = kb_host.clone();
                let ctx = kb_ctx.clone();
                let attempt = kb_attempt.clone();
                let prompt = prompt.to_string(); // owned 后再装箱（HRTB 约束，同上）
                Box::pin(async move {
                    auth_prompt_gate(&center, &ctx, &host, &prompt, echo, attempt.as_ref(), None)
                        .await
                })
            });
            let target = transport_ssh::SshTarget {
                address: host.address.clone(),
                port: host.port,
                username: host.username.clone(),
                auth_type,
                secret,
                host_key_check: Some(gate),
                kb_prompt_check: Some(kb_gate),
                hops: jump_hops,
            };
            let ssh = SshChannel::connect(target, cols, rows).await?;
            // 首次信任与指纹更新都发生在建连过程中。会话身份只取本次握手，
            // 不能沿用握手前的空值，也不能重新读取此时可能已被编辑的主机库。
            host.fingerprint = ssh.seen_fingerprint().await;
            let verified = ssh.seen_hop_fingerprints().await;
            let complete = verified.len() == jump_chain.len();
            for (i, hop) in jump_chain.iter_mut().enumerate() {
                hop.fingerprint = complete.then(|| verified[i].clone());
            }
            ssh
        };

        let screen = term_core::Screen::new(term_core::ScreenConfig::default());
        let handle = SessionHandle::with_route(
            sid.clone(),
            host.clone(),
            kind.clone(),
            channel,
            screen,
            self.center.clone(),
            jump_chain,
        );
        // 本地终端一等公民轮：记下本会话选的 shell（与上面 spawn 用的是同一个值），
        // 进 SessionInfo 与退出快照——工作空间存档按标签记，恢复时原样新开
        if kind == "local" {
            *handle.local_shell.lock().unwrap() = attempt.and_then(|a| a.local_shell.clone());
        }
        // 先订阅再注入：远端回显/首个标记提示符不得落入无订阅者窗口
        // （broadcast 无接收者即丢——并发回归中集成标记迟到 10s+ 的根因）
        let pump_rx = handle.channel.subscribe_output();
        spawn_pump(handle.clone(), pump_rx);
        // H2/N1：pending_sid 写入在 insert 之前（写入与 insert 间无 await 点）——
        // 取消 drop inner 只可能发生在写入完成前（insert 未发生=无幽灵可残留）
        // 或写入完成后（清扫必能拿到 sid），微窗完全关闭
        if let Some(a) = attempt {
            a.st.lock().await.pending_sid = Some(sid.clone());
        }
        self.sessions
            .lock()
            .unwrap()
            .insert(sid.clone(), handle.clone());

        // C3（R24）注入收敛单一入口（host_setting=false 不注入不等 OSC——P3/DC3.2）；
        // 注入后台化：create_session 不等集成（Ready 判据=通道建立），就绪经
        // shell-integration-event 表达（DC3.5）。注入失败（write Err）经 H2 幽灵清扫回收。
        // local 会话：PTY 启动时已注入，直接 Ready（不经片段注入路径）。
        if kind == "ssh" {
            if handle.inject_integration().await {
                handle.spawn_integration_watcher(self.center.clone());
            }
            // tmux 联动：启动命令排在集成批次之后（PTY 行规程先进先出，
            // 片段清屏后于提示符处执行）；与集成开关无关，未开集成也注入。
            if !attempt.is_some_and(|a| a.restoring) {
                handle.inject_startup_command().await;
            }
        } else {
            // local：注入在 PTY 启动时同步完成（rcfile/ZDOTDIR/-C/脚本），此处等的是
            // shell 启动耗时——建连返回即可键入的既有不变量（旧 10s 窗，全量回归下
            // 首个提示符实测 5s+，50ms×200 保同口径）。失败不阻断（事件照发，run_shell
            // 门内有界重查兜底）。SSH 侧维持契约：不等 OSC，就绪走事件（DC3.5）。
            // 先验 false（cmd/WSL/dash 等构造性不可注入）：标记永远不会来，白等只会
            // 让这类本机会话每次建连固定多挂 10s——跳过等待直接 Unavailable。
            let prior_unavailable = handle.channel.shell_integration_hint() == Some(false);
            if !prior_unavailable {
                for _ in 0..200 {
                    if handle.screen.lock().await.shell_integration_present() {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
            let state = if handle.screen.lock().await.shell_integration_present() {
                IntegrationState::Ready
            } else {
                IntegrationState::Unavailable
            };
            *handle.integration.lock().unwrap() = state;
            let _ = self.center.shell_tx.send(ShellIntegrationEvent {
                session_id: sid.clone(),
                state,
            });
        }

        // record_session 失败（vault Err）：v1 直调路径同样不留半会话（R23 前置清单
        // 「v1 create_session 幽灵面」闭环——与 attempt 路径 N2 清扫同语义）。
        // 十七轮：快速主机不在 hosts 表（sessions.host_id FK 会拒）——记 NULL。
        let recorded = {
            #[cfg(test)]
            if self.test_hooks.lock().unwrap().force_record_fail {
                let _ = self.close_session(ctx, sid.clone()).await;
                return Err(Error::Io("test-injected record failure".into()));
            }
            let quick = self
                .center
                .quick_hosts
                .lock()
                .unwrap()
                .contains_key(&host.id);
            self.center.vault.record_session(
                &sid,
                if quick { None } else { Some(host.id.as_str()) },
                &kind,
            )
        };
        if let Err(e) = recorded {
            let _ = self.close_session(ctx, sid.clone()).await;
            return Err(e);
        }
        let _ = self.center.vault.touch_host_connection(&host.id);
        Ok(sid)
    }

    pub(crate) async fn persistent_transport(
        &self,
        ctx: &Actor,
        host_id: &str,
    ) -> Result<(
        Host,
        transport_ssh::BridgeKey,
        Arc<transport_ssh::SshChannel>,
        Vec<session_api::JumpIdentity>,
    )> {
        if host_id == "local" {
            return Err(Error::InvalidInput("本地终端无需远端持久会话".into()));
        }
        // 只在同步读取主机与跳板快照时持锁，网络握手和人机确认均在锁外。
        let (host, mut jump_hops, revisions, route) = {
            let versions = self.host_revisions.lock().unwrap();
            let host = if let Some(qh) = self.center.quick_hosts.lock().unwrap().get(host_id) {
                qh.host.clone()
            } else {
                self.center
                    .vault
                    .list_hosts()?
                    .into_iter()
                    .find(|h| h.id == host_id)
                    .ok_or(Error::SessionNotFound)?
            };

            let (jump_hops, route) = resolve_jump_hops(&self.center, ctx, None, &host)?;
            let mut ids: Vec<_> = route.iter().map(|hop| hop.id.clone()).collect();
            ids.push(host.id.clone());
            let revisions = ids
                .into_iter()
                .map(|id| {
                    let rev = versions.get(&id).copied().unwrap_or_default();
                    (id, rev)
                })
                .collect::<Vec<_>>();
            (host, jump_hops, revisions, route)
        };
        let manager = self.self_weak.lock().unwrap().clone().unwrap();
        let verify = Arc::new(move || -> Result<()> {
            let manager = manager.upgrade().ok_or(Error::SessionNotFound)?;
            let current = manager.host_revisions.lock().unwrap();
            if revisions
                .iter()
                .any(|(id, v)| current.get(id).copied().unwrap_or_default() != *v)
            {
                return Err(Error::ConnectFailed(
                    "主机或跳板认证配置已更新，请重新连接".into(),
                ));
            }
            Ok(())
        });
        let (auth_type, secret) = match self.center.quick_hosts.lock().unwrap().get(&host.id) {
            Some(qh) => (host.auth_type, qh.secret.clone()),
            None => self.center.vault.host_secret(&host)?,
        };

        for hop in &mut jump_hops {
            if let Some(check) = hop.host_key_check.take() {
                let validate = Arc::clone(&verify);
                hop.host_key_check = Some(Arc::new(move |fp| {
                    let check = check.clone();
                    let validate = validate.clone();
                    let fp = fp.to_string();
                    Box::pin(async move {
                        validate()?;
                        let accepted = check(&fp).await?;
                        validate()?;
                        Ok(accepted)
                    })
                }));
            }
        }

        let center = self.center.clone();
        let gate_host = host.clone();
        let gate_ctx = ctx.clone();
        let validate = Arc::clone(&verify);
        let gate: transport_ssh::HostKeyCheck = Arc::new(move |fp| {
            let center = center.clone();
            let host = gate_host.clone();
            let ctx = gate_ctx.clone();
            let fp = fp.to_string();
            let validate = Arc::clone(&validate);
            Box::pin(async move {
                validate()?;
                let result = host_key_gate(&center, &ctx, &host, &fp, None, None).await?;
                validate()?;
                Ok(result)
            })
        });
        let kb_center = self.center.clone();
        let kb_host = host.clone();
        let kb_ctx = ctx.clone();
        let kb_gate: transport_ssh::KbPromptCheck = Arc::new(move |prompt, echo| {
            let center = kb_center.clone();
            let host = kb_host.clone();
            let ctx = kb_ctx.clone();
            let prompt = prompt.to_string();
            Box::pin(async move {
                auth_prompt_gate(&center, &ctx, &host, &prompt, echo, None, None).await
            })
        });

        let target = transport_ssh::SshTarget {
            address: host.address.clone(),
            port: host.port,
            username: host.username.clone(),
            auth_type,
            secret,
            host_key_check: Some(gate),
            kb_prompt_check: Some(kb_gate),
            hops: jump_hops,
        };

        let (bridge_key, ssh) = self
            .ssh_pool
            .connect_bridge(
                || {
                    let key = self.build_bridge_key(&host);
                    verify()?;
                    Ok(key)
                },
                target,
            )
            .await?;
        if let Err(e) = verify() {
            self.ssh_pool.evict(&bridge_key);
            return Err(e);
        }
        Ok((host, bridge_key, ssh, route))
    }

    /// 图标查询只复用已经打开的连接，无权建连、接管或启动助手。旧版不轮询。
    pub async fn persistent_agents(
        &self,
        sid: &str,
    ) -> Result<
        Option<
            Vec<(
                String,
                String,
                Option<remote_protocol::messages::ForegroundAgent>,
                Option<remote_protocol::messages::AgentStatus>,
            )>,
        >,
    > {
        let h = self.get(sid)?;
        if !h.channel.is_persistent() {
            return Ok(None);
        }
        let Some(client) = self
            .persistent
            .get_live_bridge(&self.build_bridge_key(&h.host))
        else {
            return Ok(None);
        };
        if !client
            .hello_ok()
            .caps
            .iter()
            .any(|c| c == remote_protocol::messages::CAP_FOREGROUND_AGENT_V1)
        {
            return Ok(None);
        }
        let list = client.list().await.map_err(|e| Error::Io(e.to_string()))?;
        Ok(Some(
            list.entries
                .into_iter()
                .map(|entry| {
                    (
                        entry.session_id.to_hex(),
                        entry.session_epoch.to_hex(),
                        entry.foreground_agent,
                        entry.agent_status,
                    )
                })
                .collect(),
        ))
    }

    /// Keep the original Rust API for callers that only need the session list.
    pub async fn list_remote_sessions(
        &self,
        ctx: &Actor,
        host_id: &str,
    ) -> Result<Vec<RemoteSessionRef>> {
        Ok(self.remote_session_directory(ctx, host_id).await?.1)
    }

    /// The version comes from the same daemon connection as the list, even
    /// when it has no sessions and the temporary bridge is dropped afterwards.
    pub async fn remote_session_directory(
        &self,
        ctx: &Actor,
        host_id: &str,
    ) -> Result<(Option<String>, Vec<RemoteSessionRef>)> {
        let (version, rows, _) = self.remote_directory_capabilities(ctx, host_id).await?;
        Ok((version, rows))
    }

    fn daemon_version_from_hello(hello: &remote_protocol::messages::HelloOk) -> Option<String> {
        hello
            .daemon_version
            .as_deref()
            .filter(|s| {
                hello
                    .caps
                    .iter()
                    .any(|c| c == remote_protocol::messages::CAP_DAEMON_VERSION_V1)
                    && s.len() <= 64
                    && semver::Version::parse(s).is_ok()
            })
            .map(str::to_owned)
    }

    pub async fn remote_directory_capabilities(
        &self,
        ctx: &Actor,
        host_id: &str,
    ) -> Result<(Option<String>, Vec<RemoteSessionRef>, bool)> {
        let (host, key, ssh, _) = self.persistent_transport(ctx, host_id).await?;
        let client = self
            .persistent
            .connect_over_ssh(
                key,
                &ssh,
                crate::persistent_channel::DEFAULT_REMOTE_BRIDGE_CMD,
                std::time::Duration::from_secs(15),
            )
            .await?;
        let list = client
            .list()
            .await
            .map_err(|e| Error::ConnectFailed(format!("sessiond list: {e}")))?;
        let hello = client.hello_ok();
        let version = Self::daemon_version_from_hello(hello);
        let rows = Self::map_running_remote_sessions(&host.id, list.entries);
        let alerts = hello
            .caps
            .iter()
            .any(|c| c == remote_protocol::messages::CAP_AGENT_STATUS_V1);
        Ok((version, rows, alerts))
    }

    fn map_running_remote_sessions(
        host_id: &str,
        entries: Vec<remote_protocol::messages::SessionEntry>,
    ) -> Vec<RemoteSessionRef> {
        entries
            .into_iter()
            .filter(|entry| entry.lifecycle == remote_protocol::messages::SessionLifecycle::Running)
            .map(|entry| RemoteSessionRef {
                foreground_agent: entry.foreground_agent.map(|a| a.as_str().into()),
                host_id: host_id.to_owned(),
                remote_uid: None,
                session_id: entry.session_id.to_hex(),
                session_epoch: entry.session_epoch.to_hex(),
                name: entry.name,
                cols: entry.geometry.cols,
                rows: entry.geometry.rows,
                last_cursor_event: 0,
                last_cursor_byte: 0,
            })
            .collect()
    }

    fn prune_stale_persistent_refs_for_host(&self, host_id: &str, live: &[RemoteSessionRef]) {
        let live_keys: std::collections::HashSet<(&str, &str)> = live
            .iter()
            .map(|r| (r.session_id.as_str(), r.session_epoch.as_str()))
            .collect();
        let attached_keys: std::collections::HashSet<(String, String)> = {
            let guard = self.sessions.lock().unwrap();
            guard
                .values()
                .filter(|s| s.host.id == host_id)
                .filter_map(|s| s.channel.persistent_resume_report())
                .map(|r| (r.session_id, r.session_epoch))
                .collect()
        };
        let _lock = self.persistent_refs_lock.lock().unwrap();
        let mut refs = self.list_persistent_ref_records();
        let before = refs.len();
        refs.retain(|r| {
            if r.host_id != host_id {
                return true;
            }
            live_keys.contains(&(r.session_id.as_str(), r.session_epoch.as_str()))
                || attached_keys.contains(&(r.session_id.clone(), r.session_epoch.clone()))
        });
        if refs.len() != before {
            if let Ok(json) = serde_json::to_string(&refs) {
                let _ = self
                    .center
                    .vault
                    .set_setting(Self::PERSISTENT_REFS_SETTING_KEY, &json);
            }
        }
    }

    /// 只读发现已连接 SSH 会话所在主机上**正在运行**的远端持久会话（含其他设备创建的会话）。
    ///
    /// 安全与零侵入约束：
    /// - 仅复用已连接会话（或已存在的复用桥），绝不新开 SSH 连接、绝不触发认证/指纹弹窗；
    /// - 远端仅调用 `bridge --no-autospawn`，若远端未安装助手或当前没有运行中的守护进程，
    ///   直接返回 `Ok(None)`，绝不自动拉起新的守护进程，也不清理本机已保存索引；
    /// - 当远端运行中的守护进程正常应答 `list()` 时，同步清理本主机已确认消失且未接入的过期本机索引。
    pub async fn discover_remote_sessions(
        &self,
        sid: &str,
    ) -> Result<Option<Vec<RemoteSessionRef>>> {
        let h = self.get(sid)?;
        if h.kind != "ssh" || *h.state.lock().await != SessionState::Connected {
            return Ok(None);
        }
        let host_id = h.host.id.clone();

        // 1. 优先零开销复用当前主机的活跃持久会话桥。
        let list = if let Some(client) = self
            .persistent
            .get_live_bridge(&self.build_bridge_key(&h.host))
        {
            match client.list().await {
                Ok(list) => list,
                Err(_) => return Ok(None),
            }
        } else {
            // 2. 在既有 SSH 会话上临时执行 --no-autospawn 桥接，仅探测已运行中的守护进程。
            let Ok(stream) = h
                .channel
                .open_exec_bridge_io(
                    crate::persistent_channel::DEFAULT_REMOTE_BRIDGE_NO_AUTOSPAWN_CMD,
                )
                .await
            else {
                return Ok(None);
            };
            let (r, w) = tokio::io::split(stream);
            let Ok(client) = remote_protocol::client::BridgeClient::connect(
                r,
                w,
                std::time::Duration::from_secs(5),
            )
            .await
            else {
                return Ok(None);
            };
            match client.list().await {
                Ok(list) => list,
                Err(_) => return Ok(None),
            }
        };

        let rows = Self::map_running_remote_sessions(&host_id, list.entries);
        self.prune_stale_persistent_refs_for_host(&host_id, &rows);
        Ok(Some(rows))
    }

    /// 主机级只读持久会话探测：无需先开普通 SSH 标签即可感知远端已运行中的持久会话。
    ///
    /// - `silent == true`（选中主机页时自动触发）：严格门控——仅在目标与全部跳板均已保存
    ///   可信指纹且凭据无需人机交互（非 `KeyboardInteractive`、密码/密钥非空）时执行；
    ///   使用严格指纹比对（不弹 TOFU/2FA）、`--no-autospawn`（绝不拉起新守护进程）、
    ///   4 秒硬超时，任何失败或无守护进程一律静默返回 `Ok(None)`。
    /// - `silent == false`（用户主动点击「检查远端持久会话」）：允许正常 TOFU/2FA 门控并
    ///   回报连接/认证错误，仍保持 `--no-autospawn` 与零终端标签副作用。
    pub async fn discover_remote_sessions_for_host(
        &self,
        ctx: &Actor,
        host_id: &str,
        silent: bool,
    ) -> Result<Option<Vec<RemoteSessionRef>>> {
        if host_id == "local" {
            return Ok(None);
        }

        let host = if let Some(qh) = self.center.quick_hosts.lock().unwrap().get(host_id) {
            qh.host.clone()
        } else {
            let found = self
                .center
                .vault
                .list_hosts()?
                .into_iter()
                .find(|h| h.id == host_id);
            match found {
                Some(h) => h,
                None => {
                    return if silent {
                        Ok(None)
                    } else {
                        Err(Error::SessionNotFound)
                    };
                }
            }
        };

        // 1. 优先零开销复用已有的持久会话桥。
        if let Some(client) = self
            .persistent
            .get_live_bridge(&self.build_bridge_key(&host))
        {
            match client.list().await {
                Ok(list) => {
                    let rows = Self::map_running_remote_sessions(&host.id, list.entries);
                    self.prune_stale_persistent_refs_for_host(&host.id, &rows);
                    return Ok(Some(rows));
                }
                Err(_) if silent => return Ok(None),
                Err(_) => {}
            }
        }

        // 2. 若本主机已有已连接的 SSH 会话，直接复用该会话做 --no-autospawn 探测。
        let candidate_sids: Vec<SessionId> = {
            let guard = self.sessions.lock().unwrap();
            let mut list: Vec<(bool, SessionId)> = guard
                .iter()
                .filter(|(_, h)| h.kind == "ssh" && h.host.id == host_id)
                .map(|(sid, h)| (h.channel.is_persistent(), sid.clone()))
                .collect();
            list.sort_by_key(|(is_persistent, _)| !*is_persistent);
            list.into_iter().map(|(_, sid)| sid).collect()
        };
        for sid in candidate_sids {
            let Ok(h) = self.get(&sid) else { continue };
            if *h.state.lock().await == SessionState::Connected {
                return self.discover_remote_sessions(&sid).await;
            }
        }

        // 3. 无活跃标签时的主机级短探测（仍严格 --no-autospawn）。
        let list = if silent {
            let saved_fp = match self.center.quick_hosts.lock().unwrap().get(&host.id) {
                Some(qh) => qh.fingerprint.lock().unwrap().clone(),
                None => self.center.vault.host_fingerprint(&host.id).ok().flatten(),
            };
            let Some(expected_fp) = saved_fp.filter(|s| !s.trim().is_empty()) else {
                return Ok(None);
            };
            let (auth_type, secret) = match self.center.quick_hosts.lock().unwrap().get(&host.id) {
                Some(qh) => (host.auth_type, qh.secret.clone()),
                None => match self.center.vault.host_secret(&host) {
                    Ok(v) => v,
                    Err(_) => return Ok(None),
                },
            };
            if matches!(auth_type, AuthType::KeyboardInteractive)
                || (matches!(auth_type, AuthType::Password | AuthType::Key) && secret.is_empty())
            {
                return Ok(None);
            }

            // 静默模式下同时校验全部跳板：均需已保存指纹且无交互认证。
            let mut jump_hops = Vec::new();
            let all_hosts = match self.center.vault.list_hosts() {
                Ok(v) => v,
                Err(_) => return Ok(None),
            };
            let mut visited = vec![host.id.clone()];
            let mut next = host.jump_host_id.clone();
            while let Some(jid) = next {
                if jump_hops.len() >= 3 || visited.iter().any(|v| v == &jid) || jid == "local" {
                    return Ok(None);
                }
                let Some(jh) = all_hosts.iter().find(|x| x.id == jid) else {
                    return Ok(None);
                };
                let Some(jfp) = jh.fingerprint.clone().filter(|s| !s.trim().is_empty()) else {
                    return Ok(None);
                };
                let Ok((jauth, jsecret)) = self.center.vault.host_secret(jh) else {
                    return Ok(None);
                };
                if matches!(jauth, AuthType::KeyboardInteractive)
                    || (matches!(jauth, AuthType::Password | AuthType::Key) && jsecret.is_empty())
                {
                    return Ok(None);
                }
                visited.push(jh.id.clone());
                let hop_no = jump_hops.len() + 1;
                let hop_check: transport_ssh::HostKeyCheck = Arc::new(move |fp| {
                    let matched = fp == jfp;
                    Box::pin(async move { Ok(matched) })
                });
                jump_hops.push(transport_ssh::JumpHop {
                    address: jh.address.clone(),
                    port: jh.port,
                    username: jh.username.clone(),
                    auth_type: jauth,
                    secret: jsecret,
                    host_key_check: Some(hop_check),
                    kb_prompt_check: None,
                    label: format!("第{}跳({})", hop_no, jh.name),
                });
                next = jh.jump_host_id.clone();
            }

            let target_check: transport_ssh::HostKeyCheck = Arc::new(move |fp| {
                let matched = fp == expected_fp;
                Box::pin(async move { Ok(matched) })
            });
            let target = transport_ssh::SshTarget {
                address: host.address.clone(),
                port: host.port,
                username: host.username.clone(),
                auth_type,
                secret,
                host_key_check: Some(target_check),
                kb_prompt_check: None,
                hops: jump_hops,
            };

            let probed = tokio::time::timeout(std::time::Duration::from_secs(4), async {
                let (_key, ssh) = self
                    .ssh_pool
                    .connect_bridge(|| Ok(self.build_bridge_key(&host)), target)
                    .await?;
                let stream = ssh
                    .open_exec_bridge(
                        crate::persistent_channel::DEFAULT_REMOTE_BRIDGE_NO_AUTOSPAWN_CMD,
                    )
                    .await?;
                let (r, w) = tokio::io::split(stream);
                let client = remote_protocol::client::BridgeClient::connect(
                    r,
                    w,
                    std::time::Duration::from_secs(3),
                )
                .await
                .map_err(|e| Error::ConnectFailed(e.to_string()))?;
                client
                    .list()
                    .await
                    .map_err(|e| Error::ConnectFailed(e.to_string()))
            })
            .await;

            match probed {
                Ok(Ok(list)) => list,
                _ => return Ok(None),
            }
        } else {
            let (_host, _key, ssh, _) = self.persistent_transport(ctx, host_id).await?;
            let Ok(stream) = ssh
                .open_exec_bridge(crate::persistent_channel::DEFAULT_REMOTE_BRIDGE_NO_AUTOSPAWN_CMD)
                .await
            else {
                return Ok(None);
            };
            let (r, w) = tokio::io::split(stream);
            let Ok(client) = remote_protocol::client::BridgeClient::connect(
                r,
                w,
                std::time::Duration::from_secs(5),
            )
            .await
            else {
                return Ok(None);
            };
            match client.list().await {
                Ok(list) => list,
                Err(_) => return Ok(None),
            }
        };

        let rows = Self::map_running_remote_sessions(&host.id, list.entries);
        self.prune_stale_persistent_refs_for_host(&host.id, &rows);
        Ok(Some(rows))
    }

    fn attached_session(
        &self,
        sid: &str,
        remote_id: &str,
        epoch: &str,
    ) -> Result<Arc<SessionHandle>> {
        let handle = self.get(sid)?;
        let report = handle
            .channel
            .persistent_resume_report()
            .ok_or(Error::SessionNotFound)?;
        if !handle.channel.is_persistent()
            || report.session_id != remote_id
            || report.session_epoch != epoch
        {
            return Err(Error::SessionNotFound);
        }
        Ok(handle)
    }

    pub async fn acquire_persistent_writer(&self, sid: &str) -> Result<bool> {
        let h = self.get(sid)?;
        if !h.channel.is_persistent() {
            return Ok(true);
        }
        if *h.state.lock().await != SessionState::Connected {
            return Err(Error::Io("持久会话未连接，请先重连".into()));
        }
        h.channel.acquire_persistent_writer().await
    }

    pub async fn launch_persistent_agent(
        &self,
        sid: &str,
        remote_id: &str,
        epoch: &str,
        tool: &str,
    ) -> Result<()> {
        let claude = match tool {
            "codex" => false,
            "claude" => true,
            _ => return Err(Error::InvalidInput("不支持此工具".into())),
        };
        let h = self.attached_session(sid, remote_id, epoch)?;
        let mut last = h.last_human_input.lock().await;
        if *h.state.lock().await != SessionState::Connected
            || h.channel.persistent_read_only()
            || h.transfer_epoch.load(std::sync::atomic::Ordering::SeqCst) != 0
        {
            return Err(Error::InvalidInput("请先接回可写会话".into()));
        }
        h.channel.launch_persistent_agent(claude).await?;
        *last = Some(std::time::Instant::now());
        Ok(())
    }

    /// 保留方式仅决定本客户端如何处理下一次显式关闭。绝不向 PTY 写入控制字符。
    pub async fn set_session_retention(
        &self,
        sid: &str,
        remote_id: &str,
        epoch: &str,
        keep_running: bool,
    ) -> Result<()> {
        let h = self.attached_session(sid, remote_id, epoch)?;
        let _guard = h.retention_lock.lock().await;
        if *h.state.lock().await != SessionState::Connected || h.channel.persistent_read_only() {
            return Err(Error::InvalidInput("请先接回可写会话".into()));
        }
        h.channel.verify_persistent_writer().await?;
        if *h.state.lock().await != SessionState::Connected {
            return Err(Error::SessionNotFound);
        }
        h.end_on_close
            .store(!keep_running, std::sync::atomic::Ordering::Release);
        Ok(())
    }

    pub async fn terminate_attached_session(
        &self,
        sid: &str,
        remote_id: &str,
        epoch: &str,
    ) -> Result<()> {
        self.confirmed_termination(sid, remote_id, epoch, false)
            .await
    }

    /// 确认弹窗显示后，用户可能已在另一个窗口打开「保持运行」。拒绝旧的关闭请求。
    pub async fn confirmed_termination(
        &self,
        sid: &str,
        remote_id: &str,
        epoch: &str,
        only_temporary: bool,
    ) -> Result<()> {
        let h = self.attached_session(sid, remote_id, epoch)?;
        let _guard = h.retention_lock.lock().await;
        if only_temporary
            && (!h.end_on_close.load(std::sync::atomic::Ordering::Acquire)
                || *h.state.lock().await != SessionState::Connected
                || h.channel.persistent_read_only())
        {
            return Err(Error::InvalidInput(
                "保留方式或连接已变更，请重新确认".into(),
            ));
        }
        h.channel.verify_persistent_writer().await?;
        h.channel.terminate_persistent(false).await?;
        // 终止已经成功。缓存更新失败也不能让客户端重发终止。
        let _ = self.remove_persistent_ref_epoch(&h.host.id, remote_id, Some(epoch));
        Ok(())
    }

    /// 2.0 原生持久会话接入/新建：按安全上下文 `BridgeKey` 复用 `SshConnectionPool` 与
    /// `PersistentBridgeRegistry`，挂载 `PersistentChannelHandle` 到 `SessionManager`。
    /// - `remote_session`: `Some((session_id_hex, session_epoch_hex))` = 接回远端已有会话；
    ///   `None` = 在远端 `tinyssh-sessiond` 上新建持久会话。
    pub async fn open_persistent_session(
        &self,
        ctx: &Actor,
        host_id: &str,
        remote_session: Option<(&str, &str)>,
        session_name: Option<&str>,
    ) -> Result<(SessionId, PersistentResumeReport)> {
        let parsed_existing = match remote_session {
            Some((sid_hex, ep_hex)) => {
                let sid = remote_protocol::id::Id128::parse_strict_hex(sid_hex)
                    .map_err(|e| Error::InvalidInput(format!("无效 session_id: {e}")))?;
                let ep = remote_protocol::id::Id128::parse_strict_hex(ep_hex)
                    .map_err(|e| Error::InvalidInput(format!("无效 session_epoch: {e}")))?;
                Some((sid, ep))
            }
            None => None,
        };

        let _opening = if let Some((id, epoch)) = remote_session {
            let key = (host_id.to_owned(), id.to_owned(), epoch.to_owned());
            if !self.persistent_opening.lock().unwrap().insert(key.clone()) {
                return Err(Error::InvalidInput("该会话正在接入".into()));
            }
            let guard = OpeningRemote(self, key);
            let attached = self.sessions.lock().unwrap().values().any(|h| {
                h.host.id == host_id
                    && h.channel
                        .persistent_resume_report()
                        .is_some_and(|r| r.session_id == id && r.session_epoch == epoch)
            });
            if attached {
                return Err(Error::InvalidInput("该会话已打开，请切换到原标签".into()));
            }
            Some(guard)
        } else {
            None
        };
        let cols = 120u16;
        let rows = 32u16;
        let (host, bridge_key, ssh, route) = self.persistent_transport(ctx, host_id).await?;
        let label = session_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&host.name)
            .to_string();

        let persistent_ch = crate::persistent_channel::PersistentChannelHandle::connect_over_ssh(
            ssh,
            bridge_key,
            crate::persistent_channel::DEFAULT_REMOTE_BRIDGE_CMD.to_string(),
            Arc::clone(&self.persistent),
            parsed_existing,
            label.clone(),
            cols,
            rows,
            host.charset,
        )
        .await
        .inspect_err(|err| {
            // 只清理助手明确报告不存在的代次。网络、认证和版本错误保留记录。
            if let (Some((id, epoch)), Error::SessionNotFound) = (remote_session, err) {
                let _ = self.remove_persistent_ref_epoch(host_id, id, Some(epoch));
            }
        })?;

        let report = persistent_ch
            .persistent_resume_report()
            .unwrap_or(PersistentResumeReport {
                session_id: persistent_ch.session_id().to_hex(),
                session_epoch: persistent_ch.session_epoch().to_hex(),
                quality: PersistentResumeQuality::ExactWarm,
                replayed_events: 0,
                replayed_bytes: 0,
                skipped_stdout_prefix_bytes: 0,
                detail: None,
            });

        // Persist lightweight RemoteSessionRef (zero secrets!) so Welcome can one-click reattach.
        let cursor = persistent_ch.applied_cursor();
        let _ = self.save_persistent_ref_record(RemoteSessionRef {
            foreground_agent: None,
            host_id: host.id.clone(),
            remote_uid: None,
            session_id: persistent_ch.session_id().to_hex(),
            session_epoch: persistent_ch.session_epoch().to_hex(),
            name: label,
            cols,
            rows,
            last_cursor_event: cursor.event(),
            last_cursor_byte: cursor.byte(),
        });

        let sid = self
            .register_with_route(host, persistent_ch, route, remote_session.is_none())
            .await?;
        Ok((sid, report))
    }

    pub const PERSISTENT_REFS_SETTING_KEY: &'static str = "v2.persistent.refs";

    pub fn list_persistent_ref_records(&self) -> Vec<RemoteSessionRef> {
        self.center
            .vault
            .get_setting(Self::PERSISTENT_REFS_SETTING_KEY)
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<Vec<RemoteSessionRef>>(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save_persistent_ref_record(
        &self,
        mut item: RemoteSessionRef,
    ) -> Result<Vec<RemoteSessionRef>> {
        item.foreground_agent = None;
        let _lock = self.persistent_refs_lock.lock().unwrap();
        let mut refs = self.list_persistent_ref_records();
        refs.retain(|r| !(r.host_id == item.host_id && r.session_id == item.session_id));
        refs.insert(0, item);
        if refs.len() > 64 {
            refs.truncate(64);
        }
        let json = serde_json::to_string(&refs).map_err(|e| Error::Io(e.to_string()))?;
        self.center
            .vault
            .set_setting(Self::PERSISTENT_REFS_SETTING_KEY, &json)?;
        Ok(refs)
    }

    pub fn remove_persistent_ref_record(
        &self,
        host_id: &str,
        session_id: &str,
    ) -> Result<Vec<RemoteSessionRef>> {
        self.remove_persistent_ref_epoch(host_id, session_id, None)
    }

    pub fn remove_persistent_ref_epoch(
        &self,
        host_id: &str,
        session_id: &str,
        epoch: Option<&str>,
    ) -> Result<Vec<RemoteSessionRef>> {
        let _lock = self.persistent_refs_lock.lock().unwrap();
        let mut refs = self.list_persistent_ref_records();
        refs.retain(|r| {
            !(r.host_id == host_id
                && r.session_id == session_id
                && epoch.is_none_or(|expected| expected == r.session_epoch))
        });
        let json = serde_json::to_string(&refs).map_err(|e| Error::Io(e.to_string()))?;
        self.center
            .vault
            .set_setting(Self::PERSISTENT_REFS_SETTING_KEY, &json)?;
        Ok(refs)
    }

    pub async fn persistent_daemon_usage(
        &self,
        sid: &str,
    ) -> Result<Option<crate::installer::DaemonUsage>> {
        let h = self
            .sessions
            .lock()
            .unwrap()
            .get(sid)
            .cloned()
            .ok_or(Error::SessionNotFound)?;
        if h.kind != "ssh" {
            return Ok(None);
        }
        crate::installer::daemon_usage(h.channel.as_ref()).await
    }

    /// 首次连接只检查支持的平台和文件存在性，不执行助手。
    pub async fn probe_persistent_platform(
        &self,
        sid: &str,
    ) -> Result<crate::installer::RemoteDaemonProbe> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("仅 SSH 会话支持远端平台探测".into()));
        }
        crate::installer::probe_daemon_environment(h.channel.as_ref(), true).await
    }

    pub async fn probe_persistent_host(
        &self,
        sid: &str,
    ) -> Result<crate::installer::RemoteDaemonProbe> {
        let h = self
            .sessions
            .lock()
            .unwrap()
            .get(sid)
            .cloned()
            .ok_or(Error::SessionNotFound)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput(
                "仅 SSH 会话支持远端持久会话探测".into(),
            ));
        }
        crate::installer::probe_remote_daemon(h.channel.as_ref()).await
    }

    /// 2.0 显式用户授权后，获取并严格验签（Ed25519 + SHA-256 + 防降级）远端助手包，
    /// 通过 SFTP 原子部署至 `$HOME/.tinyssh/sessiond/`（零 root、零新端口、不改 shell 启动文件）。
    pub async fn install_persistent_daemon(
        &self,
        sid: &str,
        bundle_dir: Option<&Path>,
    ) -> Result<crate::installer::RemoteDaemonInstallReport> {
        let h = self
            .sessions
            .lock()
            .unwrap()
            .get(sid)
            .cloned()
            .ok_or(Error::SessionNotFound)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput(
                "仅 SSH 会话支持部署远端持久会话助手".into(),
            ));
        }
        // 同一平台共享发布序号，串行部署以免两次授权安装交错后倒退。
        let _install = self.helper_install.lock().await;
        let probe = crate::installer::probe_remote_daemon(h.channel.as_ref()).await?;
        if !probe.supported && bundle_dir.is_none() {
            return Err(Error::InvalidInput(probe.detail.unwrap_or_else(|| {
                format!(
                    "当前平台 {}/{} 暂不在官方预编译二进制矩阵内",
                    probe.target_os, probe.target_arch
                )
            })));
        }

        let seq_key = format!(
            "v2.persistent.min_release_seq.{}.{}",
            probe.target_os, probe.target_arch
        );
        let min_release_seq = match self.center.vault.get_setting(&seq_key)? {
            None => 1,
            Some(saved) => saved
                .trim()
                .parse::<u64>()
                .ok()
                .filter(|n| *n > 0)
                .ok_or_else(|| Error::Storage("助手发布序号无效，已停止安装".into()))?,
        };

        let verifier = crate::installer::default_verified_key_root()?;
        let bundle = crate::installer::acquire_daemon_bundle(
            &self.data_dir,
            &probe,
            bundle_dir,
            min_release_seq,
            &verifier,
        )
        .await?;

        let report = crate::installer::install_verified_daemon(
            h.channel.as_ref(),
            &probe,
            &bundle.binary_path,
            &bundle.manifest_bytes,
            &bundle.signature_bytes,
            min_release_seq,
            &verifier,
        )
        .await?;

        // 单调推进本地防降级水位（仅在远端校验并原子提交成功后更新）
        let next_seq = min_release_seq.max(bundle.release_seq);
        self.center
            .vault
            .set_setting(&seq_key, &next_seq.to_string())
            .map_err(|e| {
                Error::Storage(format!(
                    "远端助手已安装，但本机保存发布序号失败，请重新检查版本。{e}"
                ))
            })?;

        Ok(report)
    }

    /// 优雅重启远端 `tinyssh-sessiond` 使磁盘最新版本立刻生效。
    /// - `force = false`：先通过已有桥接或 `--no-autospawn` 探测运行中的守护进程与活跃会话，
    ///   绝不自动拉起空闲守护进程；若存在任意运行中会话则安全拒绝（不杀进程），返回
    ///   `restarted = false` 与当前活跃会话数；仅在确认运行中会话为 0 时才发送 `SIGTERM`。
    /// - `force = true`：经用户二次确认后在当前主机对应的 `persistent_transport` 连接上停止旧守护进程
    ///   （会结束旧进程名下运行中的持久会话），驱逐本地旧桥接缓存，立即拉起新版助手并清理过期本地引用。
    pub async fn restart_persistent_daemon(
        &self,
        sid: &str,
        force: bool,
    ) -> Result<crate::installer::DaemonRestartReport> {
        let h = self
            .sessions
            .lock()
            .unwrap()
            .get(sid)
            .cloned()
            .ok_or(Error::SessionNotFound)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput(
                "仅 SSH 会话支持重启远端持久会话助手".into(),
            ));
        }

        // 先在锁外解析目标主机传输通道（避免 TOFU / 2FA 交互占用全局 helper_install 锁）。
        let (host, key, ssh, _) = self.persistent_transport(&Actor::Human, &h.host.id).await?;
        let _install = self.helper_install.lock().await;

        // 停止旧守护进程前，先确认目标主机上存在可执行的替换二进制。
        let probe = crate::installer::probe_daemon_environment(ssh.as_ref(), true).await?;
        if !probe.installed {
            return Err(Error::InvalidInput(
                "远端未检测到可执行的持久会话助手，无法重启".into(),
            ));
        }

        let mut should_stop = force;
        if !force {
            // 优先复用既有活跃桥；若无活跃桥则以 --no-autospawn 只读探测，避免先拉起再杀死空闲进程。
            let observed = if let Some(client) = self.persistent.get_live_bridge(&key) {
                match client.list().await {
                    Ok(list) => Some((
                        Self::daemon_version_from_hello(client.hello_ok()),
                        Self::map_running_remote_sessions(&host.id, list.entries),
                    )),
                    Err(_) => None,
                }
            } else {
                None
            };
            let observed = match observed {
                Some(hit) => Some(hit),
                None => match ssh
                    .open_exec_bridge(
                        crate::persistent_channel::DEFAULT_REMOTE_BRIDGE_NO_AUTOSPAWN_CMD,
                    )
                    .await
                {
                    Ok(stream) => {
                        let (r, w) = tokio::io::split(stream);
                        match remote_protocol::client::BridgeClient::connect(
                            r,
                            w,
                            std::time::Duration::from_secs(5),
                        )
                        .await
                        {
                            Ok(client) => match client.list().await {
                                Ok(list) => Some((
                                    Self::daemon_version_from_hello(client.hello_ok()),
                                    Self::map_running_remote_sessions(&host.id, list.entries),
                                )),
                                Err(_) => None,
                            },
                            Err(_) => None,
                        }
                    }
                    Err(_) => None,
                },
            };

            if let Some((cur_ver, rows)) = observed {
                if !rows.is_empty() {
                    return Ok(crate::installer::DaemonRestartReport {
                        restarted: false,
                        active_sessions: rows.len(),
                        running_version: cur_ver,
                    });
                }
                // 已确认守护进程在运行且活跃会话为 0，可安全停止旧进程。
                should_stop = true;
            }
        }

        if should_stop {
            crate::installer::stop_running_daemon(ssh.as_ref()).await?;
        }
        self.persistent.evict_bridge(&key);

        let client = self
            .persistent
            .connect_over_ssh(
                key,
                &ssh,
                crate::persistent_channel::DEFAULT_REMOTE_BRIDGE_CMD,
                std::time::Duration::from_secs(15),
            )
            .await?;
        let list = client
            .list()
            .await
            .map_err(|e| Error::ConnectFailed(format!("sessiond list: {e}")))?;
        let running_version = Self::daemon_version_from_hello(client.hello_ok());
        let rows = Self::map_running_remote_sessions(&host.id, list.entries);
        self.prune_stale_persistent_refs_for_host(&host.id, &rows);

        Ok(crate::installer::DaemonRestartReport {
            restarted: true,
            active_sessions: rows.len(),
            running_version,
        })
    }

    // 调用方持有 host_revisions，保证主机写入与认证代际切换不可分割。
    pub(super) fn retire_host(&self, id: &str, versions: &mut HashMap<HostId, u64>) {
        *versions.entry(id.to_owned()).or_default() += 1;
        let prefix = format!("{}:{}:", id.len(), id);
        let matches = |key: &transport_ssh::BridgeKey| {
            key.auth_identity_ref.starts_with(&prefix)
                || key
                    .jump_chain
                    .iter()
                    .any(|jump| jump.auth_identity_ref.starts_with(&prefix))
        };
        self.ssh_pool.evict_matching(matches);
        self.persistent.evict_matching(matches);
    }

    /// Build a strictly security-context scoped `BridgeKey` (zero raw secrets).
    pub fn build_bridge_key(&self, host: &Host) -> transport_ssh::BridgeKey {
        let fp = match self.center.quick_hosts.lock().unwrap().get(&host.id) {
            Some(qh) => qh.fingerprint.lock().unwrap().clone(),
            None => self.center.vault.host_fingerprint(&host.id).ok().flatten(),
        }
        .unwrap_or_else(|| format!("unpinned:{}", host.id));
        let versions = self.host_revisions.lock().unwrap();
        let reference = |h: &Host| {
            let rev = versions.get(&h.id).copied().unwrap_or_default();
            format!(
                "{}:{}:{rev}:{:?}:{}",
                h.id.len(),
                h.id,
                h.auth_type,
                h.identity_id.as_deref().unwrap_or_default()
            )
        };
        let auth_ref = reference(host);
        let mut jump_chain = Vec::new();
        if let Ok(all_hosts) = self.center.vault.list_hosts() {
            let mut cur = host.jump_host_id.clone();
            for _ in 0..3 {
                let Some(jid) = cur else { break };
                let Some(jh) = all_hosts.iter().find(|h| h.id == jid) else {
                    break;
                };
                let jfp = jh
                    .fingerprint
                    .clone()
                    .unwrap_or_else(|| format!("unpinned:{}", jh.id));
                let jauth = reference(jh);
                jump_chain.push(transport_ssh::JumpKey::new(
                    &jh.address,
                    jh.port,
                    &jh.username,
                    jfp,
                    jauth,
                ));
                cur = jh.jump_host_id.clone();
            }
        }
        transport_ssh::BridgeKey::new(
            &host.address,
            host.port,
            &host.username,
            fp,
            auth_ref,
            jump_chain,
            "forward:default",
            "human",
            "desktop-v2",
        )
    }

    /// Mount an already-connected `PersistentChannelHandle` into `SessionManager`
    /// (shared by `open_persistent_session` and deterministic daemon integration tests).
    pub async fn register_persistent_channel(
        &self,
        host: Host,
        channel: Arc<crate::persistent_channel::PersistentChannelHandle>,
    ) -> Result<SessionId> {
        self.register_with_route(host, channel, vec![], false).await
    }

    async fn register_with_route(
        &self,
        host: Host,
        channel: Arc<crate::persistent_channel::PersistentChannelHandle>,
        route: Vec<session_api::JumpIdentity>,
        fresh: bool,
    ) -> Result<SessionId> {
        let sid = format!("s-{}", uuid::Uuid::new_v4());
        let handle = channel
            .mount(|screen| {
                SessionHandle::with_route(
                    sid.clone(),
                    host.clone(),
                    "ssh".to_string(),
                    channel.clone(),
                    screen,
                    self.center.clone(),
                    route,
                )
            })
            .await?;
        // 只有本次新建的 PTY 才可接收一次项目启动或目录继承。接回一律禁止。
        handle
            .project_shell
            .store(fresh, std::sync::atomic::Ordering::Release);
        let pump_rx = handle.channel.subscribe_output();
        spawn_pump(handle.clone(), pump_rx);
        self.sessions
            .lock()
            .unwrap()
            .insert(sid.clone(), handle.clone());

        // Start passive integration watcher (non-invasive OSC 133 emitted by sessiond PTY!).
        handle.spawn_integration_watcher(self.center.clone());

        let quick = self
            .center
            .quick_hosts
            .lock()
            .unwrap()
            .contains_key(&host.id);
        let _ = self.center.vault.record_session(
            &sid,
            if quick { None } else { Some(host.id.as_str()) },
            "ssh",
        );
        let _ = self.center.vault.touch_host_connection(&host.id);
        Ok(sid)
    }

    /// ProxyJump：upsert 侧跳板引用守卫——目标存在、非自引用、非本机、链不成环、
    /// 链深≤3（建连时 resolve_jump_hops 再验一次，防并发编辑的双保险）。
    pub(crate) fn validate_jump_ref(&self, draft: &HostDraft, jid: &str) -> Result<()> {
        if jid == "local" {
            return Err(Error::JumpChainInvalid("「本机」不能作为跳板机".into()));
        }
        if draft.id.as_deref() == Some(jid) {
            return Err(Error::JumpChainInvalid("跳板不能是主机自身".into()));
        }
        let hosts = self.center.vault.list_hosts()?;
        let mut cur = jid.to_string();
        for _ in 0..3 {
            let h = hosts.iter().find(|x| x.id == cur).ok_or_else(|| {
                Error::JumpChainInvalid(format!("跳板主机不存在或已删除（{cur}）"))
            })?;
            if h.id == "local" {
                return Err(Error::JumpChainInvalid("「本机」不能作为跳板机".into()));
            }
            match &h.jump_host_id {
                None => return Ok(()),
                Some(nx) => {
                    if draft.id.as_deref() == Some(nx.as_str()) {
                        return Err(Error::JumpChainInvalid(format!(
                            "跳板链成环（{} → {}）",
                            h.name, draft.name
                        )));
                    }
                    cur = nx.clone();
                }
            }
        }
        Err(Error::JumpChainInvalid("跳板链超过 3 层上限".into()))
    }

    /// 十七轮：注册快速连接主机（校验 + 凭据即席解析 + 入内存注册表）。
    /// 失败不产生注册表残留；成功返回的 Host id 为 `quick-` 前缀，仅存在于内存。
    pub(crate) fn register_quick_host(&self, draft: HostDraft) -> Result<Host> {
        let raw = draft.address.trim();
        let bare = raw
            .strip_prefix('[')
            .and_then(|v| v.strip_suffix(']'))
            .unwrap_or(raw);
        let ipv6 = bare.parse::<std::net::Ipv6Addr>().ok();
        let address = ipv6.map_or_else(|| raw.to_owned(), |ip| ip.to_string());
        let username = draft.username.trim().to_string();
        if address.is_empty() || username.is_empty() {
            return Err(Error::InvalidInput("地址与用户名都不能为空".into()));
        }
        if address.len() > 253
            || ipv6.is_none()
                && !address
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            return Err(Error::InvalidInput(
                "地址格式不对——应为 IP 或域名（不带端口与协议）".into(),
            ));
        }
        let port = draft.port.unwrap_or(22);
        if port == 0 {
            return Err(Error::InvalidInput("端口必须是 1–65535 的数字".into()));
        }
        let (auth_type, identity_id, secret) = match &draft.auth {
            AuthDraft::Password { password } => {
                if password.is_empty() {
                    return Err(Error::InvalidInput("请输入密码".into()));
                }
                (AuthType::Password, None, Zeroizing::new(password.clone()))
            }
            AuthDraft::Key { identity_id } => {
                // 引用凭据库已有密钥：明文即席解出到内存（未知/已删 identity 注册即败）
                let pem = self.center.vault.identity_secret(identity_id)?;
                (AuthType::Key, Some(identity_id.clone()), pem)
            }
            AuthDraft::Agent => (AuthType::Agent, None, Zeroizing::new(String::new())),
            AuthDraft::None => {
                return Err(Error::InvalidInput(
                    "快速连接需要显式认证方式（密码/密钥/Agent）".into(),
                ));
            }
        };
        let name = {
            let n = draft.name.trim();
            if n.is_empty() {
                // 默认名与标签显示同口径：user@host（非 22 端口带 :port）
                if port == 22 {
                    format!("{username}@{address}")
                } else {
                    if ipv6.is_some() {
                        format!("{username}@[{address}]:{port}")
                    } else {
                        format!("{username}@{address}:{port}")
                    }
                }
            } else {
                n.to_string()
            }
        };
        let host = Host {
            id: format!("quick-{}", uuid::Uuid::new_v4()),
            name,
            address,
            port,
            username,
            auth_type,
            identity_id,
            tags: vec![],
            fingerprint: None,
            shell_integration: draft.shell_integration.or(Some(true)),
            charset: draft.charset,
            jump_host_id: draft.jump_host_id.clone(),
            startup_command: draft.startup_command.clone(),
        };
        self.center.quick_hosts.lock().unwrap().insert(
            host.id.clone(),
            QuickHost {
                host: host.clone(),
                secret,
                fingerprint: StdMutex::new(None),
            },
        );
        Ok(host)
    }

    /// C1：发起建连 attempt（立即返回，连接后台推进；相位经 connection-event）。
    pub(crate) async fn begin_connection_on(
        &self,
        ctx: &Actor,
        host_id: HostId,
        opts: BeginConnectionOpts,
    ) -> Result<AttemptInfo> {
        // 主机存在性前置校验（无效主机不产生 attempt；kind 与 v1 create_session 同口径）。
        // 十七轮：内存态快速连接主机（quick- 前缀）同样可发起。
        let known = host_id == "local"
            || self
                .center
                .vault
                .list_hosts()?
                .iter()
                .any(|h| h.id == host_id)
            || self
                .center
                .quick_hosts
                .lock()
                .unwrap()
                .contains_key(&host_id);
        if !known {
            return Err(Error::SessionNotFound);
        }
        let domain = actor_domain(ctx);
        let key = (host_id.clone(), domain.clone());
        // 合并查询与登记同临界区（M3：并发 begin 幂等；term 原子位免 Std 锁跨 await）。
        // 命中后 snapshot 需 await，锁先落——命中条目此刻活跃（term 判定），快照相位即真相。
        let path: (bool, Arc<AttemptEntry>) = {
            // (merged?, entry)
            let mut mi = self.merge_index.lock().unwrap();
            let mut at = self.attempts.lock().unwrap();
            let merged = if !opts.new_session {
                mi.get(&key)
                    .and_then(|aid| at.get(aid))
                    .filter(|e| !e.term.load(AtomicOrdering::Acquire))
                    .cloned()
            } else {
                None
            };
            match merged {
                Some(e) => (true, e),
                None => {
                    let attempt_id = format!("at-{}", uuid::Uuid::new_v4());
                    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
                    let entry = Arc::new(AttemptEntry {
                        info: AttemptInfo {
                            attempt_id: attempt_id.clone(),
                            host_id: host_id.clone(),
                            actor: domain.clone(),
                            phase: AttemptPhase::Connecting,
                            session_id: None,
                            created_at: chrono::Utc::now(),
                            error: None,
                        },
                        st: tokio::sync::Mutex::new(AttemptState {
                            phase: AttemptPhase::Connecting,
                            session_id: None,
                            pending_sid: None,
                            error: None,
                            submitted: false,
                            delivered: false,
                            cancel_requested: false,
                        }),
                        cancel_tx,
                        cancel_rx,
                        term: AtomicBool::new(false),
                        local_shell: opts.local_shell.clone(),
                        restoring: opts.restoring,
                        local_cwd: if opts.restoring && host_id == "local" {
                            opts.local_cwd.clone()
                        } else {
                            None
                        },
                    });
                    at.insert(attempt_id.clone(), entry.clone());
                    Self::gc_attempts(&mut at, ATTEMPTS_CAP);
                    mi.insert(key.clone(), attempt_id);
                    (false, entry)
                }
            }
        };
        if path.0 {
            // merged：命中活跃 attempt——快照返回，不重复 spawn
            let e = &path.1;
            let st = e.st.lock().await;
            return Ok(e.snapshot(&st));
        }
        let entry = path.1.clone();
        // created：spawn 尝试任务（merged 不 spawn——任务已在跑）
        let snap = entry.info.clone();
        let weak = self.self_weak.lock().unwrap().clone();
        let this = weak
            .and_then(|w| w.upgrade())
            .ok_or_else(|| Error::Storage("SessionManager 未装配 Arc".into()))?;
        let ctx2 = ctx.clone();
        tokio::spawn(async move {
            this.run_attempt(entry, ctx2).await;
        });
        Ok(snap)
    }

    /// 取消落点结算：inner 被 drop 时若已过 sessions.insert 点（pending_sid 在案），
    /// 关闭幽灵会话再结算 Cancelled（H2——否则 handle/channel/pump 全泄漏，内存表出
    /// Connected 幽灵，违背契约序列 1「无 session 遗留」）。关闭失败 → CancelCloseFailed
    /// （会话保留=恢复入口）。返回 true=终态已在此结算（调用方跳过常规结算）。
    pub(crate) async fn settle_cancel_with_ghost(
        self: &Arc<Self>,
        entry: &Arc<AttemptEntry>,
        ctx: &Actor,
        attempt_id: &str,
    ) -> bool {
        let ghost = entry.st.lock().await.pending_sid.take();
        let Some(gsid) = ghost else {
            return false;
        };
        match self.close_session(ctx, gsid.clone()).await {
            Ok(()) => {}
            Err(e) => {
                let payload = e.payload();
                let mut st = entry.st.lock().await;
                st.session_id = Some(gsid.clone());
                st.error = Some(payload.clone());
                entry.settle(&mut st, AttemptPhase::CancelCloseFailed);
                drop(st);
                emit_conn(
                    &self.center,
                    attempt_id,
                    AttemptPhase::CancelCloseFailed,
                    Some(&gsid),
                    Some(&payload),
                );
                return true;
            }
        }
        false
    }

    /// 合并索引按键比较移除（M3：终态清理不得误删指向其他 attempt 的条目——
    /// 并发下 merge_index 可能已被更新的 attempt 覆盖）。
    pub(crate) fn merge_remove(&self, host_id: &HostId, domain: &str, attempt_id: &str) {
        let mut mi = self.merge_index.lock().unwrap();
        if mi
            .get(&(host_id.clone(), domain.to_string()))
            .map(String::as_str)
            == Some(attempt_id)
        {
            mi.remove(&(host_id.clone(), domain.to_string()));
        }
        drop(mi);
        self.release_unused_quick_host(host_id);
    }

    pub(crate) fn release_unused_quick_host(&self, host_id: &HostId) {
        if !host_id.starts_with("quick-") {
            return;
        }
        // Quick host IDs can be shared by several tabs or concurrent attempts.
        let attempts = self.attempts.lock().unwrap();
        if attempts
            .values()
            .any(|a| &a.info.host_id == host_id && !a.term.load(AtomicOrdering::Acquire))
        {
            return;
        }
        let sessions = self.sessions.lock().unwrap();
        if !sessions.values().any(|h| &h.host.id == host_id) {
            self.center.quick_hosts.lock().unwrap().remove(host_id);
        }
    }

    /// C1 取消受理与竞态结算（DC1.2/DC1.5；调用方必须持 Arc<Self>——见 begin_connection_on）。
    pub(crate) async fn cancel_connection_on(
        self: &Arc<Self>,
        ctx: &Actor,
        attempt_id: AttemptId,
    ) -> Result<CancelOutcome> {
        let entry = self
            .attempts
            .lock()
            .unwrap()
            .get(&attempt_id)
            .cloned()
            .ok_or(Error::SessionNotFound)?;
        // 跨 Actor 身份域：NotFound 不泄露存在性 + 审计留痕（契约序列 5）
        if entry.info.actor != actor_domain(ctx) {
            return Ok(CancelOutcome::NotFound);
        }
        let mut st = entry.st.lock().await;
        if st.terminal() || st.delivered {
            // 已投递（Ready 后迟到取消，无副作用）或已终态（含 CancelCloseFailed 后重复取消）
            return Ok(CancelOutcome::NotFound);
        }
        if st.cancel_requested {
            // 并发取消：首个受理者拥有结算权（M4——二次 close 会把「已关闭」误报成
            // CancelCloseFailed 的「会话保留」）；后续取消按 NotFound 处理，终态以事件为准
            return Ok(CancelOutcome::NotFound);
        }
        if st.submitted {
            // 已提交未投递窗口：核心立即关闭该刚创建且从未投递的会话（DC1.2）
            let sid = st.session_id.clone().ok_or(Error::SessionNotFound)?;
            st.cancel_requested = true;
            drop(st);
            entry.cancel_notify();
            #[cfg(test)]
            let close_result = if self.test_hooks.lock().unwrap().force_close_fail {
                Err(Error::Io("test-injected close failure".into()))
            } else {
                self.close_session(ctx, sid.clone()).await
            };
            #[cfg(not(test))]
            let close_result = self.close_session(ctx, sid.clone()).await;
            match close_result {
                Ok(()) => {
                    let mut st = entry.st.lock().await;
                    st.session_id = None;
                    st.error = None;
                    entry.settle(&mut st, AttemptPhase::Cancelled);
                    drop(st);
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::Cancelled,
                        None,
                        None,
                    );
                    Ok(CancelOutcome::AlreadyReady { session_id: sid })
                }
                Err(e) => {
                    let payload = e.payload();
                    let mut st = entry.st.lock().await;
                    st.error = Some(payload.clone());
                    entry.settle(&mut st, AttemptPhase::CancelCloseFailed);
                    drop(st);
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::CancelCloseFailed,
                        Some(&sid),
                        Some(&payload),
                    );
                    Ok(CancelOutcome::CancelCloseFailed { session_id: sid })
                }
            }
        } else {
            // 提交前受理：置标志 + 作废门/审批卡（终态由 attempt 任务结算）
            st.cancel_requested = true;
            drop(st);
            entry.cancel_notify();
            // 作废该 attempt 的 TOFU/2FA 待决卡：移除待决表（UI 查询面不再返回死卡，
            // M1——hk_pending 不清会残留幽灵卡，decide 得 InvalidInput）+ 以拒绝结算门
            // （gate 收到 false/发送端丢弃走取消臂，attempt 终态由任务统一结算）
            let hk_ids: Vec<String> = {
                self.center
                    .hk_pending
                    .lock()
                    .unwrap()
                    .values()
                    .filter(|p| p.attempt_id.as_deref() == Some(&attempt_id))
                    .map(|p| p.id.clone())
                    .collect()
            };
            for id in hk_ids {
                self.center.hk_pending.lock().unwrap().remove(&id);
                if let Some(tx) = self.center.hk_decisions.lock().unwrap().remove(&id) {
                    let _ = tx.send(false);
                }
            }
            let ap_ids: Vec<String> = {
                self.center
                    .ap_pending
                    .lock()
                    .unwrap()
                    .values()
                    .filter(|(p, _)| p.attempt_id.as_deref() == Some(&attempt_id))
                    .map(|(p, _)| p.id.clone())
                    .collect()
            };
            for id in ap_ids {
                if let Some((_, tx)) = self.center.ap_pending.lock().unwrap().remove(&id) {
                    let _ = tx.send(String::new());
                }
            }
            // 作废该 attempt 的建连审批卡（复用 T44 voided 留痕先例）
            Ok(CancelOutcome::Cancelled)
        }
    }

    /// C1 attempt 任务体：跑建连、结算提交点竞态窗口与终态（契约序列 1-6）。
    pub(crate) async fn run_attempt(self: Arc<Self>, entry: Arc<AttemptEntry>, ctx: Actor) {
        let attempt_id = entry.info.attempt_id.clone();
        let host_id = entry.info.host_id.clone();
        let domain = entry.info.actor.clone();
        let req = CreateSessionReq {
            host_id: host_id.clone(),
        };
        // 取消兜底：非门 await 阶段（TCP/认证中）受理的取消经 select 即时结算——
        // drop inner 前门卡已由受理路径作废（hk/ap/审批结算），无表残留
        let r = tokio::select! {
            r = self.create_session_inner(&ctx, req, Some(&entry)) => r,
            _ = wait_cancelled(entry.cancel_rx.clone()) => Err(Error::Cancelled),
        };
        let mut st = entry.st.lock().await;
        if st.terminal() {
            // 取消受理路径已在窗口内结算终态（cancel_connection_on 持锁先到）
            drop(st);
            self.merge_remove(&host_id, &domain, &attempt_id);
            return;
        }
        match r {
            Ok(sid) => {
                // 提交点：create_session_inner 返回 Ok 即「已提交」——会话行已存在，
                // 状态从此刻携带 session_id（窗口取消依赖它定位待关闭会话）。
                st.pending_sid = None; // 提交点后幽灵清扫让位于 session_id 口径
                st.session_id = Some(sid.clone());
                st.submitted = true;
                if st.cancel_requested {
                    // 已提交未投递窗口：核心立即关闭刚创建且从未投递的会话
                    drop(st);
                    if let Err(e) = self.close_session(&ctx, sid.clone()).await {
                        // 关闭失败：CancelCloseFailed（会话保留=恢复入口），终态事件为准
                        let payload = e.payload();
                        let mut st = entry.st.lock().await;
                        st.session_id = Some(sid.clone());
                        st.error = Some(payload.clone());
                        entry.settle(&mut st, AttemptPhase::CancelCloseFailed);
                        drop(st);
                        emit_conn(
                            &self.center,
                            &attempt_id,
                            AttemptPhase::CancelCloseFailed,
                            Some(&sid),
                            Some(&payload),
                        );
                        self.merge_remove(&host_id, &domain, &attempt_id);
                        return;
                    }
                    let mut st = entry.st.lock().await;
                    st.session_id = None;
                    entry.settle(&mut st, AttemptPhase::Cancelled);
                    drop(st);
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::Cancelled,
                        None,
                        None,
                    );
                } else {
                    drop(st);
                    // 测试钩子：停在「已提交未投递」窗口，供 cancel_connection 驱动
                    // AlreadyReady/CancelCloseFailed 竞态（契约序列 2/3）
                    #[cfg(test)]
                    {
                        let (arrived, pause) = {
                            let h = self.test_hooks.lock().unwrap();
                            (h.arrived_after_submit.clone(), h.pause_after_submit.clone())
                        };
                        if let (Some(a), Some(p)) = (arrived, pause) {
                            a.notify_one();
                            p.notified().await;
                        }
                    }
                    let mut st = entry.st.lock().await;
                    if st.terminal() || st.cancel_requested {
                        // H1：取消已受理（窗口 close 进行中或已结算）——投递权让渡，
                        // 此处发出 Ready 会把已投递会话再被取消路径关闭、终态遭改写
                        drop(st);
                        self.merge_remove(&host_id, &domain, &attempt_id);
                        return;
                    }
                    // 投递点：Ready 事件广播即「已投递」；此后取消一律 NotFound
                    st.delivered = true;
                    st.session_id = Some(sid.clone());
                    entry.settle(&mut st, AttemptPhase::Ready);
                    drop(st);
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::Ready,
                        Some(&sid),
                        None,
                    );
                }
            }
            Err(e) => {
                let cancelled = st.cancel_requested || matches!(e, Error::Cancelled);
                drop(st);
                if cancelled {
                    // H2：inner 被 drop 时若已过 insert 点，先关幽灵会话（可能改判 CCF）
                    if self
                        .settle_cancel_with_ghost(&entry, &ctx, &attempt_id)
                        .await
                    {
                        self.merge_remove(&host_id, &domain, &attempt_id);
                        return;
                    }
                    let mut st = entry.st.lock().await;
                    if st.terminal() {
                        drop(st);
                        self.merge_remove(&host_id, &domain, &attempt_id);
                        return;
                    }
                    st.session_id = None;
                    st.error = None;
                    entry.settle(&mut st, AttemptPhase::Cancelled);
                    drop(st);
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::Cancelled,
                        None,
                        None,
                    );
                } else {
                    // N2：inner 失败（write/record_session Err）时若已过 insert 点，
                    // 半会话同样不留（attempt 路径；v1 直调同面缺陷另行登记）
                    let half = entry.st.lock().await.pending_sid.take();
                    if let Some(hsid) = half {
                        let _ = self.close_session(&ctx, hsid).await;
                    }
                    let payload = e.payload();
                    let mut st = entry.st.lock().await;
                    if st.terminal() {
                        drop(st);
                        self.merge_remove(&host_id, &domain, &attempt_id);
                        return;
                    }
                    st.session_id = None;
                    st.error = Some(payload.clone());
                    entry.settle(&mut st, AttemptPhase::Failed);
                    drop(st);
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::Failed,
                        None,
                        Some(&payload),
                    );
                }
            }
        }
        self.merge_remove(&host_id, &domain, &attempt_id);
    }

    /// 转发的人类可读描述（审批卡命令串与审计载荷同源；free fn 供 trait impl 与未来调用方共用）
    pub fn forward_desc(spec: &ForwardSpec) -> String {
        match spec {
            ForwardSpec::Local {
                listen_addr,
                listen_port,
                target_host,
                target_port,
            } => format!("端口转发 -L {listen_addr}:{listen_port} → {target_host}:{target_port}"),
            ForwardSpec::Remote {
                listen_addr,
                listen_port,
                target_host,
                target_port,
            } => format!(
                "端口转发 -R 远端 {listen_addr}:{listen_port} → 本地 {target_host}:{target_port}"
            ),
            ForwardSpec::Dynamic {
                listen_addr,
                listen_port,
            } => format!("端口转发 -D SOCKS5 {listen_addr}:{listen_port}"),
        }
    }

    /// 无头入口登记（KI-071）：进程内没有能裁决主机指纹确认的人类时置 false。
    pub fn set_human_observer(&self, present: bool) {
        self.center
            .human_observer
            .store(present, AtomicOrdering::SeqCst);
    }

    /// 创建本地会话用的隐式主机记录。
    pub(crate) fn ensure_local_host(&self) -> Result<Host> {
        // Windows GUI 启动没有 USER（那是 MSYS 约定），系统变量是 USERNAME
        let real_user = || {
            std::env::var("USER")
                .or_else(|_| std::env::var("USERNAME"))
                .unwrap_or_else(|_| "user".into())
        };
        if let Some(h) = self
            .center
            .vault
            .list_hosts()?
            .into_iter()
            .find(|h| h.id == "local")
        {
            // 旧库可能在 USER 未设的环境落了占位名「user」——有真名就自愈一次
            if h.username == "user" {
                let real = real_user();
                if real != "user" {
                    let _ = self.center.vault.upsert_host(&HostDraft {
                        id: Some("local".into()),
                        name: "本机".into(),
                        address: "local".into(),
                        port: Some(0),
                        username: real,
                        auth: AuthDraft::None,
                        tags: vec![],
                        charset: Charset::Utf8,
                        shell_integration: None,
                        jump_host_id: None,
                        startup_command: None,
                    });
                    return self.ensure_local_host();
                }
            }
            return Ok(h);
        }
        let draft = HostDraft {
            id: Some("local".into()),
            name: "本机".into(),
            address: "local".into(),
            port: Some(0),
            username: real_user(),
            auth: AuthDraft::None,
            tags: vec![],
            charset: Charset::Utf8,
            shell_integration: None,
            jump_host_id: None,
            startup_command: None,
        };
        self.center.vault.upsert_host(&draft)?;
        Ok(Host {
            id: "local".into(),
            name: "本机".into(),
            address: "local".into(),
            port: 0,
            username: draft.username,
            auth_type: AuthType::Key,
            identity_id: None,
            tags: vec![],
            fingerprint: None,
            shell_integration: None,
            charset: Charset::Utf8,
            jump_host_id: None,
            startup_command: None,
        })
    }
}

// ---------------------------------------------------------------------------
// C1 建连尝试（R19）：attempt 状态机
// 状态转移仅核心可写；终态（Ready/Failed/Cancelled/CancelCloseFailed）后不再变化。
// 「已提交」= create_session_inner 返回 Ok；「已投递」= Ready 事件已广播（DC1.2
// 交付线性化点：取消与建连的竞态只在已提交未投递窗口内产生自动关闭）。
// ---------------------------------------------------------------------------

/// attempt 可变状态机（单把 tokio 锁内互斥；窗口/清扫的 close 一律先落锁再 await，
/// 锁上不做任何跨 await 操作——结算点重入只经重新 lock）。
#[derive(Debug)]
pub(crate) struct AttemptState {
    pub(crate) phase: AttemptPhase,
    pub(crate) session_id: Option<SessionId>,
    pub(crate) error: Option<ErrorPayload>,
    /// create_session_inner 已返回 Ok（会话已建立、已落库）。
    pub(crate) submitted: bool,
    /// inner 已过 sessions.insert 点但尚未返回（取消 drop inner 时的幽灵清扫依据，H2）。
    pub(crate) pending_sid: Option<SessionId>,
    /// Ready 事件已广播（投递点）。
    pub(crate) delivered: bool,
    /// cancel_connection 已受理（提交前受理路径）。
    pub(crate) cancel_requested: bool,
}

impl AttemptState {
    pub(crate) fn terminal(&self) -> bool {
        self.phase.is_terminal()
    }
}

#[derive(Debug)]
pub(crate) struct AttemptEntry {
    pub(crate) info: AttemptInfo,
    pub(crate) st: tokio::sync::Mutex<AttemptState>,
    /// 取消信号（watch 有记忆：门挂起前发生的取消在挂起后仍可观察到）。
    pub(crate) cancel_tx: tokio::sync::watch::Sender<bool>,
    pub(crate) cancel_rx: tokio::sync::watch::Receiver<bool>,
    /// 终态原子镜像（settle 置位，Release/Acquire 配对）：合并查询在 Std 锁临界区内
    /// 判活不跨 await（M3——tokio Mutex 的 phase 不可在 Std 锁内读）。
    pub(crate) term: AtomicBool,
    /// 本地会话指定 shell（本地终端一等公民轮）：从 opts 带到 create_session_inner。
    /// 合并命中时沿用首个 attempt 的选择（幂等合并语义自然延伸）。
    pub(crate) local_shell: Option<String>,
    pub(crate) restoring: bool,
    pub(crate) local_cwd: Option<String>,
}

impl AttemptEntry {
    pub(crate) fn cancel_notify(&self) {
        let _ = self.cancel_tx.send(true);
    }
    /// 终态结算唯一入口：phase 与 term 原子镜像同锁内写（M3 查询侧判活依据）。
    pub(crate) fn settle(&self, st: &mut AttemptState, phase: AttemptPhase) {
        st.phase = phase;
        self.term
            .store(phase.is_terminal(), AtomicOrdering::Release);
    }
    pub(crate) fn snapshot(&self, st: &AttemptState) -> AttemptInfo {
        AttemptInfo {
            attempt_id: self.info.attempt_id.clone(),
            host_id: self.info.host_id.clone(),
            actor: self.info.actor.clone(),
            phase: st.phase,
            session_id: st.session_id.clone(),
            created_at: self.info.created_at,
            error: st.error.clone(),
        }
    }
}

/// C1 契约测试钩子：暂停/到达信号与强制关闭失败（驱动竞态序列 2/3）。
#[derive(Default)]
pub(crate) struct AttemptTestHooks {
    /// run_attempt 到达「已提交未投递」暂停点后 notify_one。
    pub(crate) arrived_after_submit: Option<Arc<tokio::sync::Notify>>,
    /// run_attempt 在暂停点 await（测试调 cancel 后 notify 放行）。
    pub(crate) pause_after_submit: Option<Arc<tokio::sync::Notify>>,
    /// 窗口关闭强制失败（驱动 CancelCloseFailed 路径）。
    pub(crate) force_close_fail: bool,
    /// v1 幽灵面回归网（R23）：强制 record_session 失败，驱动半会话清扫。
    pub(crate) force_record_fail: bool,
}

/// C1 合并与取消权限的身份域（DC1.5）：Human 单域；Agent 按 client_id。
pub(crate) fn actor_domain(ctx: &Actor) -> String {
    match ctx {
        Actor::Human => "human".to_string(),
    }
}

pub(crate) fn emit_conn(
    center: &ApprovalCenter,
    attempt_id: &str,
    phase: AttemptPhase,
    session_id: Option<&str>,
    error: Option<&ErrorPayload>,
) {
    let _ = center.conn_tx.send(ConnectionEvent {
        attempt_id: attempt_id.to_string(),
        phase,
        session_id: session_id.map(|s| s.to_string()),
        error: error.cloned(),
    });
}

/// ProxyJump（FR-9）：把 host.jump_host_id 链展平成逐跳连接参数。规则：跳板必须
/// 是既有 vault 主机（复用其凭据/TOFU/编辑/审计，无内联凭据）；深度≤3；禁自引用/
/// 环/指向「本机」/引用缺失。返回（逐跳参数，跳板主机 id 列表——后者供审计）。
/// upsert 侧 validate_jump_ref 已把关一遍，这里建连时再验（并发编辑的双保险）。
pub(crate) fn resolve_jump_hops(
    center: &Arc<ApprovalCenter>,
    ctx: &Actor,
    attempt: Option<&Arc<AttemptEntry>>,
    host: &Host,
) -> Result<(Vec<transport_ssh::JumpHop>, Vec<session_api::JumpIdentity>)> {
    let mut hops = Vec::new();
    let mut route = Vec::new();
    let mut visited: Vec<String> = vec![host.id.clone()];
    let mut next = host.jump_host_id.clone();
    while let Some(jid) = next {
        if hops.len() >= 3 {
            return Err(Error::JumpChainInvalid("跳板链超过 3 层上限".into()));
        }
        if visited.iter().any(|v| v == &jid) {
            return Err(Error::JumpChainInvalid(format!("跳板链成环（{jid}）")));
        }
        let h = center
            .vault
            .list_hosts()?
            .into_iter()
            .find(|x| x.id == jid)
            .ok_or_else(|| Error::JumpChainInvalid(format!("跳板主机不存在或已删除（{jid}）")))?;
        if h.id == "local" {
            return Err(Error::JumpChainInvalid("「本机」不能作为跳板机".into()));
        }
        visited.push(h.id.clone());
        let (auth_type, secret) = center.vault.host_secret(&h)?;
        let hop_no = hops.len() + 1;
        let (kc, kbc) = hop_gates(center, ctx, attempt, &h, hop_no);
        hops.push(transport_ssh::JumpHop {
            address: h.address.clone(),
            port: h.port,
            username: h.username.clone(),
            auth_type,
            secret,
            host_key_check: Some(kc),
            kb_prompt_check: Some(kbc),
            label: format!("第{}跳({})", hop_no, h.name),
        });
        next = h.jump_host_id.clone();
        route.push(session_api::JumpIdentity {
            id: h.id,
            address: h.address,
            port: h.port,
            username: h.username,
            auth_type,
            identity_id: h.identity_id,
            fingerprint: h.fingerprint,
            jump_host_id: h.jump_host_id,
        });
    }
    Ok((hops, route))
}

/// ProxyJump：单跳的门对（TOFU + 2FA）。归属信息由 hop Host 带入（卡面显示
/// 跳板自身名称/地址），jump_note 额外标注「第N跳」让用户知道这不是目标主机在问。
pub(crate) fn hop_gates(
    center: &Arc<ApprovalCenter>,
    ctx: &Actor,
    attempt: Option<&Arc<AttemptEntry>>,
    hop_host: &Host,
    hop_no: usize,
) -> (transport_ssh::HostKeyCheck, transport_ssh::KbPromptCheck) {
    let note = Some(format!("第{}跳", hop_no));
    let (c1, h1, x1, a1, n1) = (
        center.clone(),
        hop_host.clone(),
        ctx.clone(),
        attempt.cloned(),
        note.clone(),
    );
    let hk: transport_ssh::HostKeyCheck = Arc::new(move |fp| {
        let (center, host, ctx, attempt, note) =
            (c1.clone(), h1.clone(), x1.clone(), a1.clone(), n1.clone());
        let fp = fp.to_string(); // owned 后再装箱：future 不借入参（HRTB 约束）
        Box::pin(
            async move { host_key_gate(&center, &ctx, &host, &fp, attempt.as_ref(), note).await },
        )
    });
    let (c2, h2, x2, a2, n2) = (
        center.clone(),
        hop_host.clone(),
        ctx.clone(),
        attempt.cloned(),
        note,
    );
    let kb: transport_ssh::KbPromptCheck = Arc::new(move |prompt, echo| {
        let (center, host, ctx, attempt, note) =
            (c2.clone(), h2.clone(), x2.clone(), a2.clone(), n2.clone());
        let prompt = prompt.to_string(); // owned 后再装箱（HRTB 约束，同上）
        Box::pin(async move {
            auth_prompt_gate(&center, &ctx, &host, &prompt, echo, attempt.as_ref(), note).await
        })
    });
    (hk, kb)
}

/// TOFU 主机指纹门（路线图⑤）：vault 已信任且一致 → 静默放行；
/// 首连 → 确认弹窗；不一致 → 变更红色告警。人类放行后指纹入库。
/// 拒绝/超时返回 HostKeyRejected（经 russh 透传为 create_session 的错误）。
/// 取消等待臂：watch 有记忆，门挂起前受理的取消在挂起后仍被观察到（C1）。
pub(crate) async fn wait_cancelled(mut rx: tokio::sync::watch::Receiver<bool>) {
    while !*rx.borrow_and_update() {
        if rx.changed().await.is_err() {
            return;
        }
    }
}

pub(crate) async fn host_key_gate(
    center: &Arc<ApprovalCenter>,
    _ctx: &Actor,
    host: &Host,
    fp: &str,
    attempt: Option<&Arc<AttemptEntry>>,
    jump_note: Option<String>,
) -> Result<bool> {
    // C1：门挂起前已受理取消 → 直接以取消结束（不新挂 pending 卡）
    if let Some(a) = attempt {
        if *a.cancel_rx.borrow() {
            return Err(Error::Cancelled);
        }
    }
    // 十七轮：快速连接主机的信任读内存注册表（vault 无行，直查会误报存储错误）
    let stored = match center.quick_hosts.lock().unwrap().get(&host.id) {
        Some(qh) => qh.fingerprint.lock().unwrap().clone(),
        None => center.vault.host_fingerprint(&host.id)?,
    };
    if stored.as_deref() == Some(fp) {
        return Ok(true);
    }
    // KI-071：无头进程（`tinyssh serve/agent`）没有任何消费者裁决指纹卡——
    // 挂 pending 只能等满 DEFAULT_APPROVAL_TIMEOUT 再报「确认超时」，把一次
    // 明确的「未信任」拖成 120s 卡顿。这里立刻失败并带上指纹，让用户在 GUI
    // 里核对信任（GUI 默认有人在看，行为不变）。
    if !center.human_observer.load(AtomicOrdering::SeqCst) {
        let issue_desc = if stored.is_some() {
            "已变更且无人可确认"
        } else {
            "尚未信任且无人可确认"
        };
        return Err(Error::HostKeyRejected(format!(
            "主机「{}」({}) 的主机指纹{issue_desc}（当前进程为无头模式）；\
             请先在 GUI 中连接并确认该主机，指纹：{fp}",
            host.name, host.address
        )));
    }
    let issue = if stored.is_some() {
        HostKeyIssue::Changed
    } else {
        HostKeyIssue::FirstSeen
    };
    let item = PendingHostKey {
        id: format!("hk-{}", uuid::Uuid::new_v4()),
        host_id: host.id.clone(),
        host_name: host.name.clone(),
        address: host.address.clone(),
        port: host.port,
        issue,
        fingerprint: fp.to_string(),
        previous_fingerprint: stored,
        created_at: chrono::Utc::now(),
        attempt_id: attempt.map(|a| a.info.attempt_id.clone()),
        jump_note,
    };
    let (tx, rx) = oneshot::channel();
    center
        .hk_decisions
        .lock()
        .unwrap()
        .insert(item.id.clone(), tx);
    center
        .hk_pending
        .lock()
        .unwrap()
        .insert(item.id.clone(), item.clone());
    let _ = center.hk_tx.send(item.clone());
    if let Some(a) = attempt {
        let mut st = a.st.lock().await;
        if !st.terminal() {
            st.phase = AttemptPhase::TrustRequired;
            emit_conn(
                center,
                &a.info.attempt_id,
                AttemptPhase::TrustRequired,
                None,
                None,
            );
        }
    }
    let wait = tokio::time::timeout(DEFAULT_APPROVAL_TIMEOUT, rx);
    tokio::pin!(wait);
    let decided = tokio::select! {
        r = &mut wait => match r {
            Ok(Ok(true)) => Some(true),
            Ok(Ok(false)) => Some(false),
            Ok(Err(_)) => Some(false),
            Err(_) => None, // 超时
        },
        _ = async { match attempt { Some(a) => wait_cancelled(a.cancel_rx.clone()).await, None => std::future::pending().await } } => {
            // 取消受理：以「拒绝」结算决策通道（decide 路径自清 pending 表；
            // 任务侧按 cancel_requested 识别为取消而非失败）
            Some(false)
        }
    };
    match decided {
        Some(true) => {
            // 十七轮：快速连接的信任只进内存注册表（重启即忘，不落 vault）
            let quick_done = {
                let mut reg = center.quick_hosts.lock().unwrap();
                match reg.get_mut(&host.id) {
                    Some(qh) => {
                        *qh.fingerprint.lock().unwrap() = Some(fp.to_string());
                        true
                    }
                    None => false,
                }
            };
            if !quick_done {
                center.vault.set_host_fingerprint(&host.id, fp)?;
            }
            if let Some(a) = attempt {
                let mut st = a.st.lock().await;
                if !st.terminal() {
                    st.phase = AttemptPhase::Authenticating;
                    emit_conn(
                        center,
                        &a.info.attempt_id,
                        AttemptPhase::Authenticating,
                        None,
                        None,
                    );
                }
            }
            Ok(true)
        }
        Some(false) => Err(Error::HostKeyRejected("用户拒绝连接".into())),
        None => {
            center.hk_pending.lock().unwrap().remove(&item.id);
            // decisions 的 oneshot 一并回收（审计 R13）：只删 pending 会让 sender
            // 滞留到进程结束（auth_prompt 门超时臂两表都删，此处原口径不一致）
            center.hk_decisions.lock().unwrap().remove(&item.id);
            if let Some(_a) = attempt {}
            Err(Error::HostKeyRejected("确认超时".into()))
        }
    }
}

/// 2FA 人工应答门（路线图⑩）：keyboard-interactive 非密码类提示挂起等人类。
/// 应答串经 oneshot 送回 transport；取消/超时返回 None（transport 侧终止认证）。
pub(crate) async fn auth_prompt_gate(
    center: &Arc<ApprovalCenter>,
    _ctx: &Actor,
    host: &Host,
    prompt: &str,
    echo: bool,
    attempt: Option<&Arc<AttemptEntry>>,
    jump_note: Option<String>,
) -> Result<Option<String>> {
    if let Some(a) = attempt {
        if *a.cancel_rx.borrow() {
            return Err(Error::Cancelled);
        }
    }
    let item = PendingAuthPrompt {
        id: format!("ap-{}", uuid::Uuid::new_v4()),
        host_id: host.id.clone(),
        host_name: host.name.clone(),
        name: String::new(),
        instructions: String::new(),
        prompt: prompt.to_string(),
        echo,
        created_at: chrono::Utc::now(),
        attempt_id: attempt.map(|a| a.info.attempt_id.clone()),
        jump_note,
    };
    let (tx, rx) = oneshot::channel();
    center
        .ap_pending
        .lock()
        .unwrap()
        .insert(item.id.clone(), (item.clone(), tx));
    let _ = center.ap_tx.send(item.clone());
    if let Some(a) = attempt {
        let mut st = a.st.lock().await;
        if !st.terminal() {
            st.phase = AttemptPhase::ChallengeRequired;
            emit_conn(
                center,
                &a.info.attempt_id,
                AttemptPhase::ChallengeRequired,
                None,
                None,
            );
        }
    }
    let wait = tokio::time::timeout(DEFAULT_APPROVAL_TIMEOUT, rx);
    tokio::pin!(wait);
    let answered = tokio::select! {
        r = &mut wait => match r {
            Ok(Ok(answer)) => Some(Some(answer)),
            // 取消（空应答通道关闭）/ 待决项消失
            Ok(Err(_)) => Some(None),
            Err(_) => None, // 超时
        },
        _ = async { match attempt { Some(a) => wait_cancelled(a.cancel_rx.clone()).await, None => std::future::pending().await } } => {
            // 取消受理：空应答结算（transport 侧终止认证）
            Some(None)
        }
    };
    match answered {
        Some(Some(answer)) => {
            if answer.is_empty() {
                Ok(None)
            } else {
                Ok(Some(answer))
            }
        }
        Some(None) => {
            if let Some(a) = attempt {
                if *a.cancel_rx.borrow() {
                    return Err(Error::Cancelled);
                }
            }
            Ok(None)
        }
        None => {
            center.ap_pending.lock().unwrap().remove(&item.id);
            if let Some(_a) = attempt {}
            Ok(None)
        }
    }
}

pub(crate) fn spawn_pump(h: Arc<SessionHandle>, rx: tokio::sync::broadcast::Receiver<Vec<u8>>) {
    // 泵代际：本泵持有 spawn 时刻的号。手动重连（以及任何未来再拉泵的路径）
    // 都会经 spawn_pump 递增代际——旧泵从重连等长 await 醒来后发现代际已换，
    // 立即退出，不得再订阅/喂屏（双泵双写屏），更不得把健康会话判死。
    let my_gen = h.pump_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    tokio::spawn(async move {
        // 会话级流式解码器（GBK）：多字节序列可跨 chunk 切开，须全程同一实例；
        // 解码后屏态与订阅广播只见 UTF-8（GBK 尾字节撞 ASCII，裸喂会腐蚀屏态）
        let mut decoder = charset::CharsetDecoder::new(h.host.charset);
        // 持久通道直接写入核心，泵只监测存活。丢弃原始字节订阅，避免拷贝和重复解析。
        let mut rx = (!h.channel.is_persistent()).then_some(rx);
        let mut reinject = false;
        loop {
            // 直连重注入会等待首个提示符，只有这个泵能把它送到 screen。
            // 在同一个任务里同时推进读取与注入。断开后取消本轮等待，防止旧任务改写状态。
            let injection = h.reinject_integration();
            tokio::pin!(injection);
            loop {
                let recv = async {
                    match &mut rx {
                        Some(receiver) => receiver.recv().await,
                        None => std::future::pending().await,
                    }
                };
                let read = tokio::time::timeout(std::time::Duration::from_millis(500), recv);
                let received = if reinject {
                    tokio::select! {
                        _ = &mut injection => {
                            reinject = false;
                            continue;
                        }
                        result = read => result,
                    }
                } else {
                    read.await
                };
                if h.pump_gen.load(std::sync::atomic::Ordering::SeqCst) != my_gen {
                    return;
                }
                match received {
                    Ok(Ok(data)) => {
                        let data = decoder.feed(&data);
                        // 线性化点内部完成 seq/重放环/订阅广播（C10）
                        h.feed_output(&data).await;
                        // 十八轮：会话日志 tap——解码后 UTF-8 追加（后台输出不漏）
                        let text = String::from_utf8_lossy(&data);
                        h.log_append(&text);
                        // P2-b：输出触发器 tap（同点同字符集语义；引擎自持滚动行缓冲）
                        triggers::on_output(&h.center, &h, &text);
                    }
                    Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                        let _ = h.output_tx.send(OutputEvent::Resync { sid: h.id.clone() });
                    }
                    Ok(Err(broadcast::error::RecvError::Closed)) => {
                        // 通路关闭：冲刷悬空的半个多字节序列（尾字节永远不到 → U+FFFD 落屏）
                        let tail = decoder.flush();
                        if !tail.is_empty() {
                            h.feed_output(&tail).await;
                        }
                        break;
                    }
                    Err(_timeout) => {
                        // 静默期兜底：Windows 重绘尾窗等不到 B（如 exit 后无下一提示符）
                        // → 到龄收口并通知，exec 不必干等到超时
                        h.screen
                            .lock()
                            .await
                            .flush_stale_capture(std::time::Duration::from_millis(300));
                        h.log_flush();
                        // 沿用注入期间的就绪窗口，避免旧通道的死亡状态造成重连循环。
                        if !reinject && !h.channel.is_alive().await {
                            break;
                        }
                    }
                }
            }
            // 通路关闭：本地 = 进程退出；SSH = 断线 → 重连 + 重确认
            if h.kind != "ssh" {
                *h.state.lock().await = SessionState::Disconnected;
                h.note_transition("本地 shell 退出（Disconnected）").await;
                h.emit_state(
                    SessionState::Disconnected,
                    None,
                    None,
                    Some("本地 shell 已退出".into()),
                )
                .await;
                return;
            }
            h.on_transport_reconnect().await;
            // Closed 与 Disconnected 同为终态出口：close_session 只置 Closed 不
            // 停泵，此处若放行 Closed，下方 reinject 会把状态改写回 Reconfirming
            // （P0 修复前）——已从会话表移除的会话下一轮 tick 被真实重连「复活」，
            // 留下带活连接的僵尸会话与永久任务。
            if matches!(
                *h.state.lock().await,
                SessionState::Disconnected | SessionState::Closed
            ) {
                return;
            }
            // 代际守卫：on_transport_reconnect 置 Disconnected 后有 note/emit 的
            // await 空窗，手动重连可趁隙拉起新泵（代际+1）。此泵若继续跑，旧
            // 订阅还在——双泵双写屏；后续它迟到的 is_alive=false 还会把健康
            // 会话重新打进重连（假断线）。
            if h.pump_gen.load(std::sync::atomic::Ordering::SeqCst) != my_gen {
                return;
            }
            // 先订阅新通道、再注入集成：远端回显与首个标记提示符不得落入
            // 无订阅者窗口（broadcast 无接收者即丢——并发回归中标记迟到 10s 的根因）
            if rx.is_some() {
                rx = Some(h.channel.subscribe_output());
                reinject = true;
            } else {
                h.reinject_integration().await;
            }
            // 外层循环：以新订阅继续泵
        }
    });
}

/// tmux 面板输出泵：transport 原始字节 → 字符集解码 → PaneMux 分发（单订阅者与
/// 积压）。与主泵刻意不同构：无屏幕写入、无重放环、无检查点、无代际闸——
/// 面板是纯流视图，死即死（Lagged=帧丢失终端状态不可信，同样判死）。死亡分流：
/// 用户结束（exited）→ 摘除本格与愿望清单条目；掉线 → dead 条目保留（快照
/// alive=false，前端蒙灰），重建成功原位换装。
pub(crate) fn spawn_pane_pump(
    h: Arc<SessionHandle>,
    pane: Arc<crate::handle::TmuxPane>,
    mut rx: tokio::sync::broadcast::Receiver<Vec<u8>>,
) {
    tokio::spawn(async move {
        // 会话级流式解码器（GBK）：与主泵同纪律，须全程同一实例
        let mut decoder = charset::CharsetDecoder::new(h.host.charset);
        loop {
            let mut dead = false;
            match tokio::time::timeout(std::time::Duration::from_millis(500), rx.recv()).await {
                Ok(Ok(data)) => {
                    let data = decoder.feed(&data);
                    if !data.is_empty() {
                        dead = !pane.push_decoded(&data).await;
                    }
                }
                Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => dead = true,
                Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => {
                    // 冲刷悬空的半个多字节序列（尾字节永远不到 → U+FFFD 落格子）
                    let tail = decoder.flush();
                    if !tail.is_empty() {
                        let _ = pane.push_decoded(&tail).await;
                    }
                    dead = true;
                }
                Err(_timeout) => {
                    if !pane.ch.is_alive().await {
                        dead = true;
                    }
                }
            }
            if dead {
                // 只处置仍在册的本格：显式关闭/重建换装后旧泵迟到的死亡不得
                // 误伤同名新格（用户关了又立刻重开同一会话）
                let registered = h
                    .panes
                    .lock()
                    .unwrap()
                    .get(&pane.id)
                    .is_some_and(|p| Arc::ptr_eq(p, &pane));
                if !registered {
                    break;
                }
                if pane.ch.exited() {
                    // 用户在格子里结束（C-b d / exit / 会话被 kill）：摘除本格；
                    // 同名无他格时清单一并摘（前端随 3s 快照对账收格）
                    h.panes.lock().unwrap().remove(&pane.id);
                    let name = pane.name();
                    let still = h.panes.lock().unwrap().values().any(|p| p.is_named(&name));
                    if !still {
                        h.pane_wishlist.lock().unwrap().retain(|n| n != &name);
                    }
                } else {
                    // 掉线死亡：保留 dead 条目（快照 alive=false），重建换装。
                    // Lagged 判死时通道其实还活着——显式关掉，不留孤儿 client
                    pane.dead.store(true, std::sync::atomic::Ordering::SeqCst);
                    let _ = pane.ch.close().await;
                    if h.channel.is_alive().await {
                        h.spawn_pane_rebuild();
                    }
                }
                break;
            }
        }
    });
}
