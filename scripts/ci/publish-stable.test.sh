#!/usr/bin/env bash
# 使用独立工作目录和本地桩，无需凭据、网络与真实标签。
set -euo pipefail
root=$PWD
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir rel ui
echo '{"version":"2.0.0"}' > ui/package.json
export GH_REPO=example/test GH_TOKEN=unused GITHUB_REF_TYPE=tag GITHUB_REF_NAME=v2.0.0
export GITHUB_SHA=abc ANDROID_RESULT=success
git() { [[ $* == "rev-parse HEAD" ]] && echo abc; }
gh() {
  [[ $1 == api ]] || exit 1
  case "$2 ${3:-}" in
    *commits*) if [[ $scenario == moved && -f created ]]; then echo def; else echo abc; fi;;
    *per_page*) if [[ -f created ]]; then echo 42; fi;;
    '-X POST') echo draft >>created; echo 42;;
    '-X PATCH')
      [[ $4 == repos/example/test/releases/42 && $* == *make_latest=true* && $* == *draft=false* ]] || exit 3
      touch published;;
    'repos/example/test/releases/42 '*)
      jq -s '{draft:true,prerelease:false,tag_name:env.GITHUB_REF_NAME,assets:.}' uploaded;;
    'repos/example/test/releases/latest '*) echo 42;;
    *) exit 4;;
  esac
}
curl() {
  local url=${!#} file sha
  [[ $url == https://uploads.github.com/repos/example/test/releases/42/assets?name=* ]] || exit 5
  [[ $scenario != interrupted ]] || exit 6
  file=${url##*=}
  sha=$(sha256sum "$file" | cut -d' ' -f1)
  if [[ $scenario == corrupt ]]; then sha=invalid; fi
  jq -n --arg name "$file" --arg sha "sha256:$sha" '{state:"uploaded",name:$name,digest:$sha}' >>uploaded
  echo '{"state":"uploaded"}'
}
export -f gh curl git
for f in TinySSH_2.0.0_{windows_x64_portable.exe,linux_amd64.deb,linux_amd64.tar.gz,macos_{arm64,x86_64}.{app.zip,dmg,app.tar.gz}} \
  tinyssh-cli_2.0.0_{windows_x64.exe,macos_{arm64,x86_64}.tar.gz} \
  tinyssh-sessiond_2.0.0_linux_{x86_64,aarch64}_musl{,.manifest.json,.manifest.json.sig} notes.md; do
  echo sample > "rel/$f"
done
export scenario
for scenario in missing interrupted retry corrupt moved success desktop unsigned_missing signed; do
  rm -f rel/published
  count=0
  case "$scenario" in
    success) count=20;;
    desktop) export ANDROID_RESULT=skipped; rm rel/*.apk; count=19;;
    unsigned_missing) echo "{}" > rel/latest.json;;
    signed)
      export ANDROID_RESULT=success
      for name in android_arm64.apk windows_x64_portable.exe.sig macos_{arm64,x86_64}.app.tar.gz.sig; do
        echo sample > "rel/TinySSH_2.0.0_${name}"
      done
      count=24;;
  esac
  if [[ $scenario != retry ]]; then rm -f rel/created rel/uploaded; fi
  if [[ $scenario == interrupted ]]; then echo apk > rel/TinySSH_2.0.0_android_arm64.apk; fi
  if bash "$root/scripts/ci/publish-stable.sh" >log 2>&1; then
    [[ $count -gt 0 && -f rel/published ]] || exit 1
    # jq 各版本的 JSON 缩进不同，只计算实际资产对象。
    jq -se --argjson n "$count" 'length == $n and (map(.name) | unique | length == $n)' rel/uploaded >/dev/null
  else
    [[ $count == 0 && ! -f rel/published ]] || { cat log; exit 1; }
  fi
  if [[ $scenario == missing || $scenario == unsigned_missing ]]; then [[ ! -f rel/created ]]; else [[ $(wc -l < rel/created) -eq 1 ]]; fi
  if [[ $scenario == retry ]]; then grep -q 'Release ID 42' log; fi
  if [[ $scenario == corrupt ]]; then grep -q invalid log; fi
  echo "ok $scenario"
done
