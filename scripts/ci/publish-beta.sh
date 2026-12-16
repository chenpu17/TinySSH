#!/usr/bin/env bash
# 只发布本次构建的 Beta。上传中断时保留草稿，绝不覆盖已发布的版本。
set -euo pipefail
ver=$(node -p 'require("./ui/package.json").version')
[[ $ver =~ ^2\.0\.0-(beta|rc)\.([1-9][0-9]{0,2})$ ]]
channel=${BASH_REMATCH[1]}
number=${BASH_REMATCH[2]}
label=Beta
if [[ "$channel" == rc ]]; then label=RC; fi
[[ $BETA_TAG == "v$ver" && $GITHUB_REF == refs/heads/feat/v2.0 ]]
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
cd rel
assets=(
  "TinySSH_${ver}_windows_x64_portable.exe"
  "tinyssh-cli_${ver}_windows_x64.exe"
  "TinySSH_${ver}_linux_amd64.deb"
  "TinySSH_${ver}_linux_amd64.tar.gz"
)
android_row=""
android_note=""
if [[ "$channel" == beta && "$number" -lt 5 ]]; then
  assets+=("TinySSH_${ver}_android_arm64.apk")
  android_row="| Android arm64 | \`TinySSH_${ver}_android_arm64.apk\` |"
  android_note="- Android APK 使用原应用 ID 和发布签名，安装会覆盖现有版本。降级可能需要卸载并清除数据，建议使用测试设备。"
fi
for arch in arm64 x86_64; do
  assets+=("TinySSH_${ver}_macos_${arch}.app.zip" "TinySSH_${ver}_macos_${arch}.dmg"
    "tinyssh-cli_${ver}_macos_${arch}.tar.gz")
done
for arch in x86_64 aarch64; do
  tool="tinyssh-sessiond_${ver}_linux_${arch}_musl"
  assets+=("$tool" "$tool.manifest.json" "$tool.manifest.json.sig")
done
for file in "${assets[@]}"; do
  [[ -s "$file" ]] || { echo "Missing $file" >&2; exit 1; }
done
sha256sum "${assets[@]}" > SHA256SUMS.txt
assets+=(SHA256SUMS.txt)
title="TinySSH 2.0 $label $number"
cat > notes.md <<EOF
**这是面向试用和反馈的预发布版。** 建议先备份主机、凭据和工作区数据。Beta 不通过稳定版自动更新分发，请手动下载。
EOF
if [[ "$channel" == rc || "$number" -ge 8 ]]; then
  cat >> notes.md <<EOF

### $label $number · 桌面候选

- 桌面客户端使用 TinySSH Beta 标识和独立测试库。请退出旧测试版后再打开，正式版仍可独立运行。
- 按主机浏览时可以选择普通连接或检查持久会话助手。仅在你确认后安装。
- 流式视图可检索最近的命令与输出，筛选失败回合。测试版数据不会自动写回正式库。
- 仅提供桌面客户端和两架构 Linux 助手。请使用同一版本的离线包和签名。
EOF
elif [[ "$number" == 2 ]]; then
  cat >> notes.md <<'EOF'

### 从 Beta 1 升级

**使用 Linux 持久会话的用户，请同时更新客户端和远端助手。** 旧助手在持续刷屏且程序不读取输入时，粘贴大段文字可能阻塞同一助手上的其他会话。更新文件后，已运行的助手仍使用旧代码。请先保存工作并结束重要任务，再切换到新助手。

- 修复上述阻塞问题，改善多个持久会话同时打开、断线接回和全屏程序退出后的屏幕恢复。
- 修复命令块刷新时流式切换无响应、分屏后台轮询和弹窗焦点被抢占的问题。
- 改进长命令历史滚动、tmux 全屏视图和墨水屏主题的选中提示。
EOF
elif [[ "$number" == 3 ]]; then
  cat >> notes.md <<'EOF'

### 从 Beta 2 升级

- 左侧选主机，右侧用标签切换连接。同名主机会标出账号和端口，广播前可逐个核对目标。
- 在主机工作区创建或接回持久会话。等待期间切去其他主机，完成后会保留当前输入焦点。原有 tmux 用户可在设置里启用「旧版 tmux 兼容模式」。
- 改进弱网下长输出的中断响应。恢复备份时先验证有效凭据，错误口令不会覆盖当前库。
- 升级前关闭桌面应用，用旧版 CLI 执行 `tinyssh vault backup before-beta3.db`，保留原设备上的主密钥。离线安装请下载本次发布中同架构的助手、清单和签名，避免混用旧版文件。
EOF
elif [[ "$number" == 4 ]]; then
  cat >> notes.md <<'EOF'

### Beta 4 · 桌面双版本共存

