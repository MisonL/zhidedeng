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
#发布目录里除了 release/的内容，还常有运维自己放的东西：.env、docker-compose.yml、
#node_modules、补丁脚本。--delete会把它们一并删掉，恢复还得重新配。这里显式排除。
# 先把线上那一份留成 release.prev，再覆盖。
# 原来直接 --delete 覆盖唯一一份产物：新版本启动即崩时，服务器上已经没有
# 可回退的旧 server.mjs/web/，只能现场从 git 重建（而事故时本地分支未必对）。
ssh "$DEPLOY_HOST" "set -e; cd $(printf '%q' "$deploy_path"); \
  if [ -d release ]; then rm -rf release.prev; cp -a release release.prev; fi"
rsync -az --delete \
 --exclude=.env --exclude='.env.*' --exclude=docker-compose.yml \
 --exclude=node_modules --exclude=.git --exclude='*.log' \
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
if ssh "$DEPLOY_HOST" "set -e; cd $(printf '%q' "$deploy_path"); \
    if [ -d release.prev ]; then \
      rm -rf release.failed; mv release release.failed; cp -a release.prev release; \
      sudo systemctl restart $(printf '%q' "$service"); echo rolled-back; \
    else echo no-previous; fi"; then
  echo "已回滚到上一版（坏的那份留在 ${deploy_path}/release.failed 供排查）" >&2
else
  echo "回滚失败，需要人工介入" >&2
fi
echo "最近日志：" >&2
ssh "$DEPLOY_HOST" "sudo journalctl -u $(printf '%q' "$service") -n 50 --no-pager" >&2 || true
exit 1
