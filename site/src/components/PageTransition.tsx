import { motion, type TargetAndTransition } from "framer-motion";
import { createContext, useContext, useState, type ReactNode } from "react";

/**
 * 页面入场位移是否已结束。入场与退场期间 motion.div 带 transform，会成为页内 position: fixed
 * 后代的包含块，使其临时改按整页长盒定位；依赖视口坐标的组件（如主题装饰）据此在未就绪时隐藏。
 * 不在 PageTransition 内的组件读到默认值 true。
 */
export const PageSettledContext = createContext(true);

export function usePageSettled(): boolean {
  return useContext(PageSettledContext);
}

const ENTER_TARGET: TargetAndTransition = { opacity: 1, y: 0 };

export function PageTransition({ children, testId }: { children: ReactNode; testId: string }) {
  const [settled, setSettled] = useState(false);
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
      <PageSettledContext.Provider value={settled}>{children}</PageSettledContext.Provider>
    </motion.div>
  );
}
