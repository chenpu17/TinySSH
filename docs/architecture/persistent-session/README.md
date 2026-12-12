# TinySSH Persistent Session · v0.3

> 2026-12-12 | 契约冻结前修订稿（分支 `feat/v2.0`） | 隶属 [TinySSH 2.0 总体蓝图](../v2.0-blueprint.md)（配合 [2.0 流式终端与视觉规范](../../ux/v2.0-stream-console-and-visual.md)）；已吸收第二轮专家复审意见，未实现、未实测，不是发布承诺。

**产品主张：连接可以断开，工作不必因此中断。** TinySSH 首先是免费开源的人类 SSH 客户端。原生持久会话是按主机与登录身份选择的增强能力，而非新的基础依赖。

## 阅读顺序与文档责任

| 文档 | 责任 |
|---|---|
| [PRD](PRD.md) | 用户场景、安装许可、操作和恢复体验、发布范围 |
| [TDD](TDD.md) | 架构、身份、PTY 生命周期、终端恢复候选、部署和安全 |
| [WIRE-SPEC](WIRE-SPEC.md) | 唯一协议规范：复用、帧、身份、续流、流控、控制权及错误 |
| [VALIDATION-PLAN](VALIDATION-PLAN.md) | 测试矩阵、指标、里程碑、资源估算、Go/No-Go |
| [DECISIONS](DECISIONS.md) | 评审处置、设计约束、待实验证实的决策、专家复审问题 |

历史基线：[v0.1 完整评审稿](../persistent-session-design-v0.1.md)，文档保留不改。代码证据统一固定到 main [f2baa97](https://github.com/chenpu17/TinySSH/commit/f2baa97364c478df15087dc1e0b98e22b4301473)，该提交仅新增 v0.1 文档，产品代码基线为 2ef138b。原始提案在 [40bb5ad](https://github.com/chenpu17/TinySSH/blob/40bb5ad8009bd079c4dd3aa2f0aa2d3884ca78b9/docs/architecture/remote-session-daemon.md)，仅用于追溯。

## v0.3 核心变化（相对 v0.2）

- **画面恢复对照组前移**：确认 8 MiB ring 下过夜跑日志等主场景 Gap 是常态而非罕见异常，将 **B 路线（远端轻量化 headless 终端状态）提前纳入 M2 正式对照组**，在 G1 与 A1+A2 同台决断，避免 M3 同时维护多套状态机。
- **握手抗污染**：改为客户端经 stdin 发随机 `handshake_nonce`、远端回显 `magic + nonce`，客户端在有界前缀（≤8 KiB）内对齐，兼容 Debian `.bashrc` / zsh `.zshenv` 的非交互 stdout 输出。
- **高延迟与弱网交互加固**：首版 `INPUT` 即放开有界流水线窗口（并强制顺序 fail-stop）；`STREAM_CREDIT` 改为按排空速率/RTT 自适应并与 `russh` 通道窗口联动；T22 增加弱网 `cat 大文件 → Ctrl-C → 画面停止` 指标。
- **快速重连无缝续写**：`LEASE` 下发仅存内存的一次性 `takeover_token`，允许同客户端实例在旧 bridge 滞留期间原子自我接管（递增 `control_epoch` 并清理僵尸流），仍禁止跨客户端抢占。
- **协议简化与演进契约**：帧长上限收紧至 `65584` 字节；首版去掉 `LIST` 分页；明确优先通过 `caps` 扩展且客户端至少兼容 `N` 与 `N-1` 两个稳定 `major`。
- **移动端前瞻与工期校准**：明确将 **Android 客户端列为第二批**并在 GF 验证协议零桌面假定与切后台静音 credit；纳入 B 路线对照与主干集成体量校准后，研发量级更新为 **49–74 传统工程人天**（M-1～M2 为 27–40 人天，24h/168h 长稳日历时间与 Android 第二批另计）。

## v0.2 既有基线要点

- 远端助手命名为 **tinyssh-sessiond**，与既有 TinySSH SSH 服务端 tinysshd 区分。
- 每个安全上下文默认一条无 PTY SSH exec Bridge，原生复用多个持久会话；保留未来增加 Bridge 的隔离能力。
- 独立 Stream 流控、消费 ACK、持久化水位、缓存回收，明确各自语义。
- 白名单环境，连接绑定的认证 Socket 单独处理；首版不新增 Agent Forwarding。
- 助手按需取得、签名验证、缓存和离线导入；远端不要求访问互联网。

## 进入研发的条件

本目录记录维护者接受的方案方向及待冻结参数，不能代替专家对协议细节的复审。先完成 M-1 契约评审，随后 M0–M2 独立实验；G1 前不大规模修改现有 SessionManager/UI。G1 未证明实际收益或正确性不足则停止、限制范围或重新评估。G2 前不得向用户宣称已经达到比 tmux 更好的体验。

已有 #74/#75/#76/#77/#82 继续推进，本专项不替换其修复范围。

## 参考入口

- [OpenSSH sshd_config — MaxSessions](https://man.openbsd.org/sshd_config#MaxSessions)
- [RFC 4254 — SSH Connection Protocol](https://www.rfc-editor.org/rfc/rfc4254)
- [TinySSH SSH server](https://tinyssh.org/) / [Debian tinysshd](https://packages.debian.org/stable/tinysshd)
- [systemd logind.conf](https://www.freedesktop.org/software/systemd/man/latest/logind.conf.html#KillUserProcesses=)
- [tmux](https://github.com/tmux/tmux)、[dtach](https://dtach.sourceforge.net/)、[Mosh](https://mosh.org/)、[Eternal Terminal](https://eternalterminal.dev/)：仅技术对照，若引入代码或依赖需单独进行许可证和供应链评审。
