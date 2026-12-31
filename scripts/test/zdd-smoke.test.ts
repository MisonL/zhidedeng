/**
 * 冒烟测试：用真实 Node 进程和真实 server 跑一遍 CLI。
 *
 * 为什么需要它：单元测试用 vitest（esbuild 转译）跑，`zdd.ts` 的语法能否被
 * `node --experimental-strip-types` 直接执行它测不到；CLI 对接口响应形状的
 * 假设，用自己编的 mock 也测不出来。这两类问题让 CLI 曾经完全无法启动、
 * catalog 恒返回空，而 100 多项单测全绿。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptsDir = fileURLToPath(new URL('..', import.meta.url));
const serverDir = fileURLToPath(new URL('../../server/', import.meta.url));
const zdPath = join(scriptsDir, 'zdd.ts');
/**
 * 端口不能写死。
 *
 * 原来固定 18991：并行跑两次（本地 + CI、或两条命令同时起）时第二个 server
 * 绑不上端口直接退出，健康检查打到的却是第一个还活着的进程，于是整组用例
 * 既不像失败也不像通过——实测出现过「6 skipped」。改成启动时向系统要一个
 * 空闲端口，用完即还。
 */
let port = 0;
let base = '';

let server: ChildProcess | undefined;
let home: string;

/** 让系统分配一个空闲端口：listen(0) 拿到的端口在 close 后立刻复用，窗口极小。 */
async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const value = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => (value > 0 ? resolve(value) : reject(new Error('拿不到空闲端口'))));
    });
  });
}

