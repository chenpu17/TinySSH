#!/usr/bin/env bash
# 所有产物及远端摘要核对成功后才公开。失败保留草稿，禁止覆盖线上版本。
set -euo pipefail
ver=$(node -p 'require("./ui/package.json").version')
[[ $ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$GITHUB_REF_NAME" == "v$ver" && "$GITHUB_REF_TYPE" == tag ]]
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
cd rel
assets=(
  "TinySSH_${ver}_windows_x64_portable.exe"
  "tinyssh-cli_${ver}_windows_x64.exe"
  "TinySSH_${ver}_linux_amd64.deb"
  "TinySSH_${ver}_linux_amd64.tar.gz"
)
case "$ANDROID_RESULT" in
  success) assets+=("TinySSH_${ver}_android_arm64.apk");;
  skipped) ;;
  *) exit 1;;
esac
for arch in arm64 x86_64; do
  assets+=("TinySSH_${ver}_macos_${arch}.app.zip" "TinySSH_${ver}_macos_${arch}.dmg"
    "TinySSH_${ver}_macos_${arch}.app.tar.gz" "tinyssh-cli_${ver}_macos_${arch}.tar.gz")
done
for arch in x86_64 aarch64; do
  tool="tinyssh-sessiond_${ver}_linux_${arch}_musl"
  assets+=("$tool" "$tool.manifest.json" "$tool.manifest.json.sig")
done
if [[ -f latest.json ]]; then
  assets+=(latest.json "TinySSH_${ver}_windows_x64_portable.exe.sig" "TinySSH_${ver}_macos_arm64.app.tar.gz.sig" "TinySSH_${ver}_macos_x86_64.app.tar.gz.sig")
fi
for file in "${assets[@]}" notes.md; do
  [[ -s $file && -f $file && ! -L $file ]] || { echo "Missing $file" >&2; exit 1; }
done
sha256sum "${assets[@]}" > SHA256SUMS.txt
assets+=(SHA256SUMS.txt)
api="repos/$GH_REPO/releases"
check_tag() {
  [[ "$(gh api "repos/$GH_REPO/commits/$GITHUB_REF_NAME" --jq .sha)" == "$GITHUB_SHA" ]]
}
check_tag
ids=$(gh api "$api?per_page=100" --paginate --jq ".[] | select(.tag_name == \"$GITHUB_REF_NAME\") | .id")
if [[ -n $ids ]]; then
  echo "::error::已有同名 Release 或草稿，请核实 Release ID $ids" >&2
  exit 1
fi
rid=$(gh api -X POST "$api" -f tag_name="$GITHUB_REF_NAME" -f target_commitish="$GITHUB_SHA" \
  -f name="TinySSH $ver" -F body=@notes.md -F draft=true -F prerelease=false -f make_latest=false --jq .id)
[[ $rid =~ ^[1-9][0-9]*$ ]]
echo "Stable draft ID $rid"
for file in "${assets[@]}"; do
  curl --fail-with-body --silent --show-error -H "Authorization: Bearer $GH_TOKEN" \
    -H "Content-Type: application/octet-stream" --data-binary "@$file" \
    "https://uploads.github.com/$api/$rid/assets?name=$file" | jq -e '.state == "uploaded"' >/dev/null
done
gh api "$api/$rid" > draft.json
jq -e '.draft and (.prerelease == false) and (.tag_name == env.GITHUB_REF_NAME) and all(.assets[]; .state == "uploaded")' draft.json >/dev/null
sha256sum "${assets[@]}" | LC_ALL=C sort > expected.txt
jq -r '.assets[] | [(.digest | ltrimstr("sha256:")), .name] | join("  ")' draft.json | LC_ALL=C sort > actual.txt
diff -u expected.txt actual.txt
check_tag
gh api -X PATCH "$api/$rid" -F draft=false -F prerelease=false -f make_latest=true --jq .html_url
[[ $(gh api "$api/latest" --jq .id) == "$rid" ]]
