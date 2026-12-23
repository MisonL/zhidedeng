/**
 * deploy/deploy.sh 的备份与回滚检查。
 *
 * 这个脚本此前没有测试，而它的回滚机制整条是假的：产物是**平铺**同步的（rsync 源写
 * `release/`，带斜杠 = 同步目录内容，目标是 deploy_path 本身，落盘是
 * deploy_path/server.mjs 而不是 deploy_path/release/），脚本却备份 `$deploy_path/release`
 * ——那个目录从来不存在，于是 release.prev 从未被创建；健康检查失败时永远走
 * 「没有上一版」分支，而那个分支 echo 完退出码还是 0，本地 `if ssh` 判真，照样打印
 * 「已回滚到上一版」。
 *
 * 所以这里不是重抄一遍逻辑，而是**真的跑 deploy.sh**：把 ssh / rsync / sudo / pnpm
 * 换成桩（ssh 就地执行、rsync 去掉 host: 前缀、pnpm 空转、健康检查可控失败），
 * 脚本里的 heredoc、引号转义、manifest 读写都按原样走一遍。
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(process.cwd(), '../deploy/deploy.sh');

let root: string;
let bin: string;
let repo: string;
let src: string;
let dst: string;

/** 健康检查是否放行；置 false 即触发回滚分支。 */
let healthy = true;

