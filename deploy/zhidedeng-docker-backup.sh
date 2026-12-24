#!/usr/bin/env bash
# 容器部署的 SQLite 备份。每天由 zhidedeng-backup.timer 触发。
#
# 为什么不在宿主机上直接跑 sqlite3：数据库在 docker 卷里，宿主机没有
# 对容器的写锁协调。VACUUM INTO 在**容器内**以只读连接执行，由 SQLite 自己
# 保证 WAL 下的一致性快照；再用 docker cp 取出来。
#
#   CONTAINER=zhidedeng BACKUP_DIR=... deploy/zhidedeng-docker-backup.sh
set -euo pipefail

# 容器名不要写死：docker-compose.yml 里是 zhidedeng-deploy-test，而单元文件
# 早先写的是 zhidedeng。名字一旦对不上，docker exec 直接失败，oneshot 单元
# 只在 journal 里留一行，备份目录一直不长新文件——等真出事才发现最近一份是空的。
# 解析顺序：显式 CONTAINER > docker ps 里名字含 zhidedeng 且正在跑的容器。
resolve_container() {
  if [ -n "${CONTAINER:-}" ]; then printf '%s' "$CONTAINER"; return; fi
  docker ps --format '{{.Names}}' 2>/dev/null | grep -m1 'zhidedeng' || true
}
container="$(resolve_container)"
if [ -z "$container" ]; then
  echo "备份失败：找不到名字含 zhidedeng 的运行中容器（可用 CONTAINER=... 指定）" >&2
  exit 1
fi
echo "备份目标容器：${container}"
: "${BACKUP_DIR:?需要 BACKUP_DIR}"
keep="${BACKUP_KEEP:-14}"

umask 077
mkdir -p "$BACKUP_DIR"
# 上一次被 SIGKILL/OOM/超时打断时，trap EXIT 不会执行，容器数据卷里会留一份
# 644 的整库副本（含密码哈希与会话摘要），保留策略也不会清它。先扫掉。
docker exec "$container" sh -c 'rm -f /data/.backup-*.db' 2>/dev/null || true
stamp="$(date +%Y%m%d-%H%M%S)"
target="$BACKUP_DIR/app-$stamp.db"
tmp_in_container="/data/.backup-$stamp.db"
# 失败也要留痕：成功时间戳文件供监控判断「多久没备份过了」。
fail() { echo "$(date -Is) 备份失败" >&2; exit 1; }
trap 'rm -f "$BACKUP_DIR"/*.partial 2>/dev/null || true; docker exec "$container" rm -f "$tmp_in_container" 2>/dev/null || true' EXIT

# 只读连接 + VACUUM INTO：不改动线上库，也不会阻塞它太久（库只有几百 KB）。
docker exec "$container" node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/data/zhidedeng.db', { readOnly: true });
db.exec(\"VACUUM INTO '${tmp_in_container}'\");
db.close();
" || fail

docker cp "$container:$tmp_in_container" "$target.partial"
# docker cp 会沿用容器内文件的权限（node 以默认 umask 建的，644），
# 脚本自己的 umask 对它不起作用。备份里有密码哈希和会话摘要，
# 不能只靠目录 700 兜底——显式收紧到 600。
chmod 600 "$target.partial"

# 校验：能打开、integrity_check 通过、核心表在。
# 校验**在容器内**做，用 node:sqlite——上面 VACUUM INTO 也是它。宿主机上原来
# 调 sqlite3 命令行：宿主机多半没装（数据库在 docker 卷里，宿主机本来就不该有
# sqlite3 工具链），于是 `|| echo failed` 让 integrity 永远等于 failed，
# 每晚备份都校验失败、退出 1，而单元只往 journal 留一行——备份目录再也不长新
# 文件，等真出事才发现最近一份已经是很久以前的。这里不依赖宿主机任何东西。
check="$(docker exec "$container" node --no-warnings -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('${tmp_in_container}', { readOnly: true });
console.log('I=' + db.prepare('PRAGMA integrity_check').get()['integrity_check']);
console.log('N=' + db.prepare('SELECT COUNT(*) AS n FROM entities').get().n);
db.close();
" 2>/dev/null)" || check=""
integrity="$(printf '%s\n' "$check" | sed -n 's/^I=//p')"
count="$(printf '%s\n' "$check" | sed -n 's/^N=//p')"
# count 必须是数字才能做大小比较：[ "$count" -lt 1 ] 在 count 非数字时返回 2
# （不是 0），条件为假 → **校验放行**，一份坏库就被当成好备份收下了。先卡字符集。
case "$count" in
  ''|*[!0-9]*) count=0 ;;
esac
if [ "$integrity" != "ok" ] || [ "$count" -lt 1 ]; then
  echo "备份校验失败：integrity=${integrity:-failed} entities=${count:-0}" >&2
  rm -f "$target.partial"
  exit 1
fi
mv "$target.partial" "$target"
# 成功时间戳：备份失败时单元只写 journal，没有任何可被监控的「备份成功」信号。
date -Is > "$BACKUP_DIR/.last-success"
echo "已备份 ${target}（integrity=ok, entities=${count}）"

# 只留最近 keep 份。备份里有密码哈希和会话摘要，umask 已限成只有属主可读。
ls -1t "$BACKUP_DIR"/app-*.db 2>/dev/null | tail -n "+$((keep + 1))" | xargs -r rm -f