- macOS 安装 TinySSH Beta.app，Windows 保留带版本号的便携版，Linux 使用 tinyssh-beta 包或解压 tinyssh-beta-app。Android 仍然覆盖升级。
- 桌面版默认使用 `~/.tinyssh-beta/tinyssh.db`。启动时从默认正式库（包括 Beta 1–3 使用的库）单向同步主机及凭据，保留在 Beta 修改或删除的主机，不回写正式版。遇到指纹变化请单独核对。
- 使用原系统账户和钥匙串。指定 `TINYSSH_DB` 或 CLI 的 `--db` 会关闭自动同步。两个版本不能同时打开同一个数据库。
- 运行中的连接、主题、工作区和历史独立。切回正式版前请自行保存 Beta 中新建的主机。
- 改进流式交互回显、中文选词、粘贴保护与跨主机切换。
EOF
elif [[ "$number" == 6 || "$number" == 7 ]]; then
  cat >> notes.md <<EOF

### Beta $number · 桌面工作空间

- 提供桌面客户端与两种架构的 Linux 助手，Android 单独验收。
- 支持确认后粘贴 SSH 截图、跨主机提醒、在当前目录新建标签和分屏。生产主机请添加 prod 标签。
- 继续使用独立 Beta 数据库，正式库单向导入。切换版本前请备份。
EOF
  if [[ "$number" == 7 ]]; then
    echo '- 新增加密迁移、OpenSSH 配置导出、转发预设和远端文本预览。请先在测试文件上验证编辑器回写。' >> notes.md
  fi
elif [[ "$number" == 5 ]]; then
  cat >> notes.md <<'EOF'

### Beta 5 · 桌面安全与可靠性

- 本次提供桌面客户端和两种架构的 Linux 助手。Android 将单独验收。
- 加固远端助手初始化和安装验签。建议在「持久会话」中检查更新。运行中的守护进程不会被替换，新助手在下次启动时生效。有重要任务时请勿强制停止旧进程。
- 调整连接复用，主机或跳板凭据变更后，新连接会重新认证。改进多路会话恢复、写权限续租与慢连接下的响应。
- 流式视图在空闲和全屏时暂停历史轮询。标题栏显示版本号，常用终端 Agent 提供轻量图标与项目提示。
- 延续 Beta 4 的独立桌面数据库。正式库到 Beta 仍为单向同步，Beta 中新增或修改的主机尚不能自动回迁。
EOF
fi
cat >> notes.md <<EOF

### 重点体验

- 桌面工作区重新设计，改进分屏、会话标签、命令面板、字体和主题。
- 流式终端按命令分组显示输出。进入 Vim 等全屏程序时自动交还终端，缺少命令标记时保留经典视图。
- 可选的 Linux 持久会话支持断线接回和远端快照。远端助手需明确授权安装，使用本版客户端内置的公钥验签。

### 下载

| 平台 | 推荐文件 |
|---|---|
| Windows x64 | \`TinySSH_${ver}_windows_x64_portable.exe\` |
| macOS Apple Silicon | \`TinySSH_${ver}_macos_arm64.dmg\` |
| macOS Intel | \`TinySSH_${ver}_macos_x86_64.dmg\` |
| Linux amd64 | \`TinySSH_${ver}_linux_amd64.deb\` 或 tar.gz |
${android_row}

### 安装与已知限制

- Windows 便携版未做代码签名，可能触发 SmartScreen。macOS 使用本机临时签名，未经 Apple 公证。校验文件请参照 SHA256SUMS.txt。
${android_note}
- 24 小时和 168 小时长稳验证尚未完成。持久会话受远端账户和系统进程回收策略影响，请保留重要任务的独立备份。

构建提交 \`${GITHUB_SHA}\` · [反馈问题](https://github.com/${GH_REPO}/issues)
EOF

api="repos/$GH_REPO/releases"
stable=$(gh api "$api/latest" --jq .tag_name)
bash ../scripts/ci/check-beta-tag.sh
rid=$(gh api -X POST "$api" -f tag_name="$BETA_TAG" -f target_commitish="$GITHUB_SHA" \
  -f name="$title" -F body=@notes.md -F draft=true -F prerelease=true -f make_latest=false --jq .id)
[[ "$rid" =~ ^[1-9][0-9]*$ ]]
echo "Beta draft ID $rid"
for file in "${assets[@]}"; do
  curl --fail-with-body --silent --show-error -H "Authorization: Bearer $GH_TOKEN" \
    -H "Content-Type: application/octet-stream" --data-binary "@$file" \
    "https://uploads.github.com/$api/$rid/assets?name=$file" | jq -e '.state == "uploaded"' >/dev/null
done
gh api "$api/$rid" > draft.json
[[ $(jq -r '.draft and .prerelease and (.target_commitish == env.GITHUB_SHA) and (.tag_name == env.BETA_TAG)' draft.json) == true ]]
sha256sum "${assets[@]}" | LC_ALL=C sort > expected.txt
jq -r '.assets[] | [(.digest | ltrimstr("sha256:")), .name] | join("  ")' draft.json | LC_ALL=C sort > actual.txt
diff -u expected.txt actual.txt
gh api -X PATCH "$api/$rid" -F draft=false -F prerelease=true -f make_latest=false --jq .html_url
[[ $(gh api "$api/latest" --jq .tag_name) == "$stable" ]]
