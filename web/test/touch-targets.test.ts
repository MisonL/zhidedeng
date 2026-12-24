import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 粗指针（触屏）点击区域守卫。
 *
 * 口径（与 docs/spec.md「触屏点击区域」一致）：粗指针下可点控件高度 >= 44px；
 * 宽度至少 24px，空间允许时 44px（逐项宽度与例外见 spec）。这里守高度和
 * 布局相关声明的最终胜出值；具体像素与命中测试另由浏览器验证（jsdom 不做布局）。
 * 要求：头部登录/注册、搜索框、热词、投票、收藏、卡片按钮、文章元信息、
 * 提示句链接、页脚链接、输入框/下拉框、圆点/箭头等都要到 44 高；热词最窄的
 * 「API」36x44 受 16px 列间距所限。WCAG 2.5.8 的 24x24 有间距例外，那几个
 * 位置勉强算合规，但别拿例外当达标。
 *
 * 为什么现在要按层叠算，而不是像上一版那样只抓粗指针块：
 * 第 80 批复审 rev-b80b 的 P1-1——base.css / chrome.css 里的粗指针规则被后面
 * home.css / pages.css 用同等特异度压了回去（.meta-btn 34、.segment 32、
 * .text-toggle 32、.chip 32、.post-side .btn 34、@max-380 的 .tab 40），
 * 旧守卫只读 base+chrome 所以完全看不见。现在所有粗指针规则统一收在
 * src/styles/touch.css 并由 main.tsx 最后导入；本文件按真实加载顺序读取全部
 * main 样式 + 懒加载页面样式（分片 CSS 在 main CSS 之后加载），对每个目标控件
 * 做选择器匹配、特异度、!important、源顺序和 @media 求值（粗指针，
 * 390 / 320 / 1180 三档宽度），再看最终赢下来的 height / min-height / max-height /
 * display 是否满足 44px 生效条件。
 *
 * 覆盖范围（别把它当作完整 CSS 引擎）：支持仓库实际使用的后代、子代（>）与
 * 兄弟（+ / ~，兄弟保守按可能命中算）组合器、:not(...)、标签/类/属性选择器；
 * `>` 与后代都按祖先类保守近似（不精确建模父子层级，可能多算候选规则）。
 * :is()/:where()/:has()、动态伪类（:hover/:focus/:checked 等）与伪元素不参与
 * 匹配（含祖先/兄弟位置的动态伪类，按不匹配处理）。所以后写规则/更具体选择器/
 * 懒加载 CSS 把 44 压回去会变红，但用 :is() 或动态伪类隐藏的覆盖不在守卫视野里，
 * 改样式时别用它们绕开。
 *
 * 热词两边：宽度靠 padding-inline 配等值负 margin-inline（位置不动），且禁止
 * 用伪元素扩边（离下面粘性导航只有 2px，往下扩会盖住「首页/模型/社区」顶边）。
 * 登录/注册用 .nav-link 的 min-height 撑高，再用 ::after 横向左右各扩 8px 补宽度；
 * ≤380px 时 .nav-auth 间距收到 4px，扩幅收到 5px 以免重叠。
 *
 * 为什么是读 CSS 源文件而不是量计算样式：jsdom 不解析 `@media (pointer: coarse)`
 * 也不做布局，仓库没有 Playwright/真浏览器那层。所以这条守的是「规则写对且在
 * 真实层叠里赢」；真实设备/模拟器验证记录见 PR #12 第 81–83 批与提交记录。
 */

type Scenario = { width: number; coarse: boolean };

type Decl = {
  prop: string;
  value: string;
  important: boolean;
  index: number;
};

type Rule = {
  file: string;
  media: string[];
  selectors: string[];
  decls: Decl[];
  order: number;
};

type Candidate = {
  value: string;
  important: boolean;
  specificity: [number, number, number];
  order: number;
  source: string;
};

type Target = {
  name: string;
  tag: string;
  classes: string[];
  ancestors: string[];
  attrs?: Record<string, string>;
};

const SRC_DIR = join(process.cwd(), 'src');
const STYLES_DIR = join(SRC_DIR, 'styles');
const SCENARIOS: Scenario[] = [
  { width: 390, coarse: true },
  { width: 320, coarse: true },
  { width: 1180, coarse: true },
];

// ---------------------------------------------------------------------------
// CSS 读取与解析
// ---------------------------------------------------------------------------

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 顶层切分：忽略括号、方括号和引号里的分隔符（:not(...) 里也有逗号）。 */
function splitTopLevel(text: string, separator: string): string[] {
  const out: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === separator && depthParen === 0 && depthBracket === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

const splitSelectors = (prelude: string) => splitTopLevel(prelude, ',').map((s) => s.trim()).filter(Boolean);

const findBlockEnd = (text: string, open: number): number => {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('CSS 花括号不配对');
};

const findParenEnd = (text: string, open: number): number => {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('CSS 括号不配对');
};

function parseDecls(body: string): Decl[] {
  const decls: Decl[] = [];
  splitTopLevel(body, ';').forEach((part, index) => {
    const raw = part.trim();
    if (!raw || raw.startsWith('@')) return;
    const colon = raw.indexOf(':');
    if (colon === -1) return;
    const prop = raw.slice(0, colon).trim().toLowerCase();
    if (!prop) return;
    let value = raw.slice(colon + 1).trim();
    const important = /!important\s*$/i.test(value);
    if (important) value = value.replace(/\s*!important\s*$/i, '').trim();
    decls.push({ prop, value, important, index });
  });
  return decls;
}

function collectRules(
  css: string,
  file: string,
  media: string[],
  out: Rule[],
  counter: { n: number },
): void {
  let i = 0;
  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i]!)) i++;
    if (i >= css.length) break;
    const open = css.indexOf('{', i);
    if (open === -1) break;
    const prelude = css.slice(i, open).trim();
    const close = findBlockEnd(css, open);
    const body = css.slice(open + 1, close);
    if (prelude.startsWith('@')) {
      const head = /^@([\w-]+)/.exec(prelude)?.[1]?.toLowerCase() ?? '';
      if (head === 'media') {
        collectRules(body, file, [...media, prelude.replace(/^@media\s*/i, '')], out, counter);
      } else if (head === 'supports' || head === 'layer' || head === 'container') {
        // 条件/分组块按「可能生效」收进来，宁可多算一层层叠，别漏掉覆盖。
        collectRules(body, file, media, out, counter);
      }
      // @keyframes / @font-face 等不产生元素尺寸规则。
    } else {
      out.push({
        file,
        media,
        selectors: splitSelectors(prelude),
        decls: parseDecls(body),
        order: counter.n++,
      });
    }
    i = close + 1;
  }
}

