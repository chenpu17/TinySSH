# TinySSH Persistent Session · v0.2

> 2026-12-11 | 专家复审稿 / 契约冻结候选 | 未实现、未实测，不是发布承诺。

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

## v0.2 核心变化

- 远端助手更名为 **tinyssh-sessiond**，与既有 TinySSH SSH 服务端 tinysshd 区分。
- 每个安全上下文默认一条无 PTY SSH exec Bridge，原生复用多个持久会话；保留未来增加 Bridge 的隔离能力。
- 确认旧 ScreenCheckpoint 不足以作为可信冷恢复基线，A0 热续流、A1 本地增强状态/日志、A2 远端模式跟踪、B 远端完整状态模型分别验证。
- 独立 Stream 流控、消费 ACK、持久化水位、缓存回收，明确各自语义。
- 白名单环境，连接绑定的认证 Socket 单独处理；首版不新增 Agent Forwarding。
- 助手按需取得、签名验证、缓存和离线导入；远端不要求访问互联网。
- 研发量级调整为 35–57 传统工程人天（受限 Beta、候选范围）；24h/168h 长稳按日历时间另计。

## 进入研发的条件

本目录记录维护者接受的方案方向及待冻结参数，不能代替专家对协议细节的复审。先完成 M-1 契约评审，随后 M0–M2 独立实验；G1 前不大规模修改现有 SessionManager/UI。G1 未证明实际收益或正确性不足则停止、限制范围或重新评估。G2 前不得向用户宣称已经达到比 tmux 更好的体验。

已有 #74/#75/#76/#77/#82 继续推进，本专项不替换其修复范围。

## 参考入口

- [OpenSSH sshd_config — MaxSessions](https://man.openbsd.org/sshd_config#MaxSessions)
- [RFC 4254 — SSH Connection Protocol](https://www.rfc-editor.org/rfc/rfc4254)
- [TinySSH SSH server](https://tinyssh.org/) / [Debian tinysshd](https://packages.debian.org/stable/tinysshd)
- [systemd logind.conf](https://www.freedesktop.org/software/systemd/man/latest/logind.conf.html#KillUserProcesses=)
- [tmux](https://github.com/tmux/tmux)、[dtach](https://dtach.sourceforge.net/)、[Mosh](https://mosh.org/)、[Eternal Terminal](https://eternalterminal.dev/)：仅技术对照，若引入代码或依赖需单独进行许可证和供应链评审。
