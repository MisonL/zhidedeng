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
    // 零宽、方向控制符、BOM、软连字符、以及 Unicode 格式符（Cf）与控制符（Cc）。
    // 只列零宽那一撮不够：`\u0000`、`\u2065` 这类同样肉眼不可见，实测都能绕过
    // 保留身份判定注册成「管理员」。
    //
    // **U+200C（ZWNJ）与 U+200D（ZWJ）必须保留**：它们在波斯语、乌尔都语、
    // 阿拉伯语与部分印度语系里是正字法的一部分（`می‌رزا` 的 ZWNJ 决定词素边界），
    // 不是隐藏字符。一并剥掉会让这批用户的标准拼写与不带 ZWNJ 的写法判成重名，
    // 第二次注册直接吃 NICKNAME_TAKEN——那是把正常输入法输出当成攻击。
    // 保留身份判定在 isReservedNickname 里另行剥掉它们（见 compact）。
    .replace(/[\p{Cf}\p{Cc}]/gu, char => (char === '\u200C' || char === '\u200D' ? char : ''))
    // 空白字形：韩文填充符 U+3164/U+FFA0、谚文字母填充符 U+115F/U+1160、
    // 盲文空白 U+2800。它们不是 Cf，但渲染出来是一段空格，拼在保留词后面
    // 就能绕过整段相等判定。
    // U+2065 在部分 Unicode 版本里还是「未分配」（Cn），正则的 \p{Cf} 抓不到它，
    // 但它照样不可见，所以显式列出。
    .replace(/[\u115F\u1160\u3164\uFFA0\u2800\u2065]/g, '')
    .normalize('NFKC')
    .trim()
    .toLowerCase();
}

/** 昵称是否用了保留身份。注册与改资料走同一套判定。 */
export function isReservedNickname(nickname: string): boolean {
  const normalized = normalizeNickname(nickname);
  // 保留词另做一次「去空格」比较：`管 理 员`、`ad min` 这类插空白的写法
  // 在列表里看起来仍是同一个身份。只在保留词判定上这么做——如果拿它做重名
  // 判定，「John Smith」和「JohnSmith」就会被当成同一个人。
  // 顺带去掉组合附加符（Mn）：`管理员` + 一个组合重音符渲染出来仍是「管理员」，
  // 这类字符不改字面却改变比较结果。只在保留词判定上剥，不影响正常重名判定。
  //
  // ⚠️ 这里的前提是**保留词表只有 CJK 与 ASCII**：阿拉伯语、希伯来语、天城文
  // 里组合符是正确拼写的一部分（`مُحَمَّد` 去掉 Mn 就成了另一个词）。将来若把
  // 非拉丁保留词加进 RESERVED_NICKNAMES，必须先按语种收窄这一行，否则会把
  // 正常名字误判成保留身份。
  const compact = normalized
    .replace(/\s+/g, '')
    .replace(/\p{M}/gu, '')
    // ZWNJ/ZWJ 在正常昵称里是正字法字符（见 normalizeNickname），但拼在保留词
    // 中间时同样能骗过整段相等判定，所以只在这一层剥掉。
    .replace(/[\u200B\u200C\u200D\uFEFF]/gu, '');
  // 降级占位带 handle 后缀（`已注销用户·xxx`）以便区分不同的人，
  // 所以这里对这一个前缀额外做「开头匹配」。其余保留词仍只做整段相等：
  // 按包含判定会把「官方粉丝」「系统工程师」这类正常昵称一起挡掉。
  if (normalized.startsWith('已注销用户') || compact.startsWith('已注销用户')) return true;
  return RESERVED_NICKNAMES.has(normalized) || RESERVED_NICKNAMES.has(compact);
}

const RESERVED_NICKNAMES = new Set([
  '官方', '管理员', 'admin', 'administrator', '客服', '版主', '小编', '系统',
  // 作者实体缺失时的降级占位。不挡住的话，任何人都能把昵称改成这个字符串，
  // 冒充「已注销」身份；而真正的降级占位反而失去区分力。
  '已注销用户',
]);