/** 按 main.tsx 的真实导入顺序取 main 样式，再把未被 main 导入的页面/懒加载 CSS
 *  接在后面（分片 CSS 的 <link> 在运行时追加，排在 main CSS 之后，按最坏情况算）。 */
function loadStyles(): { rules: Rule[]; mainImports: string[]; allFiles: string[] } {
  const main = readFileSync(join(SRC_DIR, 'main.tsx'), 'utf8');
  const mainImports = [...main.matchAll(/import\s+['"](\.\/styles\/[^'"]+)['"]/g)]
    .map((m) => m[1]!.replace('./', ''));
  const mainSet = new Set(mainImports);
  const allFiles = readdirSync(STYLES_DIR, { recursive: true })
    .filter((file): file is string => typeof file === 'string' && file.endsWith('.css'))
    .map((file) => `styles/${file.replaceAll('\\', '/')}`)
    .sort();
  const ordered = [...mainImports, ...allFiles.filter((f) => !mainSet.has(f))];
  const rules: Rule[] = [];
  const counter = { n: 0 };
  for (const file of ordered) {
    const full = file.startsWith('styles/') ? file : `styles/${file}`;
    collectRules(stripComments(readFileSync(join(SRC_DIR, full), 'utf8')), full, [], rules, counter);
  }
  return { rules, mainImports, allFiles };
}

const { rules, mainImports, allFiles } = loadStyles();

// ---------------------------------------------------------------------------
// @media 求值（只实现仓库里用到的特性；未知条件按不生效算）
// ---------------------------------------------------------------------------

const pxNumber = (value: string): number | null => {
  const m = /^(-?\d*\.?\d+)px$/i.exec(value.trim());
  return m ? Number(m[1]) : null;
};

