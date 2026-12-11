# 从其他 SSH 客户端迁移

TinySSH 使用标准 OpenSSH 密钥与 `~/.ssh/config`，不引入私有格式。下面按常见来源说明能直接带走什么、需要手动做什么。

## 从 OpenSSH 命令行 / `~/.ssh/config`

1. 打开欢迎页或主机栏的「从 ~/.ssh/config 导入」；
2. 在预览里确认每条主机的地址、端口、用户名、认证方式与跳板；
3. 选择要导入的条目与冲突策略，确认后写入主机库。

当前版本的边界：

- 支持常见的 `Host`、`HostName`、`User`、`Port`、`IdentityFile` 等字段；
- `ProxyJump`、`ProxyCommand`、`Include`、`CertificateFile` 等会被标记为阻断或部分支持，不会静默降级，也不会执行其中的命令；
- 跳板主机可以在添加/编辑主机时手动选择已有主机；
- 导入不会覆盖已有凭据或已信任的主机指纹。

没有配置文件时，也可以在快速连接里直接粘贴 `ssh user@host -p 2222`、`ssh://user@host:2222` 这类命令，解析成表单后连接（一次性，不保存主机）。

## 从 XShell / SecureCRT / Termius / PuTTY 等

这些客户端通常使用私有会话数据库，TinySSH 不直接读取。可迁移的部分是标准化的：

- **密钥**：把 OpenSSH 格式的私钥导入设置 → 凭据；PuTTY 的 `.ppk` 需要先转换（例如 PuTTYgen 导出 OpenSSH 格式）；
- **主机**：按地址、端口、用户名、认证方式手动添加，或整理成 `~/.ssh/config` 后用导入功能；
- **跳板**：在主机编辑里选择已有主机作为跳板；
- **端口转发**：连接后在「工具 → 端口转发」中重新配置；
- **会话日志/滚回**：私有格式不导入。

## 设置与数据的本机备份

桌面端可以直接在「设置 → 数据与备份」一键创建运行中的一致性快照（落在应用数据目录的 `backups/`）；也可以用 CLI 在应用退出后备份与恢复：

```bash
tinyssh vault backup tinyssh-backup.db      # 拒绝覆盖已存在的文件
tinyssh vault restore tinyssh-backup.db     # 来源版本不得高于本程序；覆盖前自动留 .pre-restore.bak
tinyssh vault version                        # 只读查看库 schema 版本
```

vault 内部使用独占锁与 SQLite 一致性快照；恢复前会保留安全副本。库不在默认路径时用全局 `--db <路径>` 指定。跨设备迁移与 GUI 内恢复仍在完善中（见 [#80](https://github.com/chenpu17/TinySSH/issues/80)）。

**跨设备注意**：凭据由本机钥匙串 / DPAPI / Android Keystore 保护的密钥加密，不能把平台主密钥直接复制到另一台设备。当前版本不提供跨设备凭据迁移包；换机时请在新设备上重新导入密钥并录入口令。主机与设置可以手动重建，或等待后续的迁移包能力。

## tmux 工作流

如果你原来就用 tmux：

- TinySSH 可以接入服务器上已存在的 tmux 会话，不会强制新建；
- 「恢复现场」会尽量接回原来的 tmux 绑定，并把标签/分屏结构恢复成上次的样子；
- 如果 tmux 会话本身已结束，远端进程不会复活，只能新开 shell；
- 移动端 v1 聚焦 SSH + tmux，主机需要手动添加。

## Android

移动端 v1 覆盖 SSH + tmux，暂不提供 `~/.ssh/config` 导入与 SFTP；同一账号下的主机不会自动同步。换机时请手动添加主机并重新导入密钥。

## 仍然卡住？

先看 [FAQ](faq.md) 与 [已知问题](known-issues.md)；仍然无法解决时，用 issue 模板反馈，并附上脱敏后的版本、平台与复现步骤。安全漏洞请走私密安全公告，不要公开细节。
