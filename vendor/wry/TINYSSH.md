# wry 0.57.0（TinySSH 本地副本）

这是 [wry](https://github.com/tauri-apps/wry) `0.57.0` 的完整副本，只改了
`src/android/main_pipe.rs` 一个文件，修复 KI-129：

- Android 主线程管道 `CHANNEL` 由 `bounded(8)` 改为 `unbounded()`；
- 唤醒管道 `MAIN_PIPE` 的写端设为 `O_NONBLOCK`。

原实现里主线程在 `android_setup`（`onCreate`）与 `onWebviewDestroy` 里也向管道
阻塞式发送，而管道只能由主线程自己 drain。导航形态切换触发 Activity 重建时，
若有 8 条以上消息（流式终端输出会被不断 eval）积压，主线程就卡在等自己取件上
——整屏纯黑、窗口拿不到焦点，随后 ANR。

补丁以 `ki-129-main-pipe.patch` 单独留档，可对 0.57.0 原包 `patch -p1` 复现。

**升级流程**：tauri 升级带动 wry 升级时，先把新版 wry 源码复制到本目录（保留
`Cargo.toml`、`src/`、LICENSE 等），再 `patch -p1 < ki-129-main-pipe.patch` 重打；
若新版已改过 `main_pipe.rs`，需要按新版落点手工重做这两处改动。升级后按
KI-129 的验证方式（模拟器上持续输出时反复切换手势↔三键导航）回归。