function mediaMatches(media: string[], scenario: Scenario): boolean {
  return media.every((query) => {
    const alternatives = splitTopLevel(query, ',');
    return alternatives.some((alternative) => {
      const parts = alternative.split(/\band\b/i);
      return parts.every((part) => {
        const text = part.trim().toLowerCase();
        if (!text) return true;
        if (text === 'screen' || text === 'all') return true;
        if (text === 'print') return false;
        const features = [...text.matchAll(/\(\s*([\w-]+)\s*:\s*([^)]+?)\s*\)/g)];
        if (features.length === 0) return false;
        return features.every(([, rawName, rawValue]) => {
          const name = rawName!;
          const value = rawValue!.trim();
          switch (name) {
            case 'pointer':
              return scenario.coarse ? value === 'coarse' : value === 'fine';
            case 'hover':
              return scenario.coarse ? value === 'none' : value === 'hover';
            case 'prefers-reduced-motion':
              return value !== 'reduce';
            case 'prefers-color-scheme':
              return value === 'light';
            case 'max-width': {
              const n = pxNumber(value);
              return n !== null && scenario.width <= n;
            }
            case 'min-width': {
              const n = pxNumber(value);
              return n !== null && scenario.width >= n;
            }
            default:
              return false;
          }
        });
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 选择器解析、匹配、特异度
// ---------------------------------------------------------------------------

type ElementLike = { tag: string; classes: string[]; attrs: Record<string, string> };

type Combinator = ' ' | '>' | '+' | '~';

type ParsedSelector = { compounds: Compound[]; combinators: Combinator[] };

type Compound = {
  tag: string | null;
  classes: string[];
  attrs: { name: string; value: string | null }[];
  nots: ParsedSelector[];
  stateful: boolean;
  pseudoElement: boolean;
};

const readIdent = (text: string, start: number): [string, number] => {
  let i = start;
  while (i < text.length && /[\w-]/.test(text[i]!)) i++;
  return [text.slice(start, i), i];
};

function parseCompound(text: string): Compound {
  const compound: Compound = { tag: null, classes: [], attrs: [], nots: [], stateful: false, pseudoElement: false };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (/\s/.test(ch) || ch === '>' || ch === '+' || ch === '~') {
      i++;
      continue;
    }
    if (ch === '*') {
      i++;
      continue;
    }
    if (ch === '#') {
      const [, next] = readIdent(text, i + 1);
      i = next;
      continue;
    }
    if (ch === '.') {
      const [name, next] = readIdent(text, i + 1);
      if (name) compound.classes.push(name);
      i = next;
      continue;
    }
    if (ch === '[') {
      const close = text.indexOf(']', i);
      if (close === -1) {
        i++;
        continue;
      }
      const inner = text.slice(i + 1, close).trim();
      const m = /^([\w-]+)\s*(?:=\s*['"]?([^'"\]]*)['"]?)?$/.exec(inner);
      if (m) compound.attrs.push({ name: m[1]!.toLowerCase(), value: m[2] !== undefined ? m[2].trim() : null });
      i = close + 1;
      continue;
    }
    if (ch === ':') {
      if (text[i + 1] === ':') {
        const [, next] = readIdent(text, i + 2);
        compound.pseudoElement = true;
        i = next;
        continue;
      }
      const [name, next] = readIdent(text, i + 1);
      if ((name === 'not' || name === 'is' || name === 'where' || name === 'has') && text[next] === '(') {
        const close = findParenEnd(text, next);
        const inner = text.slice(next + 1, close);
        if (name === 'not') {
          for (const innerSelector of splitSelectors(inner)) {
            const parsed = parseSelector(innerSelector);
            if (parsed) compound.nots.push(parsed);
          }
        } else {
          // 其它函数伪类不参与样式尺寸判定，按非静态处理。
          compound.stateful = true;
        }
        i = close + 1;
        continue;
      }
      compound.stateful = true;
      i = next;
      if (text[i] === '(') i = findParenEnd(text, i) + 1;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      const [name, next] = readIdent(text, i);
      compound.tag = name.toLowerCase();
      i = next;
      continue;
    }
    i++;
  }
  return compound;
}

function matchCompound(compound: Compound, el: ElementLike): boolean {
  if (compound.stateful || compound.pseudoElement) return false;
  if (compound.tag && compound.tag !== '*' && compound.tag !== el.tag) return false;
  if (!compound.classes.every((cls) => el.classes.includes(cls))) return false;
  for (const attr of compound.attrs) {
    if (attr.value === null) {
      if (!(attr.name in el.attrs)) return false;
    } else if (el.attrs[attr.name] !== attr.value) {
      return false;
    }
  }
  for (const innerSelector of compound.nots) {
    if (innerSelector.compounds.length !== 1) continue;
    if (matchCompound(innerSelector.compounds[0]!, el)) return false;
  }
  return true;
}

/**
 * 解析选择器为「复合选择器列表 + 组合器列表」。组合器 combinators[i] 连接
 * compounds[i] 与 compounds[i+1]；括号/方括号/引号里的空白和符号不拆。
 */
function parseSelector(selector: string): ParsedSelector | null {
  const parts: string[] = [];
  const combinators: Combinator[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quote: string | null = null;
  let current = '';
  let pending: Combinator | null = null;
  const flush = () => {
    const text = current.trim();
    current = '';
    if (!text) return;
    if (parts.length > 0) combinators.push(pending ?? ' ');
    pending = null;
    parts.push(text);
  };
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\') {
        current += selector[++i] ?? '';
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket--;
    if (depthParen === 0 && depthBracket === 0) {
      if (ch === '>' || ch === '+' || ch === '~') {
        flush();
        pending = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        flush();
        continue;
      }
    }
    current += ch;
  }
  flush();
  if (parts.length === 0) return null;
  return { compounds: parts.map(parseCompound), combinators };
}

function ancestorMatchesTarget(compound: Compound, target: Target): boolean {
  if (compound.pseudoElement || compound.stateful) return false;
  // Target 只记录祖先类名，不记录祖先标签/属性；祖先的标签/属性按可能命中算，
  // 宁可把候选规则多算进来（层叠更严格），也别漏掉覆盖。
  if (!compound.classes.every((cls) => target.ancestors.includes(cls))) return false;
  for (const innerSelector of compound.nots) {
    if (innerSelector.compounds.length !== 1) continue;
    const inner = innerSelector.compounds[0]!;
    if (inner.pseudoElement || inner.classes.length === 0) continue;
    if (inner.classes.every((cls) => target.ancestors.includes(cls))) return false;
  }
  return true;
}

function selectorMatchesTarget(selector: string, target: Target): boolean {
  const parsed = parseSelector(selector);
  if (!parsed) return false;
  const { compounds, combinators } = parsed;
  const last = compounds[compounds.length - 1]!;
  if (!matchCompound(last, { tag: target.tag, classes: target.classes, attrs: target.attrs ?? {} })) return false;
  for (let i = compounds.length - 2; i >= 0; i--) {
    const comb = combinators[i]!;
    const compound = compounds[i]!;
    if (comb === ' ' || comb === '>') {
      if (!ancestorMatchesTarget(compound, target)) return false;
    } else if (compound.pseudoElement || compound.stateful) {
      // 兄弟节点没有建模：+ / ~ 保守按可能命中算，但不接受伪元素/动态伪类做兄弟。
      return false;
    }
  }
  return true;
}

function specificity(selector: string): [number, number, number] {
  let a = 0;
  let b = 0;
  let c = 0;
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i]!;
    if (/\s/.test(ch) || ch === '>' || ch === '+' || ch === '~') {
      i++;
      continue;
    }
    if (ch === '*') {
      i++;
      continue;
    }
    if (ch === '#') {
      const [, next] = readIdent(selector, i + 1);
      a++;
      i = next;
      continue;
    }
    if (ch === '.') {
      const [, next] = readIdent(selector, i + 1);
      b++;
      i = next;
      continue;
    }
    if (ch === '[') {
      const close = selector.indexOf(']', i);
      b++;
      i = close === -1 ? i + 1 : close + 1;
      continue;
    }
    if (ch === ':') {
      if (selector[i + 1] === ':') {
        const [, next] = readIdent(selector, i + 2);
        c++;
        i = next;
        continue;
      }
      const [name, next] = readIdent(selector, i + 1);
      if ((name === 'not' || name === 'is' || name === 'has' || name === 'where') && selector[next] === '(') {
        const close = findParenEnd(selector, next);
        if (name !== 'where') {
          const specs = splitSelectors(selector.slice(next + 1, close)).map(specificity);
          specs.sort((x, y) => y[0] - x[0] || y[1] - x[1] || y[2] - x[2]);
          const top = specs[0];
          if (top) {
            a += top[0];
            b += top[1];
            c += top[2];
          }
        }
        i = close + 1;
        continue;
      }
      b++;
      i = next;
      if (selector[i] === '(') i = findParenEnd(selector, i) + 1;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      const [, next] = readIdent(selector, i);
      c++;
      i = next;
      continue;
    }
    i++;
  }
  return [a, b, c];
}

// ---------------------------------------------------------------------------
// 层叠
// ---------------------------------------------------------------------------

const better = (candidate: Candidate, previous: Candidate | undefined): boolean => {
  if (!previous) return true;
  if (candidate.important !== previous.important) return candidate.important;
  for (let i = 0; i < 3; i++) {
    if (candidate.specificity[i] !== previous.specificity[i]) {
      return candidate.specificity[i]! > previous.specificity[i]!;
    }
  }
  return candidate.order > previous.order;
};

type Pseudo = 'before' | 'after';

function matchRuleSelector(selector: string, target: Target, pseudo?: Pseudo): boolean {
  const trimmed = selector.trim();
  if (!pseudo) {
    if (trimmed.includes('::')) return false;
    return selectorMatchesTarget(trimmed, target);
  }
  const suffix = `::${pseudo}`;
  if (!trimmed.endsWith(suffix)) return false;
  const base = trimmed.slice(0, -suffix.length).trim();
  if (!base || base.includes('::')) return false;
  return selectorMatchesTarget(base, target);
}

/** 命中的规则与声明；selector 用来算特异度，decl 保留原始顺序做层叠比较。 */
function winnersFor(target: Target, scenario: Scenario, pseudo?: Pseudo): Map<string, Candidate> {
  const winners = new Map<string, Candidate>();
  for (const rule of rules) {
    if (!mediaMatches(rule.media, scenario)) continue;
    const matchedSelectors = rule.selectors.filter((selector) => matchRuleSelector(selector, target, pseudo));
    if (matchedSelectors.length === 0) continue;
    const spec = matchedSelectors.map(specificity).sort((x, y) => y[0] - x[0] || y[1] - x[1] || y[2] - x[2])[0]!;
    for (const decl of rule.decls) {
      const candidate: Candidate = {
        value: decl.value,
        important: decl.important,
        specificity: spec,
        order: rule.order + decl.index / 1000,
        source: `${rule.file}:${rule.order} ${matchedSelectors[0]} { ${decl.prop}: ${decl.value} }`,
      };
      if (better(candidate, winners.get(decl.prop))) winners.set(decl.prop, candidate);
    }
  }
  return winners;
}

const ALIASES: Record<string, string> = {
  'min-block-size': 'min-height',
  'block-size': 'height',
};

function propertyWinner(winners: Map<string, Candidate>, prop: string): Candidate | undefined | null {
  const candidates: Candidate[] = [];
  for (const [key, cand] of winners) {
    const canonical = ALIASES[key] ?? key;
    if (canonical === prop) candidates.push(cand);
  }
  return candidates.sort((x, y) => (better(x, y) ? 1 : -1))[0];
}

// ---------------------------------------------------------------------------
// 盒模型四边解析（shorthand / 物理 / 逻辑属性、1-4 值、!important、层叠）
// ---------------------------------------------------------------------------

type Side = 'top' | 'right' | 'bottom' | 'left';
type BoxKind = 'padding' | 'margin' | 'inset';

const SIDES: Side[] = ['top', 'right', 'bottom', 'left'];

const sideLonghands: Record<BoxKind, Record<Side, string[]>> = {
  padding: {
    top: ['padding-top', 'padding-block-start'],
    right: ['padding-right', 'padding-inline-end'],
    bottom: ['padding-bottom', 'padding-block-end'],
    left: ['padding-left', 'padding-inline-start'],
  },
  margin: {
    top: ['margin-top', 'margin-block-start'],
    right: ['margin-right', 'margin-inline-end'],
    bottom: ['margin-bottom', 'margin-block-end'],
    left: ['margin-left', 'margin-inline-start'],
  },
  inset: {
    top: ['top', 'inset-block-start'],
    right: ['right', 'inset-inline-end'],
    bottom: ['bottom', 'inset-block-end'],
    left: ['left', 'inset-inline-start'],
  },
};

function parseLength(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '0') return 0;
  const m = /^(-?\d*\.?\d+)px$/i.exec(trimmed);
  return m ? Number(m[1]) : null;
}

/** CSS 1-4 值展开成 [top, right, bottom, left]；任一值不是 px/0 则返回 null（不猜）。 */
function expandQuad(value: string): [number, number, number, number] | null {
  const parts = splitTopLevel(value.trim(), ' ').flatMap((p) => p.trim().split(/\s+/)).filter(Boolean);
  const nums = parts.map(parseLength);
  if (nums.some((n) => n === null)) return null;
  const [a, b, c, d] = nums as number[];
  if (parts.length === 1) return [a!, a!, a!, a!];
  if (parts.length === 2) return [a!, b!, a!, b!];
  if (parts.length === 3) return [a!, b!, c!, b!];
  if (parts.length === 4) return [a!, b!, c!, d!];
  return null;
}

function expandAxis(value: string): [number, number] | null {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  const nums = parts.map(parseLength);
  if (nums.some((n) => n === null)) return null;
  if (parts.length === 1) return [nums[0]!, nums[0]!];
  if (parts.length === 2) return [nums[0]!, nums[1]!];
  return null;
}

function resolveBox(target: Target, kind: BoxKind, scenario: Scenario, pseudo?: Pseudo): Record<Side, number | null> {
  const candidates: Record<Side, Candidate | undefined> = { top: undefined, right: undefined, bottom: undefined, left: undefined };
  const push = (side: Side, value: string, decl: Decl, rule: Rule, selector: string) => {
    const cand: Candidate = {
      value,
      important: decl.important,
      specificity: specificity(selector),
      order: rule.order + decl.index / 1000,
      source: `${rule.file}:${rule.order} ${selector} { ${decl.prop}: ${decl.value} }`,
    };
    if (better(cand, candidates[side])) candidates[side] = cand;
  };
  for (const rule of rules) {
    if (!mediaMatches(rule.media, scenario)) continue;
    const matchedSelectors = rule.selectors.filter((selector) => matchRuleSelector(selector, target, pseudo));
    if (matchedSelectors.length === 0) continue;
    const selector = matchedSelectors[0]!;
    for (const decl of rule.decls) {
      const p = decl.prop;
      for (const side of SIDES) {
        if (sideLonghands[kind][side].includes(p)) {
          push(side, decl.value, decl, rule, selector);
        }
      }
      if (p === kind) {
        const quad = expandQuad(decl.value);
        if (quad) {
          push('top', `${quad[0]}px`, decl, rule, selector);
          push('right', `${quad[1]}px`, decl, rule, selector);
          push('bottom', `${quad[2]}px`, decl, rule, selector);
          push('left', `${quad[3]}px`, decl, rule, selector);
        }
      }
      const axis = /^(padding|margin|inset)-(block|inline)$/.exec(p);
      if (axis && axis[1] === kind) {
        const pair = expandAxis(decl.value);
        if (pair) {
          if (axis[2] === 'block') {
            push('top', `${pair[0]}px`, decl, rule, selector);
            push('bottom', `${pair[1]}px`, decl, rule, selector);
          } else {
            push('left', `${pair[0]}px`, decl, rule, selector);
            push('right', `${pair[1]}px`, decl, rule, selector);
          }
        }
      }
    }
  }
  const result = { top: null as number | null, right: null as number | null, bottom: null as number | null, left: null as number | null };
  for (const side of SIDES) {
    const cand = candidates[side];
    if (!cand) continue;
    const n = parseLength(cand.value);
    // 赢下来的值解析不了（如 var(--x)）按「未达标」处理，不要静默跳过。
    result[side] = n;
  }
  return result;
}

// ---------------------------------------------------------------------------
// 目标清单与断言辅助
// ---------------------------------------------------------------------------

const target = (
  name: string,
  tag: string,
  classes: string[],
  ancestors: string[],
  attrs?: Record<string, string>,
): Target => ({ name, tag, classes, ancestors, attrs });

const TARGETS: Target[] = [
  target('品牌首页', 'a', ['brand'], []),
  target('跳转链接', 'a', ['skip-link'], []),
  target('主导航链接', 'a', ['nav-link'], ['nav-group']),
  target('登录/注册', 'a', ['nav-link'], ['nav-auth', 'nav-right']),
  target('热词', 'a', [], ['hot-searches']),
  target('搜索输入框', 'input', [], ['search-form'], { type: 'search' }),
  target('搜索按钮', 'button', [], ['search-form']),
  target('分享下拉链接', 'a', [], ['share-popup']),
  target('分享下拉按钮', 'button', [], ['share-popup']),
  target('.btn（筛选）', 'button', ['btn', 'btn-ghost'], ['inline-search']),
  target('.btn（空态动作）', 'a', ['btn', 'btn-ghost'], ['state']),
  target('.btn-small（评论提交）', 'button', ['btn', 'btn-red', 'btn-small'], ['comment-form']),
  target('.post-side .btn（去看看）', 'a', ['btn', 'btn-red', 'btn-small'], ['post-side', 'post-foot', 'post-card']),
  target('.meta-btn（收藏）', 'button', ['meta-btn', 'fav-btn'], ['post-foot']),
  target('.meta-btn（评论）', 'a', ['meta-btn'], ['post-foot']),
  target('.text-btn', 'button', ['text-btn'], ['comment-actions']),
  target('.text-toggle', 'button', ['text-toggle'], []),
  target('.tab', 'button', ['tab'], ['tabs']),
  target('.segment（站点排序）', 'button', ['segment'], ['segmented']),
  target('.feed-head .segment', 'button', ['segment'], ['feed-head']),
  target('button.tag', 'button', ['tag'], ['tags']),
  target('a.tag', 'a', ['tag'], []),
  target('.chip（厂商筛选）', 'button', ['chip'], ['chip-row']),
  target('.chip-placeholder（骨架）', 'span', ['chip', 'chip-placeholder'], ['chip-row']),
  target('.password-toggle', 'button', ['password-toggle'], ['password-input']),
  target('.kind-option span', 'span', [], ['kind-option', 'kind-picker']),
  target('.avatar-option', 'button', ['avatar-option'], []),
  target('文本输入框', 'input', [], ['inline-search'], { type: 'text' }),
  target('密码输入框', 'input', [], ['password-input'], { type: 'password' }),
  target('下拉选择', 'select', [], ['filter-bar']),
  target('多行输入', 'textarea', [], ['comment-form']),
  target('.vote-group', 'div', ['vote-group'], ['post-foot']),
  target('.vote-btn', 'button', ['vote-btn', 'vote-up'], ['vote-group']),
  target('.article-meta a', 'a', [], ['article-meta', 'article-head']),
  target('a.post-source', 'a', ['post-source'], ['article-meta']),
  target('.post-title a', 'a', [], ['post-title', 'post-body']),
  target('.banner-cta', 'a', ['banner-cta'], ['banner']),
  target('.banner-arrow', 'button', ['banner-arrow', 'banner-prev'], ['banner']),
  target('.banner-dot', 'button', ['banner-dot'], ['banner-dots']),
  target('.mini-dot', 'button', ['mini-dot'], ['mini-dots']),
  target('.user-links a', 'a', [], ['user-links']),
  target('.checkin-btn', 'button', ['btn', 'checkin-btn'], ['user-links']),
  target('.guest-checkin', 'button', ['btn', 'btn-ghost', 'guest-checkin'], []),
  target('.module-more', 'a', ['module-more'], ['module-head']),
  target('.section-more', 'a', ['section-more'], ['section-title']),
  target('.side-list a', 'a', [], ['side-list']),
  target('.side-stations a', 'a', [], ['side-stations']),
  target('.share-list a', 'a', [], ['share-list']),
  target('.vendor-models a', 'a', [], ['vendor-models']),
  target('.footer-links a', 'a', [], ['footer-links']),
  target('.data-table th a', 'a', [], ['data-table', 'table-scroll']),
  target('.data-table td a', 'a', [], ['data-table', 'table-scroll']),
  target('.vendor-link', 'a', ['vendor-link'], ['vendor-list']),
];

const heightProblem = (t: Target, scenario: Scenario): string | null => {
  const winners = winnersFor(t, scenario);
  const minHeight = propertyWinner(winners, 'min-height');
  const height = propertyWinner(winners, 'height');
  const minNum = minHeight ? parseLength(minHeight.value) : null;
  const heightNum = height ? parseLength(height.value) : null;
  // CSS 里 height 和 min-height 同时存在时，使用高度是 max(min-height, height)。
  const effective = Math.max(minNum ?? 0, heightNum ?? 0);
  if (minNum === null && heightNum === null) {
    return `${t.name} 在 ${scenario.width}px 粗指针下没有高度规则`;
  }
  const maxHeight = propertyWinner(winners, 'max-height');
  const maxNum = maxHeight ? parseLength(maxHeight.value) : null;
  if (maxNum !== null && maxNum < 44) {
    return `${t.name} 在 ${scenario.width}px 粗指针下被 max-height:${maxNum}px 压到 44 以下（@ ${maxHeight?.source ?? '-'}）`;
  }
  const display = propertyWinner(winners, 'display');
  if ((t.tag === 'a' || t.tag === 'span') && (!display || display.value.trim() === 'inline')) {
    return `${t.name} 在 ${scenario.width}px 粗指针下 display 是 ${display?.value.trim() ?? '未声明（默认 inline）'}，height/min-height 不生效（@ ${display?.source ?? '-'}）`;
  }
  if (effective < 44) {
    return `${t.name} 在 ${scenario.width}px 粗指针下只有 ${effective}px（min-height=${minHeight?.value ?? '无'} @ ${minHeight?.source ?? '-'}；height=${height?.value ?? '无'} @ ${height?.source ?? '-'}）`;
  }
  return null;
};

describe('触屏点击区域', () => {
  it('main.tsx 把 touch.css 放在所有样式之后导入', () => {
    expect(mainImports.length).toBeGreaterThan(0);
    expect(mainImports[mainImports.length - 1]).toBe('styles/touch.css');
  });

  it('粗指针规则只有 touch.css 一处来源', () => {
    const offenders = allFiles.filter((file) => {
      const css = stripComments(readFileSync(join(SRC_DIR, file), 'utf8'));
      return /pointer\s*:\s*coarse/i.test(css) && file !== 'styles/touch.css';
    });
    expect(offenders, '粗指针规则散落在别的文件里，会被后面的层叠覆盖').toEqual([]);
  });

  it('390px、320px、1180px 粗指针下所有控件的最终高度都 >= 44', () => {
    const problems: string[] = [];
    for (const scenario of SCENARIOS) {
      for (const t of TARGETS) {
        const problem = heightProblem(t, scenario);
        if (problem) problems.push(problem);
      }
    }
    expect(problems, '这些控件在真实层叠里没到 44px 高').toEqual([]);
  });

  it('热词宽度靠 padding-inline 配等值负 margin-inline，位置不动', () => {
    const hot = target('热词', 'a', [], ['hot-searches']);
    for (const scenario of SCENARIOS) {
      const padding = resolveBox(hot, 'padding', scenario);
      const margin = resolveBox(hot, 'margin', scenario);
      expect(padding.left, `${scenario.width}px 下热词没有 padding-inline`).not.toBeNull();
      expect(padding.right).not.toBeNull();
      const pad = padding.left!;
      expect(pad, '热词横向内边距至少 8px').toBeGreaterThanOrEqual(8);
      expect(padding.right, '热词 padding-inline 两边要相等').toBe(pad);
      expect(margin.left, '热词扩宽必须配等值负 margin-inline（否则排版位移）').toBe(-pad);
      expect(margin.right).toBe(-pad);
    }
  });

  it('热词不许用伪元素扩边（会盖住粘性导航的顶边）', () => {
    const offenders = rules
      .flatMap((rule) => rule.selectors)
      .filter((selector) => /^\.hot-searches(?:\s[^{}]*)?::(?:before|after)$/.test(selector.trim()));
    expect(offenders, '热词又冒出伪元素扩边了').toEqual([]);
  });

  it('登录/注册用 min-height 撑高 + ::after 横向补宽，且定位锚点存在', () => {
    const auth = target('登录/注册', 'a', ['nav-link'], ['nav-auth', 'nav-right']);
    for (const scenario of SCENARIOS) {
      const base = winnersFor(auth, scenario);
      expect(base.get('position')?.value, '登录/注册需要 position:relative 作为伪元素定位锚点').toBe('relative');
      const pseudo = winnersFor(auth, scenario, 'after');
      const content = pseudo.get('content')?.value;
      expect(content, '登录/注册缺少 ::after 命中区').toBeDefined();
      expect(content, '登录/注册 ::after 的 content 不能是 none/normal').not.toMatch(/^(none|normal)$/i);
      expect(pseudo.get('position')?.value, '登录/注册 ::after 必须是绝对定位').toMatch(/^(absolute|fixed)$/);
      const inset = resolveBox(auth, 'inset', scenario, 'after');
      const expectedInset = scenario.width <= 380 ? -5 : -8;
      expect(inset.left, `登录/注册 ::after 横向扩展在 ${scenario.width}px 应为 ${expectedInset}px（≤380 收窄到 5px 防重叠）`).toBe(expectedInset);
      expect(inset.right!, `登录/注册 ::after 横向扩展在 ${scenario.width}px 应为 ${expectedInset}px（≤380 收窄到 5px 防重叠）`).toBe(expectedInset);
      expect(inset.top, '纵向扩展不能越出导航栏（inset 不能为正）').not.toBeNull();
      expect(inset.top!).toBeLessThanOrEqual(0);
      expect(inset.bottom!).toBeLessThanOrEqual(0);
    }
  });

  it('守卫能匹配 > 组合器（懒加载 CSS 用 .chip-row > .chip 覆盖也会参与层叠）', () => {
    const chip = target('.chip', 'button', ['chip'], ['chip-row']);
    expect(selectorMatchesTarget('.chip-row > .chip', chip), '子代组合器选择器应命中目标').toBe(true);
    expect(specificity('.chip-row > .chip'), '(.chip-row > .chip) 特异度应高于 .chip').toEqual([0, 2, 0]);
    expect(selectorMatchesTarget('.wrong-ancestor > .chip', chip), '祖先类不匹配时不能命中').toBe(false);
    expect(selectorMatchesTarget('.chip-row:hover > .chip', chip), '动态伪类不参与匹配').toBe(false);
    expect(selectorMatchesTarget('.chip-row + .chip', chip), '兄弟组合器保守按可能命中算').toBe(true);
  });

  it('宽屏粗指针下首页用户卡不锁 440px 高，分享列表不会被裁', () => {
    const card = target('.user-card', 'div', ['user-card'], ['hero-grid']);
    const wide: Scenario = { width: 1180, coarse: true };
    const winners = winnersFor(card, wide);
    expect(selectorMatchesTarget('.hero-grid > *', card)).toBe(true);
    expect(selectorMatchesTarget('.hero-grid:hover > .user-card', card), '动态伪类不参与匹配').toBe(false);
    expect(propertyWinner(winners, 'height')?.value, '宽屏粗指针下 .hero-grid 子项必须放开固定 440px 高').toBe('auto');
    expect(propertyWinner(winners, 'min-height')?.value, '宽屏粗指针下三栏仍保留 440px 最低高度').toBe('440px');
    const flyout = target('.vendor-flyout', 'div', ['vendor-flyout'], ['vendor-item', 'vendor-list', 'vendor-nav', 'hero-grid']);
    expect(propertyWinner(winnersFor(flyout, wide), 'height')?.value, '厂商浮层高度要跟随被 stretch 的厂商栏').toBe('100%');
  });

  it('提示句/元信息里的行内链接用纵向 padding 扩大命中区，不改行盒高度', () => {
    const hints = [
      target('.hint a', 'a', [], ['hint']),
      target('.state a', 'a', [], ['state']),
      target('.page-sub a', 'a', [], ['page-sub']),
      target('.metrics dd a', 'a', [], ['metrics']),
      target('.demo-notice a', 'a', [], ['demo-notice']),
    ];
    for (const scenario of SCENARIOS) {
      for (const t of hints) {
        const padding = resolveBox(t, 'padding', scenario);
        expect(padding.top, `${t.name} 在 ${scenario.width}px 下没有纵向 padding`).not.toBeNull();
        expect(padding.bottom).not.toBeNull();
        expect(padding.top!, `${t.name} 纵向 padding 至少 15px（约 15px 字高 + 30px = 45px 命中高）`).toBeGreaterThanOrEqual(15);
        expect(padding.bottom!).toBeGreaterThanOrEqual(15);
      }
    }
  });

  it('横幅圆点的负 margin 不会被 overflow 裁掉命中区', () => {
    const dot = target('.banner-dot', 'button', ['banner-dot'], ['banner-dots']);
    const dots = target('.banner-dots', 'div', ['banner-dots'], ['banner']);
    for (const scenario of SCENARIOS) {
      const margin = resolveBox(dot, 'margin', scenario);
      expect(margin.top, 'banner 圆点需要负 margin-block 压缩占位').not.toBeNull();
      expect(margin.top!).toBeLessThanOrEqual(-10);
      expect(margin.bottom!).toBeLessThanOrEqual(-10);
      const container = winnersFor(dots, scenario);
      const bottom = container.get('bottom');
      expect(bottom, 'banner 圆点容器缺少 bottom 定位').toBeDefined();
      const bottomNum = parseLength(bottom!.value);
      expect(bottomNum, '圆点容器 bottom 至少要留出负 margin 的 10px，否则下半截被 overflow:hidden 裁掉').not.toBeNull();
      expect(bottomNum!).toBeGreaterThanOrEqual(10);
    }
  });

  it('粗指针输入控件字号 ≥16（iOS 防聚焦自动缩放，宽屏平板也覆盖）', () => {
    // body 是 400 14px：没有显式规则时，text 输入/select/textarea/搜索框在 >760px
    // 会落回 14px，iOS Safari 聚焦时把整页放大且失焦不还原；≤760 已由 pages/chrome.css
    // 定到 16，touch.css 在 coarse 下统一兜底。这里要求三档粗指针都赢到 ≥16 的显式字号。
    const controls = [
      target('文本输入框', 'input', [], ['inline-search'], { type: 'text' }),
      target('密码输入框', 'input', [], ['password-input'], { type: 'password' }),
      target('搜索输入框', 'input', [], ['search-form'], { type: 'search' }),
      target('评论输入框', 'textarea', [], ['comment-form']),
      target('厂商筛选', 'select', [], ['feed-filters']),
    ];
    for (const scenario of SCENARIOS) {
      for (const ctl of controls) {
        const cand = propertyWinner(winnersFor(ctl, scenario), 'font-size');
        const px = cand ? parseLength(cand.value) : null;
        expect(px, `${ctl.name} 在 ${scenario.width}px 粗指针下没有显式 font-size（继承 body 14px，iOS 聚焦会缩放整页）`).not.toBeNull();
        expect(px!, `${ctl.name} 字号 ${cand!.value} <16px 会触发 iOS 聚焦缩放（${cand!.source}）`).toBeGreaterThanOrEqual(16);
      }
    }
  });

  it('fine 指针桌面字号不被 touch 兜底波及（守 @media (pointer: coarse) 外壳）', () => {
    // 三档主场景全是 coarse，删掉 @media 外壳本守卫不会红；这条用 fine 档反证：
    // 桌面输入框应停留在 pages/chrome 的 14px，touch 兜底一旦漏出外壳就会变 16 而红。
    const fine: Scenario = { width: 1366, coarse: false };
    const text = target('文本输入框', 'input', [], ['inline-search'], { type: 'text' });
    const search = target('搜索输入框', 'input', [], ['search-form'], { type: 'search' });
    expect(propertyWinner(winnersFor(text, fine), 'font-size')?.value, '桌面 text 输入框应保持 14px（touch 字号兜底疑似漏出 coarse 外壳）').toBe('14px');
    expect(propertyWinner(winnersFor(search, fine), 'font-size')?.value, '桌面搜索框应保持 14px（同上）').toBe('14px');
  });

  it('守卫里列的类在组件代码里真的在用，不是守着一堆死选择器', () => {
    // 只扫 ts/tsx：CSS 本身写着这些类名，连样式一起扫的话这条永远为真。
    const sources = readdirSync(SRC_DIR, { recursive: true })
      .filter((file): file is string => typeof file === 'string' && /\.(tsx?|jsx?)$/.test(file))
      .map((file) => readFileSync(join(SRC_DIR, file), 'utf8'))
      .join('\n');
    const used = [
      'brand', 'skip-link', 'nav-auth', 'nav-link', 'hot-searches', 'search-form', 'share-popup',
      'btn-small', 'post-side', 'meta-btn', 'text-btn', 'text-toggle', 'tab', 'segment',
      'feed-head', 'chip', 'chip-row', 'chip-placeholder', 'password-toggle', 'kind-option',
      'avatar-option', 'vote-group', 'vote-btn', 'article-meta', 'post-source', 'post-title',
      'banner-cta', 'banner-arrow', 'banner-dot', 'banner-dots', 'mini-dot', 'user-links',
      'checkin-btn', 'module-more', 'section-more', 'side-list', 'side-stations', 'share-list',
      'vendor-models', 'vendor-link', 'footer-links', 'data-table', 'hint', 'state', 'page-sub',
      'metrics', 'demo-notice',
    ];
    for (const cls of used) {
      expect(sources, `组件代码里找不到 .${cls}`).toContain(cls);
    }
  });
});

describe('窄屏横滚容器', () => {
  it('登录态 /me 的 tab 行 ≤760 自身横滚、宽屏不当容器（防裁下划线/焦点环）', () => {
    // 走查实测：6 个 tab 合计约 427px，390 下 documentElement.scrollWidth 441、「账户
    // 设置」被裁、整页横移。修法照 site-nav-inner 只在 ≤760 开横滚；宽屏若也开，
    // overflow-x:auto 会把 overflow-y 算成 auto（CSS Overflow 3），白白裁掉选中
    // 下划线（::after 越界 1px，实测）与键盘焦点环。
    const tabs = target('.tabs-page', 'div', ['tabs', 'tabs-page'], []);
    for (const scenario of SCENARIOS) {
      const winners = winnersFor(tabs, scenario);
      // harness 不展开简写：长写 overflow-x 或合法的 overflow 简写都算数。
      const ox = propertyWinner(winners, 'overflow-x') ?? propertyWinner(winners, 'overflow');
      if (scenario.width <= 760) {
        expect(ox?.value, `.tabs-page 在 ${scenario.width}px 缺横滚（tab 行会把整页顶出横向滚动）`).toMatch(/^(auto|scroll)$/);
        const sb = propertyWinner(winners, 'scrollbar-width');
        expect(sb?.value, `.tabs-page 在 ${scenario.width}px 未隐藏滚动条（scrollbar-width:none），行高会被占位撑动`).toBe('none');
        // 越界量↔余量配对锁（同 banner-dot 负 margin 口径）：::after bottom:-1px 越出 1px，
        // 容器 padding-block-end 必须 ≥1px，否则下划线又被裁——删余量这条必须红。
        const pad = propertyWinner(winners, 'padding-block-end');
        const padNum = pad ? parseLength(pad.value) : null;
        expect(padNum, `.tabs-page 在 ${scenario.width}px 缺 padding-block-end 余量，选中下划线（::after bottom:-1px）会被裁 1px`).not.toBeNull();
        expect(padNum!, `.tabs-page 在 ${scenario.width}px 余量 ${pad!.value} <1px，下划线仍被裁（${pad!.source}）`).toBeGreaterThanOrEqual(1);
      } else {
        expect(ox?.value, `.tabs-page 在 ${scenario.width}px 不该是滚动容器（会裁选中下划线与焦点环）`).toBeUndefined();
      }
    }
  });
});
