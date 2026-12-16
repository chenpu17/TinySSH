#!/usr/bin/env bash
set -euo pipefail
[[ $BETA_TAG =~ ^v2\.0\.0-(beta|rc)\.[1-9][0-9]{0,2}$ ]]
refs=$(gh api "repos/$GH_REPO/git/matching-refs/tags/$BETA_TAG" --paginate \
  --jq ".[] | select(.ref == \"refs/tags/$BETA_TAG\") | .ref")
if [[ -n "$refs" ]]; then
  echo "::error::标签 $BETA_TAG 已存在，禁止覆盖" >&2
  exit 1
fi
ids=$(gh api "repos/$GH_REPO/releases?per_page=100" --paginate \
  --jq ".[] | select(.tag_name == \"$BETA_TAG\") | .id")
if [[ -n "$ids" ]]; then
  echo "::error::$BETA_TAG 已有发布或草稿，请核实 Release ID $ids 后再处理" >&2
  exit 1
fi
