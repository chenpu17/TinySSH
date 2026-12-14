#!/usr/bin/env bash
# 只发布本次构建的 Beta。上传中断时保留草稿，绝不覆盖已发布的版本。
set -euo pipefail
ver=$(node -p 'require("./ui/package.json").version')
[[ $ver =~ ^2\.0\.0-beta\.([1-9][0-9]{0,2})$ ]]
number=${BASH_REMATCH[1]}
[[ $BETA_TAG == "v$ver" && $GITHUB_REF == refs/heads/feat/v2.0 ]]
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
cd rel
assets=(
  "TinySSH_${ver}_windows_x64_portable.exe"
  "tinyssh-cli_${ver}_windows_x64.exe"
  "TinySSH_${ver}_linux_amd64.deb"
  "TinySSH_${ver}_linux_amd64.tar.gz"
  "TinySSH_${ver}_android_arm64.apk"
)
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
title="TinySSH 2.0 Beta $number"
cat > notes.md <<EOF
**这是面向试用和反馈的预发布版。** 建议先备份主机、凭据和工作区数据。Beta 不通过稳定版自动更新分发，请手动下载。
EOF
if [[ "$number" == 2 ]]; then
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
| Android arm64 | \`TinySSH_${ver}_android_arm64.apk\` |

### 安装与已知限制

- Windows 便携版未做代码签名，可能触发 SmartScreen。macOS 使用本机临时签名，未经 Apple 公证。校验文件请参照 SHA256SUMS.txt。
- Android APK 使用原应用 ID 和发布签名，安装会覆盖现有版本。降级可能需要卸载并清除数据，建议使用测试设备。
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