/** 用真实 node 跑 CLI，返回退出码与 stdout/stderr。可选 stdin 走标准输入。 */
async function zdd(args: string[], env: Record<string, string> = {}, stdin?: string) {
  const child = spawn(process.execPath, ['--experimental-strip-types', zdPath, ...args], {
    cwd: scriptsDir,
    env: { ...process.env, ZDD_API_BASE: base, ZDD_CONFIG_HOME: home, NODE_ENV: '', ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  if (stdin !== undefined) { child.stdin.write(stdin); child.stdin.end(); }
  const code = await new Promise<number>(resolve => child.on('close', value => resolve(value ?? -1)));
  return { code, stdout, stderr };
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'zdd-smoke-'));
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--experimental-strip-types', 'src/index.ts'], {
    cwd: serverDir,
    env: { ...process.env, PORT: String(port), NODE_ENV: '' },
    // 留住最后一段 stderr：server 起不来时（迁移失败、端口被抢）报错要能说清原因，
    // 只写 'server 没能在 N 秒内就绪' 等于让人去猜。
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  server.stderr?.on('data', chunk => { stderr += chunk; });
  let exited = false;
  server.once('exit', () => { exited = true; });
  // 等健康检查就绪，最多 50 秒；进程提前退出就立刻失败，不要空等。
  //
  // 原来是 20 秒，和别的套件同时跑时偶发失败：`--experimental-strip-types` 要把
  // 整个模块图在启动时剥类型，机器负载高时这一步加上迁移和种子能超过 20 秒。
  // 这不是"偶发"该被重试盖过去的，是等待预算不够——进程真起不来会走 exited 分支
  // 立刻失败，所以放宽上限不会把真故障拖成超时。
  for (let attempt = 0; attempt < 100; attempt++) {
    if (exited) break;
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch { /* 还没起来 */ }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  server.kill('SIGKILL');
  throw new Error(`server 没能在 50 秒内就绪（端口 ${port}）${stderr ? `：${stderr.trim().slice(-500)}` : ''}`);
  // hook 的预算要比上面的等待窗口宽：等待 50 秒、hook 只给 60 秒时，边界上会先被
  // hook 掐断，我写的那句「没能在 N 秒内就绪」根本打不出来，只剩一句超时。
}, 90_000);

afterAll(async () => {
  server?.kill('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 300));
  server?.kill('SIGKILL');
  await rm(home, { recursive: true, force: true });
});

// 每条用例都要 spawn 一个 node 子进程（--experimental-strip-types 启动时要剥整个模块图），
// 默认 5s 在满载机器上会被启动耗光：本机 load 900 时「未登录时 whoami」超时假红过一次。
// 给到 30s；真挂死（子进程不退出、接口不该通）仍会红。
describe('真实进程冒烟', { timeout: 30_000 }, () => {
  it('用 node --experimental-strip-types 能启动并输出 help', async () => {
    const { code, stdout, stderr } = await zdd(['help']);
    expect(code).toBe(0);
    expect(stderr).toContain('zdd ——');
    expect(JSON.parse(stdout)).toMatchObject({ ok: true });
    // 这条要起一个真实 node 进程并做类型剥离，默认 5 秒在机器负载高时不够，
    // 会变成偶发失败。同组其他用例都给了 30 秒。
  }, 30_000);

  it('catalog 从真实接口读出非空目录', async () => {
    const { code, stdout } = await zdd(['catalog']);
    expect(code).toBe(0);
    const result = JSON.parse(stdout) as { vendors: unknown[]; models: unknown[]; stations: unknown[] };
    // 演示数据一定有厂商和模型；空数组说明解包形状又写错了。
    expect(result.vendors.length).toBeGreaterThan(0);
    expect(result.models.length).toBeGreaterThan(0);
    expect(result.stations.length).toBeGreaterThan(0);
  }, 30_000);

  it('match 能命中真实存在的模型', async () => {
    const { code, stdout } = await zdd(['match', 'GPT-4.1']);
    expect(code).toBe(0);
    const result = JSON.parse(stdout) as { matches: { slug: string }[] };
    expect(result.matches.map(model => model.slug)).toContain('gpt-4-1');
  }, 30_000);

  it('未登录时 whoami 以 5 退出', async () => {
    const { code, stdout } = await zdd(['whoami'], { ZDD_TOKEN: '' });
    expect(code).toBe(5);
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, code: 5 });
  });

  it('validate 对本地文件做校验，不联网', async () => {
    const path = join(home, 'bad.json');
    await (await import('node:fs/promises')).writeFile(path, JSON.stringify({ name: 'x', url: 'ftp://a.com/' }));
    const { code } = await zdd(['validate', path]);
    expect(code).toBe(3);
  });

  it('凭证从标准输入读：命令行里没有它，输出里也不回显', async () => {
    // `zdd login --key zd_xxx` 会把秘密留在 argv 里（同机 ps 可见、shell 历史留着）。
    // --key-stdin 走标准输入，不留痕。这里用一份无效凭证：重点是**读到了**
    // （报错应指向凭证无效，而不是「没给凭证」）且**没有回显**。
    const secret = 'zd_' + 'b'.repeat(40);
    const { code, stdout, stderr } = await zdd(['login', '--key-stdin'], {}, secret + '\n');
    expect(stderr).not.toContain(secret);
    expect(stdout).not.toContain(secret);
    // 读到了凭证（格式合法），失败点在服务端校验而不是「没读到凭证」。
    expect(JSON.parse(stdout)).toMatchObject({ ok: false });
    expect(stdout + stderr).not.toContain('用法：zdd login');
  }, 30_000);

  it('--key 仍可用，但会提示它会出现在 ps 与 shell 历史里', async () => {
    const secret = 'zd_' + 'c'.repeat(40);
    const { code, stderr } = await zdd(['login', '--key', secret]);
    expect(stderr).toContain('--key-stdin');
    expect(stderr).not.toContain(secret);
    expect(code).not.toBe(0);
  }, 30_000);

  it('未知命令不回显输入，避免误传的凭证被打到终端', async () => {
    const secret = 'zd_' + 'f'.repeat(40);
    const { code, stdout, stderr } = await zdd([secret]);
    expect(code).toBe(1);
    expect(stdout).not.toContain(secret);
    expect(stderr).not.toContain(secret);
  });
});