function stub(name: string, body: string) {
  const file = join(bin, name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'deploy-rb-'));
  bin = join(root, 'bin');
  repo = join(root, 'repo');
  src = join(repo, 'release');
  dst = join(root, 'deploy_path');
  healthy = true;
  mkdirSync(bin, { recursive: true });
  // 脚本自己会 `cd "$(dirname "$0")/.."`，所以必须跑**副本**：直接执行仓库里那份
  // 会 cd 到真仓库、拿真仓库的 release/ 去 rsync，测试断言的全是无关产物。
  mkdirSync(join(repo, 'deploy'), { recursive: true });
  copyFileSync(SCRIPT, join(repo, 'deploy', 'deploy.sh'));
  mkdirSync(join(src, 'web'), { recursive: true });
  mkdirSync(join(dst, 'web'), { recursive: true });

  // 线上现状（旧版）+ 运维自己放的东西。
  writeFileSync(join(dst, 'server.mjs'), 'v1-build-old\n');
  writeFileSync(join(dst, 'web', 'index.html'), 'v1-index-old-content\n');
  writeFileSync(join(dst, '.env'), 'SECRET=keepme\n');
  writeFileSync(join(dst, 'docker-compose.yml'), 'services:\n');
  // 新版产物。
  writeFileSync(join(src, 'server.mjs'), 'v2-build-new-longer\n');
  writeFileSync(join(src, 'web', 'index.html'), 'v2-index-new-content-longer\n');

  stub('pnpm', 'exit 0'); // 真实构建由别处覆盖，这里只让脚本走到发布段
  // systemctl / journalctl 在测试机上不存在，桩成成功即可（脚本要的是它们的退出码）。
  stub('sudo', `
    case "$1" in systemctl|journalctl) exit 0;; esac
    exec "$@"`);
  // 健康检查失败时脚本会重试 30 次、每次 sleep 1：桩掉它，否则每个失败用例白等半分钟。
  stub('sleep', 'exit 0');
  // 只对「带 host: 前缀的那次调用」改写目标路径。rsync 传输时会 self-spawn
  // `rsync --server ...`（macOS 的 openrsync 连本地拷贝也这样），那一路必须原样
  // 放行给真 rsync，否则服务端进程起不来、什么都没同步，测试却看不出来。
  stub('rsync', `
    for a in "$@"; do [ "$a" = "--server" ] && exec /usr/bin/rsync "$@"; done
    args=(); for a in "$@"; do args+=("\${a#localhost:}"); done
    exec /usr/bin/rsync "\${args[@]}"`);
  // ssh 的用法有两种：`ssh host "命令"` 与 `printf ... | ssh host "cat > 文件"`。
  // 桩一律就地执行；健康检查那条按 $healthy 决定成败。
  stub('ssh', `
    host="$1"; cmd="$2"
    if [ -z "$cmd" ]; then exit 0; fi
    if [ "\${cmd:0:4}" = "cat " ]; then bash -c "$cmd"; exit $?; fi
    if printf '%s' "$cmd" | grep -q "api/health"; then
      [ "\${STUB_HEALTHY}" = "1" ] && exit 0 || exit 22
    fi
    # 只短路「单独的重启」这条命令：回滚命令里也含 systemctl restart，
    # 用 grep 匹配会把整条回滚当成重启跳过（桩自己把真脚本架空了）。
    case "$cmd" in "sudo systemctl restart"*) exit 0;; esac
    bash -c "$cmd"`);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function deploy() {
  return spawnSync('bash', [join(repo, 'deploy', 'deploy.sh')], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`,
      DEPLOY_HOST: 'localhost', DEPLOY_PATH: dst, DEPLOY_SERVICE: 'zhidedeng',
      SKIP_TESTS: '1', STUB_HEALTHY: healthy ? '1' : '0',
    },
  });
}

describe('deploy.sh 的发布布局', () => {
  it('备份的是平铺产物名，不是那个从来不存在的 release 目录', () => {
    const script = readFileSync(SCRIPT, 'utf8');
    expect(script, '上一版 `[ -d release ]` 永远为假，release.prev 从未被创建').not.toMatch(/\[ -d release \]/);
    expect(script, '备份要覆盖整个部署目录，否则旧版独有的文件回滚时恢复不了').toMatch(/cp -a .*release\.prev\//);
    expect(script).toMatch(/ls -A/);
  });

  it('备份目录与清单都在 --delete 的排除里', () => {
    const script = readFileSync(SCRIPT, 'utf8');
    const block = /rsync[^\n]*--delete([\s\S]*?)release\/\s*\\?\n/.exec(script);
    expect(block, '没找到 rsync --delete 那段').toBeTruthy();
    const excludes = [...block![1].matchAll(/--exclude=(?:'([^']+)'|([^\s\\]+))/g)].map(m => m[1] ?? m[2]!);
    for (const keep of ['release.prev', 'release.failed', '.env', 'docker-compose.yml', 'node_modules', '.git']) {
      expect(excludes, `${keep} 会被 --delete 删掉`).toContain(keep);
    }
  });

  it('没有上一版时远端退出码非 0，本地不会谎报「已回滚」', () => {
    const script = readFileSync(SCRIPT, 'utf8');
    const rollback = script.slice(script.indexOf('echo "健康检查失败'));
    expect(rollback).toMatch(/if \[ ! -d release\.prev \][\s\S]*?exit 3/);
    expect(rollback, 'echo 后自然退出 0 会让本地 if 判真').not.toMatch(/else echo no-previous; fi/);
  });
});

// 每条用例都要真的 fork 一次 bash 跑 deploy.sh（脚本里还有 1 秒健康检查等待），
// 桩的 ssh/rsync 也是子进程。vitest 默认单测 5s 在这类用例上没余量：本机 load
// 675（满载跑别的任务）时一次跑红 4 条，全是「Test timed out in 5000ms」，
// 而部署逻辑本身没问题。给到 30s：卡死仍然会红，只是不再被机器负载假红。
describe('deploy.sh 真跑一遍（ssh/rsync 用桩）', { timeout: 30_000 }, () => {
  it('健康检查通过：线上换成新版，上一版留在 release.prev，运维文件不动', () => {
    const result = deploy();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(join(dst, 'server.mjs'), 'utf8')).toBe('v2-build-new-longer\n');
    expect(readFileSync(join(dst, 'web', 'index.html'), 'utf8')).toBe('v2-index-new-content-longer\n');
    expect(readFileSync(join(dst, 'release.prev', 'server.mjs'), 'utf8'), '上一版没留住').toBe('v1-build-old\n');
    expect(readFileSync(join(dst, '.env'), 'utf8'), '.env 被 --delete 带走了').toBe('SECRET=keepme\n');
    expect(result.stdout).toContain('健康检查通过');
  });

  it('健康检查失败：回滚恢复旧版，坏版本留在 release.failed', () => {
    healthy = false;
    const result = deploy();
    expect(result.status).toBe(1);
    expect(readFileSync(join(dst, 'server.mjs'), 'utf8'), '回滚没恢复旧版').toBe('v1-build-old\n');
    expect(readFileSync(join(dst, 'web', 'index.html'), 'utf8')).toBe('v1-index-old-content\n');
    expect(readFileSync(join(dst, 'release.failed', 'server.mjs'), 'utf8'), '坏版本没留下现场').toBe('v2-build-new-longer\n');
    expect(result.stderr).toContain('已回滚到上一版');
  });

  it('旧版独有的文件在回滚后要能恢复', () => {
    // 旧版有 legacy.mjs、新版没有：rsync --delete 会当场删掉它。只按新版产物名备份
    // 的话 release.prev 里也没有这一份，回滚后模型/路由引用的文件永久丢失。
    healthy = false;
    writeFileSync(join(dst, 'legacy.mjs'), 'v1-only\n');
    const result = deploy();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(readFileSync(join(dst, 'legacy.mjs'), 'utf8'), '旧版独有文件没恢复').toBe('v1-only\n');
  });

  it('新版独有的文件不会在回滚后残留', () => {
    // 回滚只搬 release.prev 里的名字，会让「新版新增、旧版没有」的产物留在部署目录。
    // manifest 记下这次发布了哪些名字，回滚时一并挪进 release.failed。
    healthy = false;
    writeFileSync(join(src, 'brand-new.mjs'), 'v2-only\n');
    const result = deploy();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(readFileSync(join(dst, 'server.mjs'), 'utf8')).toBe('v1-build-old\n');
    expect(readFileSync(join(dst, 'release.failed', 'brand-new.mjs'), 'utf8')).toBe('v2-only\n');
    expect(existsSync(join(dst, 'brand-new.mjs')), '新版独有的产物回滚后还在').toBe(false);
  });

  it('首次部署（线上没有产物）不谎报回滚，退出码非 0', () => {
    rmSync(join(dst, 'server.mjs'));
    rmSync(join(dst, 'web'), { recursive: true, force: true });
    healthy = false;
    const result = deploy();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('回滚失败，需要人工介入');
    expect(result.stderr, '不能谎报已回滚').not.toContain('已回滚到上一版');
  });
});
