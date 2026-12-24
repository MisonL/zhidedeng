#!/usr/bin/env python3
"""
把 web/src/styles/pages.css 按消费页面拆成 per-page CSS。

规则块归属：首屏链（Home/Layout/Author + 共享组件）用到的留 pages.css；
只被一个页面用的挪到 web/src/styles/pages/<Page>.css，由该页面 import。
跨页面共用的留共享。运行前提：fonttools 无关，纯 Python。

用法：python3 scripts/split-pages-css.py（在仓库根跑）
"""
import re, pathlib, glob, sys

root = pathlib.Path(__file__).resolve().parent.parent
web = root / 'web'
css_path = web / 'src/styles/pages.css'
out_dir = web / 'src/styles/pages'
out_dir.mkdir(exist_ok=True)

src_map = {f: pathlib.Path(f).read_text() for f in glob.glob(str(web / 'src/**/*.tsx'), recursive=True)}
entry_files = ['src/main.tsx','src/App.tsx','src/components/Layout.tsx','src/pages/Home.tsx','src/pages/Author.tsx',
 'src/components/AsyncView.tsx','src/components/BannerCarousel.tsx','src/components/Feed.tsx','src/components/Icon.tsx',
 'src/components/RankingBoard.tsx','src/components/UserCard.tsx','src/components/visuals.tsx','src/components/PostCard.tsx',
 'src/components/StationCard.tsx','src/components/RouteLoading.tsx','src/components/ErrorBoundary.tsx','src/components/AuthorName.tsx']
entry_src = ''.join(src_map.get(e, '') for e in entry_files)

def blocks_of(text):
    out, depth, buf = [], 0, ''
    for ch in text:
        buf += ch
        if ch == '{': depth += 1
        elif ch == '}':
            depth -= 1
            if depth == 0: out.append(buf); buf = ''
    return out

css = css_path.read_text()
header = ''
m = re.match(r'^(\/\*[\s\S]*?\*\/\s*)?', css)
header = m.group(1) or ''

shared, per_page = [], {}
for b in blocks_of(css):
    head = b.split('{')[0]
    cls = re.findall(r'\.([a-zA-Z][\w-]*)', head) or re.findall(r'\.([a-zA-Z][\w-]*)', b)
    if not cls or head.strip().startswith('@charset'):
        shared.append(b); continue
    if any(re.search(rf'\b{c}\b', entry_src) for c in cls):
        shared.append(b); continue
    users = set()
    for f, s in src_map.items():
        if all(re.search(rf'\b{c}\b', s) for c in cls): users.add(f)
    pages_of_comp = set()
    for u in users:
        if u.startswith(str(web / 'src/pages/')): pages_of_comp.add(u)
        else:
            comp = u.split('/')[-1][:-4]
            for f, s in src_map.items():
                if f.startswith(str(web / 'src/pages/')) and ('components/' + comp) in s:
                    pages_of_comp.add(f)
    if len(pages_of_comp) == 1:
        per_page.setdefault(list(pages_of_comp)[0].split('/')[-1][:-4], []).append(b)
    else:
        shared.append(b)

# 写出
(css_path).write_text(header + '\n'.join(shared))
for page, blocks in per_page.items():
    out = out_dir / f'{page}.css'
    out.write_text(f'/* {page} 页专属样式，由 src/pages/{page}.tsx import。'
                   f'归属规则见 scripts/split-pages-css.py；改选择器归属后重跑。 */\n' + '\n'.join(blocks))
    # 页面加 import（已有则跳过）
    page_file = web / f'src/pages/{page}.tsx'
    ps = page_file.read_text()
    imp = f"import '../styles/pages/{page}.css';"
    if imp not in ps:
        lines = ps.split('\n')
        lines.insert(0, imp)
        page_file.write_text('\n'.join(lines))

print(f'共享 {sum(len(b) for b in shared)} 字节；拆出 {len(per_page)} 个页面文件：')
for page, blocks in sorted(per_page.items(), key=lambda x: -sum(len(b) for b in x[1])):
    print(f'  {page:14s} {sum(len(b) for b in blocks):6d} 字节 {len(blocks)} 条')
