/**
 * 昵称归一与保留身份判定。
 *
 * 单独成模块：数据库迁移要回填归一化后的昵称、app 的注册、service 的改资料
 * 都要用同一套规则。放在 service.ts 里会形成 database → service → database 的环，
 * 只能各抄一份（内联复制一旦漂移，重名判定就会出现「注册能过、改资料不能过」）。
 */
/**
 * 昵称的可比形式：去掉不可见字符 + NFKC 归一 + 转小写。
 *
 * 只做 trim 不够。实测「管理员」被保留名单拒绝，但「管理员\u200B」
 * （尾部零宽空格）、「管理员\u200D」、「管\u200B理员」都能注册成功——
 * 视觉上完全一样，等于绕过了保留身份，也给重名判定开了口子。
 * NFKC 顺带把全角、兼容字符折成标准形态（「ＡＤＭＩＮ」→「admin」）。
 */
export function normalizeNickname(nickname: string): string {
  return nickname
    // 零宽、方向控制符、BOM 等：肉眼不可见，但参与字符串比较
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u00AD]/g, '')
    .normalize('NFKC')
    .trim()
    .toLowerCase();
}

/** 昵称是否用了保留身份。注册与改资料走同一套判定。 */
export function isReservedNickname(nickname: string): boolean {
  const normalized = normalizeNickname(nickname);
  // 降级占位带 handle 后缀（`已注销用户·xxx`）以便区分不同的人，
  // 所以这里对这一个前缀额外做「开头匹配」。其余保留词仍只做整段相等：
  // 按包含判定会把「官方粉丝」「系统工程师」这类正常昵称一起挡掉。
  if (normalized.startsWith('已注销用户')) return true;
  return RESERVED_NICKNAMES.has(normalized);
}

const RESERVED_NICKNAMES = new Set([
  '官方', '管理员', 'admin', 'administrator', '客服', '版主', '小编', '系统',
  // 作者实体缺失时的降级占位。不挡住的话，任何人都能把昵称改成这个字符串，
  // 冒充「已注销」身份；而真正的降级占位反而失去区分力。
  '已注销用户',
]);
