import { motion, useIsPresent, type TargetAndTransition } from "framer-motion";
import { createContext, useContext, useState, type ReactNode } from "react";

/**
 * 页面是否处于静止状态：入场位移已结束且尚未开始退场。入场与退场期间 motion.div 带 transform，
 * 会成为页内 position: fixed 后代的包含块，使其临时改按整页长盒定位；依赖视口坐标的组件
 * （如主题装饰）据此在未就绪时隐藏。不在 PageTransition 内的组件读到默认值 true。
 */
export const PageSettledContext = createContext(true);

export function usePageSettled(): boolean {
  return useContext(PageSettledContext);
}

const ENTER_TARGET: TargetAndTransition = { opacity: 1, y: 0 };

export function PageTransition({ children, testId }: { children: ReactNode; testId: string }) {
  const [settled, setSettled] = useState(false);
  // 退场开始（或退场中途重入）时回到未就绪，等重新完成入场目标后再置为 true
  const isPresent = useIsPresent();
  if (!isPresent && settled) setSettled(false);
  return (
    <motion.div
      data-testid={testId}
      className="page-shell"
      initial={{ opacity: 0, y: 14 }}
      animate={ENTER_TARGET}
      exit={{ opacity: 0, y: -10 }}
      transition={{ duration: 0.32, ease: "easeOut" }}
      onAnimationComplete={(definition) => {
        // 只认入场目标完成；退场完成时组件即将卸载，不需要再标记
        if (definition === ENTER_TARGET) setSettled(true);
      }}
    >
      <PageSettledContext.Provider value={settled && isPresent}>{children}</PageSettledContext.Provider>
    </motion.div>
  );
}
