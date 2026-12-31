#!/usr/bin/env bash
# 本地构建，rsync 到服务器，重启服务，健康检查。服务器不需要 node_modules。
#
#   DEPLOY_HOST=user@host deploy/deploy.sh
#
# 环境变量：
#   DEPLOY_HOST   必填，ssh 目标（也可以是 ~/.ssh/config 里的别名）
#   DEPLOY_PATH   服务器上的程序目录，默认 /opt/zhidedeng，部署用户要有写权限
#   DEPLOY_SERVICE systemd 服务名，默认 zhidedeng，部署用户要能免密 sudo systemctl restart 它
#   APP_PORT      服务监听端口，默认 8787，与服务器环境文件里的 PORT 一致
#   SKIP_TESTS    设为 1 时跳过本地测试
set -euo pipefail

: "${DEPLOY_HOST:?需要 DEPLOY_HOST，例如 user@host}"
deploy_path="${DEPLOY_PATH:-/opt/zhidedeng}"
service="${DEPLOY_SERVICE:-zhidedeng}"
port="${APP_PORT:-8787}"

cd "$(dirname "$0")/.."

pnpm install --frozen-lockfile
if [ "${SKIP_TESTS:-}" != "1" ]; then
  pnpm -r typecheck
  pnpm -r test
fi
#构建机的 umask会被 rsync -a原样带到服务器：umask077时发布出来的目录是700，
#zhidedeng用户读不到、服务起不来。这里显式归一。
umask 022
pnpm build

# 只同步 release/ 的内容；数据库在 /var/lib/zhidedeng，不受 --delete 影响。
# 发布目录里除了 release/ 的内容，还常有运维自己放的东西：.env、docker-compose.yml、
# node_modules、补丁脚本。--delete 会把它们一并删掉，恢复还得重新配。这里显式排除。
#
# 产物是**平铺**的：rsync 的源写的是 `release/`（带斜杠 = 同步目录内容），目标就是
# deploy_path 本身，所以落盘是 deploy_path/server.mjs、deploy_path/web/，
# 而不是 deploy_path/release/。systemd 单元也是按这个布局跑 `node server.mjs`。
# 上一版这里备份的是 `$deploy_path/release` 目录——它从来不存在，于是 release.prev
# 从未被创建，健康检查失败时永远走「没有上一版」分支；而那个分支 echo 完退出码还是 0，
# 本地 `if ssh` 判真，照样打印「已回滚到上一版」。回滚机制整条是假的。
# 现在按真实布局备份，并把两个备份目录排除在 --delete 之外（否则刚备份完就被删）。
# 备份**整个**部署目录（只排除运维自己放的东西），不是只按新版的产物名挑几个。
# 上一版只按新版名字备份：旧版独有的文件已经被 rsync --delete 删掉了，回滚时再也
# 恢复不回来（旧版少一个文件、新版多一个文件，两种都坏）。
# 名字按行读（while IFS= read -r），不是 unquoted 分词：带空格的产物名会被拆成
# 两个不存在的名字而漏备份。
keep_pattern='^(\.env|\.env\..*|docker-compose\.yml|node_modules|\.git|.*\.log|release\.prev|release\.failed)$'
ssh "$DEPLOY_HOST" "set -e; cd $(printf '%q' "$deploy_path"); \
  rm -rf release.prev; mkdir -p release.prev; found=0; \
  while IFS= read -r name; do \
    [ -n \"\$name\" ] || continue; \
    printf '%s' \"\$name\" | grep -Eq $(printf '%q' "$keep_pattern") && continue; \
    if [ -e \"\$name\" ]; then cp -a \"\$name\" release.prev/; found=1; fi; \
  done < <(ls -A); \
  if [ \"\$found\" = 0 ]; then rm -rf release.prev; echo no-previous-version; fi"
rsync -az --delete \
 --exclude=.env --exclude='.env.*' --exclude=docker-compose.yml \
 --exclude=node_modules --exclude=.git --exclude='*.log' \
 --exclude=release.prev --exclude=release.failed \
 release/ \
 "${DEPLOY_HOST}:${deploy_path}/"
ssh "$DEPLOY_HOST" "sudo systemctl restart $(printf '%q' "$service")"

healthy=0
for _ in $(seq 1 30); do
  if ssh "$DEPLOY_HOST" "curl -fsS --max-time 2 http://127.0.0.1:$(printf '%q' "$port")/api/health" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 1
done

if [ "$healthy" = "1" ]; then
  echo "部署完成，健康检查通过（上一版留在 ${deploy_path}/release.prev，可手动回滚）"
  exit 0
fi

echo "健康检查失败，正在自动回滚到上一版…" >&2
# 只有真的存在上一版才回滚；首次部署没有 release.prev，回滚会删掉唯一产物。
# 「没有上一版」必须让远端退出码非 0：否则本地 if 判真，会谎报「已回滚」，
# 而实际上坏产物还在跑。
if ssh "$DEPLOY_HOST" "set -e; cd $(printf '%q' "$deploy_path"); \
    if [ ! -d release.prev ]; then echo '没有上一版可回滚，需要人工介入' >&2; exit 3; fi; \
    rm -rf release.failed; mkdir -p release.failed; \
    while IFS= read -r name; do \
      [ -n \"\$name\" ] || continue; \
      printf '%s' \"\$name\" | grep -Eq $(printf '%q' "$keep_pattern") && continue; \
      if [ -e \"\$name\" ]; then mv \"\$name\" release.failed/; fi; \
    done < <(ls -A); \
    cp -a release.prev/. .; \
    sudo systemctl restart $(printf '%q' "$service"); echo rolled-back"; then
  echo "已回滚到上一版（坏的那份留在 ${deploy_path}/release.failed 供排查）" >&2
else
  echo "回滚失败，需要人工介入" >&2
fi
echo "最近日志：" >&2
ssh "$DEPLOY_HOST" "sudo journalctl -u $(printf '%q' "$service") -n 50 --no-pager" >&2 || true
exit 1
