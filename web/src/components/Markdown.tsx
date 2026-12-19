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
