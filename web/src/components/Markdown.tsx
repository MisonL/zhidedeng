import '../styles/fonts-latin.css';
import '../styles/pages/Markdown.css';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** 不启用 raw HTML：原始标签按文本处理，危险协议由默认 urlTransform 剥离。 */
export default function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
          // 正文标题整体降一级：文章页/预览里页面标题已是唯一 <h1>，作者写的 `#`
          // 不能再渲染成 h1，否则一个页面出现两个 h1、大纲层级也断裂。降到 h2…h6，
          // 最深层 h6 封顶（不存在 h7）。Markdown.css 给 h2..h6 定死字号/底边距：作者
          // `#`/`##`/`###`（现 h2/h3/h4）与降级前逐像素一致，`####` 及更深按新层级顺排（少见，有意取舍）。
          h1: ({ node: _node, ...props }) => <h2 {...props} />,
          h2: ({ node: _node, ...props }) => <h3 {...props} />,
          h3: ({ node: _node, ...props }) => <h4 {...props} />,
          h4: ({ node: _node, ...props }) => <h5 {...props} />,
          h5: ({ node: _node, ...props }) => <h6 {...props} />,
          h6: ({ node: _node, ...props }) => <h6 {...props} />,
          // tabIndex：横向溢出的表格/代码块在手机上要能滑，键盘用户也必须能聚焦
          // 后用方向键滚动，否则这块内容对纯键盘操作完全不可达（axe 2.1.1）。
          table: ({ node: _node, ...props }) => <div className="table-scroll" tabIndex={0} role="region" aria-label="表格（可横向滚动）"><table {...props} /></div>,
          pre: ({ node: _node, ...props }) => <pre tabIndex={0} {...props} />,
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
