import { Suspense, lazy, useRef, useState, type ReactNode } from "react";
import {
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigationType,
  type Location,
} from "react-router";
import { AnimatePresence } from "framer-motion";
import { SiteHeader } from "./components/SiteHeader";
import { SplashScreen } from "./components/SplashScreen";
import { ToastProvider } from "./components/ToastProvider";
import { SessionProvider, useSession } from "./session/SessionProvider";
import { hasPageTransition, isViewerPath, showsGlobalDecor } from "./routePaths";
import { usePageTracking } from "./analytics/usePageTracking";
import { ThemeDecor } from "./components/ThemeDecor";
import Home from "./pages/Home";
import Albums from "./pages/Albums";
import Awards from "./pages/Awards";
import Blog from "./pages/Blog";
import Vlog from "./pages/Vlog";
import Viewer from "./pages/Viewer";
import Workshop from "./pages/Workshop";
import TokenSig from "./pages/TokenSig";
import Creation from "./pages/Creation";
import CreationOnline from "./pages/CreationOnline";

const Note = lazy(() => import("./pages/Note"));
const CreationSession = lazy(() => import("./pages/CreationSession"));
const CreationWork = lazy(() => import("./pages/CreationWork"));
const CreationHarnessStudy = lazy(() => import("./pages/CreationHarnessStudy"));
const CreationRandom = lazy(() => import("./pages/CreationRandom"));
const GitWrapped = lazy(() => import("./pages/GitWrapped"));

/** 兼容旧看图路径（/viewer、/viewer.html），透传 query、hash 与来源 state */
function LegacyViewerRedirect() {
  const { search, hash, state } = useLocation();
  return <Navigate to={`/awards/viewer${search}${hash}`} state={state} replace />;
}

/** 兼容旧 tokenSig 路径（/tokensig），透传 query、hash 与 state */
function LegacyTokenSigRedirect() {
  const { search, hash, state } = useLocation();
  return <Navigate to={`/workshop/tokensig${search}${hash}`} state={state} replace />;
}

/**
 * `location` 可选：App 会把它钉在 AnimatePresence 的 key 所对应的那个 location 上，
 * 否则退场中的旧页会跟着实时 location 重新匹配路由、渲染出新页内容。
 */
export function AppRoutes({ location }: { location?: Location }) {
  return (
    <Routes location={location}>
      <Route path="/" element={<Home />} />
      <Route path="/creation" element={<Creation />} />
      <Route path="/creation/online" element={<CreationOnline />} />
      <Route
        path="/creation/online/:slug"
        element={
          <Suspense fallback={<div className="route-loading" aria-hidden="true" />}>
            <CreationSession />
          </Suspense>
        }
      />
      <Route
        path="/creation/harness-study"
        element={
          <Suspense fallback={<div className="route-loading" aria-hidden="true" />}>
            <CreationHarnessStudy />
          </Suspense>
        }
      />
      <Route
        path="/creation/random"
        element={
          <Suspense fallback={<div className="route-loading" aria-hidden="true" />}>
            <CreationRandom />
          </Suspense>
        }
      />
      <Route
        path="/creation/:slug"
        element={
          <Suspense fallback={<div className="route-loading" aria-hidden="true" />}>
            <CreationWork />
          </Suspense>
        }
      />
      <Route path="/awards" element={<Awards />} />
      <Route path="/awards/viewer" element={<Viewer />} />
      <Route path="/albums" element={<Albums />} />
      <Route path="/albums/viewer" element={<Viewer collection="albums" />} />
      <Route path="/blog" element={<Blog />} />
      <Route path="/vlog" element={<Vlog />} />
      <Route path="/workshop" element={<Workshop />} />
      <Route path="/workshop/tokensig" element={<TokenSig />} />
      <Route
        path="/workshop/git-wrapped"
        element={
          <Suspense fallback={<div className="route-loading" aria-hidden="true" />}>
            <GitWrapped />
          </Suspense>
        }
      />
      <Route
        path="/blog/:slug"
        element={
          <Suspense fallback={<div className="route-loading" aria-hidden="true" />}>
            <Note />
          </Suspense>
        }
      />
      <Route path="/blog.html" element={<Navigate to="/blog" replace />} />
      <Route path="/vlog.html" element={<Navigate to="/vlog" replace />} />
      <Route path="/viewer" element={<LegacyViewerRedirect />} />
      <Route path="/viewer.html" element={<LegacyViewerRedirect />} />
      <Route path="/tokensig" element={<LegacyTokenSigRedirect />} />
      <Route path="/index.html" element={<Navigate to="/" replace />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

/** 将当前登录态 userId 桥接给全局 ToastProvider，确保跨账号切换或登出时立即清空上一会话提示 */
export function SessionToastBridge({
  hideSiteHeader = false,
  children,
}: {
  hideSiteHeader?: boolean;
  children: ReactNode;
}) {
  const { session } = useSession();
  return (
    <ToastProvider
      hideSiteHeader={hideSiteHeader}
      sessionKey={session?.user?.id ?? null}
    >
      {children}
    </ToastProvider>
  );
}

export default function App() {
  usePageTracking();
  const location = useLocation();
  const navigationType = useNavigationType();
  const latestNavRef = useRef({ navigationType, hash: location.hash });
  latestNavRef.current = { navigationType, hash: location.hash };

  const hideSiteHeader = isViewerPath(location.pathname);

  // 二级页全局装饰层按「已呈现」的路由显隐：旧页退场完成（onExitComplete）后才切到新路径，
  // 从二级页回首页时装饰陪旧页退场，从查看器返回时旧查看器淡出期间保持缺席。
  // 重定向路由没有退场动画，离开时立即同步。
  const [presentedPath, setPresentedPath] = useState(location.pathname);
  const latestPathRef = useRef(location.pathname);
  latestPathRef.current = location.pathname;
  if (presentedPath !== location.pathname && !hasPageTransition(presentedPath)) {
    setPresentedPath(location.pathname);
  }

  return (
    <SessionProvider>
      <SessionToastBridge hideSiteHeader={hideSiteHeader}>
        <SplashScreen />
        {showsGlobalDecor(presentedPath) && <ThemeDecor placement="global" />}
        {!hideSiteHeader && <SiteHeader />}
        <AnimatePresence
          mode="wait"
          onExitComplete={() => {
            setPresentedPath(latestPathRef.current);
            if (latestNavRef.current.navigationType !== "POP" && !latestNavRef.current.hash) {
              window.scrollTo(0, 0);
            }
          }}
        >
          <div key={location.pathname} className="route-shell">
            <AppRoutes location={location} />
          </div>
        </AnimatePresence>
      </SessionToastBridge>
    </SessionProvider>
  );
}
