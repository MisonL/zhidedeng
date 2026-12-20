/**
 * 维护脚本共用的命令行参数解析。
 *
 * 只认精确的写法：`--db=<路径>`、`--db <路径>`、`--apply`。原来这些脚本用
 * `argv.includes('--apply')` 加 `argv.find(a => a.startsWith('--db='))`，
 * 于是 `--db /path.db`（空格形式）里的路径被**静默忽略**、回落到环境变量
 * DB_PATH——对会写库的脚本来说，可能因此在另一个库上执行。未知参数一律报错，
 * 不当成没看见。
 */
export interface MaintenanceArgs {
  /** 是否真的写库。默认 false（只读的 dry-run）。 */
  apply: boolean;
  /** 目标数据库路径；命令行没给时回落到环境变量 DB_PATH，都没有则为空串。 */
  dbPath: string;
}

export function parseArgs(argv: readonly string[]): MaintenanceArgs {
  const apply = argv.includes('--apply');
  let dbPath: string | undefined;
  let seenApply = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--apply') {
      if (seenApply) throw new Error('--apply 重复了');
      seenApply = true;
      continue;
    }
    if (arg === '--db') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('--db 后面要跟数据库路径');
      if (dbPath !== undefined) throw new Error('--db 重复了');
      dbPath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--db=')) {
      const value = arg.slice(5);
      if (!value) throw new Error('--db= 后面要跟数据库路径');
      if (dbPath !== undefined) throw new Error('--db 重复了');
      dbPath = value;
      continue;
    }
    throw new Error(`不认识的参数 ${arg}（可用：--db=<路径>、--db <路径>、--apply）`);
  }
  return { apply: seenApply, dbPath: dbPath ?? process.env.DB_PATH ?? '' };
}
