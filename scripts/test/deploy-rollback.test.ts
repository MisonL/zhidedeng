/**
 * deploy/deploy.sh 的备份与回滚检查。
 *
 * 这个脚本此前完全没有测试，而它的回滚机制整条是假的：产物是**平铺**同步的
 * （rsync 源写的是 `release/`，带斜杠 = 同步目录内容，目标是 deploy_path 本身，
 * 所以落盘是 deploy_path/server.mjs 而不是 deploy_path/release/），脚本却备份
 * `$deploy_path/release`——那个目录从来不存在，于是 release.prev 从未被创建；
 * 健康检查失败时永远走「没有上一版」分支，而那个分支 echo 完退出码还是 0，
 * 本地 `if ssh` 判真，照样打印「已回滚到上一版」。
 *
 * 所以这里既查结构（备份对象与 rsync 布局一致、退出码非 0），也把脚本里的
 * exclude 列表**解析出来**跑一遍真实 rsync，证明 release.prev 不会被 --delete
 * 顺手删掉——改了 exclude 这条会跟着变。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

const script = readFileSync(resolve(process.cwd(), '../deploy/deploy.sh'), 'utf8');

/** 从脚本里抠出 rsync 的 --exclude 列表（含参数写法与续行）。 */
function rsyncExcludes(): string[] {
  const block = /rsync[^\n]*--delete([\s\S]*?)release\/\s*\\?\n/.exec(script);
  expect(block, '没找到 rsync --delete 那段').toBeTruthy();
  return [...(block![1].matchAll(/--exclude=(?:'([^']+)'|([^\s\\]+))/g))].map(m => m[1] ?? m[2]!);
}

describe('deploy.sh 的发布布局', () => {
  it('备份的是平铺产物名，不是 deploy_path/release 目录', () => {
    // 上一版的 bug：`if [ -d release ]` 永远为假，release.prev 从来没被创建过。
    expect(script).not.toMatch(/\[ -d release \]/);
    expect(script).toMatch(/artifacts=.*cd release/);
    expect(script).toMatch(/for name in \$artifacts/);
  });

  it('release.prev 与 release.failed 都在 --delete 的排除里', () => {
    const excludes = rsyncExcludes();
    expect(excludes, '备份目录会被 --delete 删掉，回滚无上一版').toContain('release.prev');
    expect(excludes).toContain('release.failed');
    // 运维自己放的东西也不能被 --delete 带走。
    for (const keep of ['.env', 'docker-compose.yml', 'node_modules', '.git']) {
      expect(excludes, `${keep} 会被 --delete 删掉`).toContain(keep);
    }
  });

  it('没有上一版时远端退出码非 0，本地不会谎报「已回滚」', () => {
    const rollback = script.slice(script.indexOf('echo "健康检查失败'));
    expect(rollback).toMatch(/if \[ ! -d release\.prev \][\s\S]*?exit 3/);
    // 不能再用「echo 后自然退出 0」的写法。
    expect(rollback).not.toMatch(/else echo no-previous; fi/);
  });
});

describe('deploy.sh 的备份与回滚（真实 rsync）', () => {
  it('覆盖后 release.prev 仍是旧版，回滚能恢复且坏版本留在 release.failed', () => {
    const root = mkdtempSync(join(tmpdir(), 'deploy-rb-'));
    try {
      const src = join(root, 'release');
      const dst = join(root, 'deploy_path');
      mkdirSync(join(src, 'web'), { recursive: true });
      mkdirSync(join(dst, 'web'), { recursive: true });
      writeFileSync(join(src, 'server.mjs'), 'v2-build-newer\n');
      writeFileSync(join(src, 'web', 'index.html'), 'v2-index\n');
      writeFileSync(join(dst, 'server.mjs'), 'v1-build-old\n');
      writeFileSync(join(dst, 'web', 'index.html'), 'v1-index\n');
      writeFileSync(join(dst, '.env'), 'SECRET=keepme\n');
      writeFileSync(join(dst, 'docker-compose.yml'), 'services:\n');

      // 1) 备份段（与脚本同构：按产物名平铺复制）
      const artifacts = execFileSync('ls', ['-A'], { cwd: src, encoding: 'utf8' }).trim().split(/\s+/);
      execFileSync('bash', ['-c', `
        set -e; cd ${JSON.stringify(dst)}
        rm -rf release.prev; mkdir -p release.prev; found=0
        for name in ${artifacts.join(' ')}; do
          if [ -e "$name" ]; then cp -a "$name" release.prev/; found=1; fi
        done
        if [ "$found" = 0 ]; then rm -rf release.prev; fi
      `]);

      // 2) 用**脚本里解析出来的** exclude 跑真实 rsync
      const excludes = rsyncExcludes().flatMap(e => [`--exclude=${e}`]);
      execFileSync('rsync', ['-az', '--delete', ...excludes, `${src}/`, `${dst}/`]);

      expect(readFileSync(join(dst, 'server.mjs'), 'utf8')).toBe('v2-build-newer\n');
      expect(readFileSync(join(dst, '.env'), 'utf8'), '.env 被 --delete 带走了').toBe('SECRET=keepme\n');
      expect(readFileSync(join(dst, 'release.prev', 'server.mjs'), 'utf8'), '上一版没留住').toBe('v1-build-old\n');

      // 3) 回滚段
      execFileSync('bash', ['-c', `
        set -e; cd ${JSON.stringify(dst)}
        if [ ! -d release.prev ]; then echo '没有上一版' >&2; exit 3; fi
        rm -rf release.failed; mkdir -p release.failed
        for name in $(cd release.prev && ls -A); do
          if [ -e "$name" ]; then mv "$name" release.failed/; fi
        done
        cp -a release.prev/. .
      `]);
      expect(readFileSync(join(dst, 'server.mjs'), 'utf8'), '回滚没恢复旧版').toBe('v1-build-old\n');
      expect(readFileSync(join(dst, 'web', 'index.html'), 'utf8')).toBe('v1-index\n');
      expect(readFileSync(join(dst, 'release.failed', 'server.mjs'), 'utf8'), '坏版本没留下现场').toBe('v2-build-newer\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
