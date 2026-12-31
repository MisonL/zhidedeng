import './styles/fonts.css';
import './styles/base.css';
import './styles/chrome.css';
import './styles/home.css';
import './styles/covers.css';
import './styles/pages.css';
import './styles/touch.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import App from './App';
import { Providers } from './state';
import { installChunkReload } from './chunk-reload';

// 必须早于首屏渲染：分片 404 的事件由浏览器在 import() 失败时异步派发，
// 装得晚一点就可能漏掉第一次导航。
installChunkReload();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <Providers>
        <App />
      </Providers>
    </BrowserRouter>
  </StrictMode>,
);
