import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import "@fontsource/noto-sans-sc/400.css";
import "@fontsource/noto-sans-sc/500.css";
import "@fontsource/noto-sans-sc/700.css";
import "@fontsource/azeret-mono/400.css";
import "@fontsource/azeret-mono/500.css";
import "@fontsource/azeret-mono/700.css";
import "@fontsource/zcool-xiaowei/400.css";
import "./styles/tokens.css";
import "./styles/global.css";
import { initTheme } from "./theme/theme";
import { applyOptoutQuery } from "./analytics/track";
import App from './App.tsx'

initTheme();
applyOptoutQuery(window.location.search);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
