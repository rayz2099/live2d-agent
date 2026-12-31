#!/usr/bin/env bash
# SekiLive macOS 一行零弹窗安装脚本
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/rayz2099/sekilive/master/scripts/install-mac.sh | bash
# 指定版本或安装目录：
#   VERSION=v0.0.10 curl -fsSL https://raw.githubusercontent.com/rayz2099/sekilive/master/scripts/install-mac.sh | bash
#   INSTALL_DIR="$HOME/Applications" curl -fsSL https://raw.githubusercontent.com/rayz2099/sekilive/master/scripts/install-mac.sh | bash

set -euo pipefail

REPO="${REPO:-rayz2099/sekilive}"
VERSION="${VERSION:-}"
INSTALL_DIR="${INSTALL_DIR:-/Applications}"
APP_NAME="SekiLive.app"

log() {
  printf '[sekilive-install] %s\n' "$*"
}

fail() {
  printf '[sekilive-install] 错误: %s\n' "$*" >&2
  exit 1
}

if [ "$(uname -s)" != "Darwin" ]; then
  fail "此脚本仅支持 macOS，请前往 https://github.com/${REPO}/releases 下载对应平台安装包。"
fi

ARCH="$(uname -m)"
if [ "$ARCH" != "arm64" ]; then
  log "警告：当前检测到芯片架构为 ${ARCH}，官方预编译包为 Apple Silicon (arm64)。"
fi

for cmd in curl ditto xattr codesign perl; do
  command -v "$cmd" >/dev/null 2>&1 || fail "缺少系统必需命令：${cmd}"
done

mkdir -p "$INSTALL_DIR" 2>/dev/null || true
if [ ! -w "$INSTALL_DIR" ]; then
  fail "无权限写入 ${INSTALL_DIR}，请改用：INSTALL_DIR=\"\$HOME/Applications\" curl -fsSL https://raw.githubusercontent.com/${REPO}/master/scripts/install-mac.sh | bash"
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sekilive-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

RELEASE_JSON="$TMP_DIR/release.json"

if [ -n "$VERSION" ]; then
  TAG="v${VERSION#v}"
  log "正在查询指定版本 ${TAG} (${REPO})…"
  curl -fsSL \
    -H "Accept: application/vnd.github+json" \
    -H "User-Agent: SekiLive-Installer" \
    "https://api.github.com/repos/${REPO}/releases/tags/${TAG}" \
    -o "$RELEASE_JSON" || fail "未找到 Release ${TAG}，请检查版本号或网络连接。"
else
  log "正在查询 ${REPO} 最新正式版本…"
  curl -fsSL \
    -H "Accept: application/vnd.github+json" \
    -H "User-Agent: SekiLive-Installer" \
    "https://api.github.com/repos/${REPO}/releases?per_page=20" \
    -o "$RELEASE_JSON" || fail "无法访问 GitHub Releases API，请检查网络连接。"
fi

# 使用 macOS 内置 perl JSON::PP 严格筛选正式 vX.Y.Z Release（隔离 env-v* / draft / prerelease）并提取 mac-arm64.zip
RESOLVED="$(
  /usr/bin/perl -MJSON::PP -e '
    use strict;
    use warnings;
    local $/;
    my $raw = <STDIN>;
    my $data = eval { decode_json($raw) };
    die "GitHub API JSON 解析失败\n" if $@ || !$data;
    my @list = ref($data) eq "ARRAY" ? @$data : ($data);

    sub pick_asset {
      my ($assets) = @_;
      return () unless ref($assets) eq "ARRAY";
      my ($best_name, $best_url, $best_score) = ("", "", 0);
      for my $a (@$assets) {
        next unless ref($a) eq "HASH";
        my $name = $a->{name} // "";
        my $url  = $a->{browser_download_url} // "";
        next unless $name && $url;
        my $lc = lc($name);
        next if $lc =~ /\.(blockmap|yml|yaml|sha256|sig|asc)$|^sha256sums\.txt$/;
        next unless $lc =~ /\.zip$/;
        next unless $lc =~ /mac|darwin|osx/;
        my $score = 100;
        $score += 30 if $lc =~ /arm64|aarch64/;
        if ($score > $best_score) {
          $best_score = $score;
          $best_name  = $name;
          $best_url   = $url;
        }
      }
      return ($best_name, $best_url);
    }

    my ($best_tag, $best_ver, $best_name, $best_url) = ("", "", "", "");
    my @best_tuple = (-1, -1, -1);

    for my $rel (@list) {
      next unless ref($rel) eq "HASH";
      next if $rel->{draft} || $rel->{prerelease};
      my $tag = $rel->{tag_name} // "";
      next unless $tag =~ /^v?(\d+)\.(\d+)\.(\d+)$/i;
      my @t = ($1 + 0, $2 + 0, $3 + 0);
      my ($aname, $aurl) = pick_asset($rel->{assets});
      next unless $aurl;
      my $newer = 0;
      for my $i (0 .. 2) {
        if ($t[$i] != $best_tuple[$i]) {
          $newer = ($t[$i] > $best_tuple[$i]) ? 1 : 0;
          last;
        }
      }
      if ($newer) {
        @best_tuple = @t;
        $best_tag   = $tag;
        $best_ver   = "$t[0].$t[1].$t[2]";
        $best_name  = $aname;
        $best_url   = $aurl;
      }
    }

    exit 1 unless $best_url;
    print "$best_tag\t$best_name\t$best_url\n";
  ' < "$RELEASE_JSON"
)" || fail "未在 ${REPO} 中找到可用的 macOS arm64 (.zip) 正式安装包。"

IFS=$'\t' read -r TARGET_TAG ASSET_NAME DOWNLOAD_URL <<< "$RESOLVED"

ZIP_PATH="$TMP_DIR/$ASSET_NAME"
EXTRACT_DIR="$TMP_DIR/extracted"
mkdir -p "$EXTRACT_DIR"

log "正在下载 ${TARGET_TAG} (${ASSET_NAME})…"
curl -fL --progress-bar -A "SekiLive-Installer" "$DOWNLOAD_URL" -o "$ZIP_PATH"

log "正在解压安装包…"
ditto -xk "$ZIP_PATH" "$EXTRACT_DIR"

STAGED_APP=""
if [ -d "$EXTRACT_DIR/$APP_NAME" ]; then
  STAGED_APP="$EXTRACT_DIR/$APP_NAME"
else
  STAGED_APP="$(find "$EXTRACT_DIR" -maxdepth 2 -type d -name "*.app" | head -n 1 || true)"
fi
[ -n "$STAGED_APP" ] || fail "压缩包内未找到 ${APP_NAME}。"

log "正在移除隔离属性并执行本地 ad-hoc 签名（彻底免 Gatekeeper 弹窗）…"
xattr -cr "$STAGED_APP"
codesign --force --deep --sign - "$STAGED_APP"

TARGET_APP="${INSTALL_DIR%/}/${APP_NAME}"
BACKUP_APP="${TARGET_APP}.bak-$$"

log "正在安装到 ${TARGET_APP}…"
rm -rf "$BACKUP_APP"
if [ -e "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP_APP"
fi

if mv "$STAGED_APP" "$TARGET_APP"; then
  rm -rf "$BACKUP_APP"
else
  if [ -e "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP"
  fi
  fail "写入 ${TARGET_APP} 失败，已回滚旧版本。"
fi

log "安装完成！SekiLive ${TARGET_TAG} 已就绪：${TARGET_APP}"
log "直接打开：open -a \"${TARGET_APP}\""
log "后续版本可直接在应用内「设置 → 关于与更新 → 一键更新并重启」免弹窗升级。"
