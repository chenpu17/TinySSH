#!/usr/bin/env bash
# 离线演练，所有 GitHub 读写都由本地函数接管。
set -euo pipefail
root=$PWD
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ver=$(node -p 'require("./ui/package.json").version')
[[ $ver =~ ^2\.0\.0-(beta|rc)\.([1-9][0-9]{0,2})$ ]] || exit 0
channel=${BASH_REMATCH[1]}
number=${BASH_REMATCH[2]}
export GH_REPO=example/test GH_TOKEN=unused GITHUB_REF=refs/heads/feat/v2.0 BETA_TAG="v$ver"
GITHUB_SHA=$(git rev-parse HEAD)
export GITHUB_SHA
mkdir -p "$tmp/rel"
ln -s "$root/scripts" "$tmp/scripts"
ln -s "$root/ui" "$tmp/ui"
cd "$tmp"
git() { [[ "$*" == "rev-parse HEAD" ]] && echo "$GITHUB_SHA"; }
gh() {
  [[ $1 == api ]] || exit 2
  case "$2 ${3:-}" in
    *latest*) echo v1.1.4 ;;
    *matching-refs*)
      jq -r "${!#}" <<<"[{\"ref\":\"refs/tags/${BETA_TAG}0\"}]" ;;
    *per_page*)
      if [[ -f created ]]; then
        jq -r "${!#}" <<<"[{\"id\":42,\"tag_name\":\"$BETA_TAG\"}]"
      fi ;;
    '-X POST') echo draft >> created; echo 42 ;;
    '-X PATCH')
      [[ $4 == repos/example/test/releases/42 && $* == *make_latest=false* ]] || exit 3
      touch published ;;
    'repos/example/test/releases/42 '*)
      jq -s '{draft:true,prerelease:true,target_commitish:env.GITHUB_SHA,tag_name:env.BETA_TAG,assets:.}' uploaded ;;
    *) exit 4 ;;
  esac
}
curl() {
  local url=${!#} file sha
  [[ $url == https://uploads.github.com/repos/example/test/releases/42/assets?name=* ]] || exit 5
  [[ $scenario != interrupted ]] || exit 6
  file=${url##*=}
  sha=$(sha256sum "$file" | cut -d' ' -f1)
  if [[ $scenario == corrupt ]]; then sha=invalid; fi
  jq -n --arg name "$file" --arg sha "sha256:$sha" '{name:$name,digest:$sha}' >> uploaded
  echo '{"state":"uploaded"}'
}
export -f gh curl git
for file in TinySSH_${ver}_{windows_x64_portable.exe,linux_amd64.deb,linux_amd64.tar.gz,android_arm64.apk,macos_{arm64,x86_64}.{app.zip,dmg}} \
  tinyssh-cli_${ver}_{windows_x64.exe,macos_{arm64,x86_64}.tar.gz} \
  tinyssh-sessiond_${ver}_linux_{x86_64,aarch64}_musl{,.manifest.json,.manifest.json.sig}; do
  echo sample > "rel/$file"
done
if [[ "$channel" == rc || "$number" -ge 5 ]]; then rm "rel/TinySSH_${ver}_android_arm64.apk"; fi
export scenario
for scenario in interrupted retry corrupt success; do
  if [[ $scenario != retry ]]; then rm -f rel/created rel/uploaded; fi
  if bash scripts/ci/publish-beta.sh > log 2>&1; then
    [[ $scenario == success && -f rel/published ]]
  else
    [[ $scenario != success && ! -f rel/published ]] || { cat log; exit 1; }
  fi
  [[ $(wc -l < rel/created) -eq 1 ]]
  if [[ $scenario == retry ]]; then grep -q 'Release ID 42' log; fi
  if [[ $scenario == corrupt ]]; then grep -q invalid log || { cat log; exit 1; }; fi
  echo "ok $scenario"
done

if [[ "$channel" == rc || "$number" -ge 5 ]]; then
  label=Beta
  if [[ "$channel" == rc ]]; then label=RC; fi
  grep -q "$label $number · 桌面" rel/notes.md
  if grep -q '\.apk' rel/notes.md rel/SHA256SUMS.txt rel/uploaded; then exit 1; fi
  [[ $(wc -l < rel/SHA256SUMS.txt) -eq 16 ]]
  echo "ok desktop-only $ver"
fi
