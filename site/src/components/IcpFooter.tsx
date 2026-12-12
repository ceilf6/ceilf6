import { ICP } from "../data/site";
import "./IcpFooter.css";

export function IcpFooter() {
  return (
    <footer className="icp-footer">
      <div className="icp-footer-links">
        <a
          className="icp-footer-link"
          href={ICP.href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {ICP.text}
        </a>
        <span className="icp-footer-sep" aria-hidden="true">
          ·
        </span>
        <details className="icp-privacy">
          <summary className="icp-privacy-summary">
            <span>访问统计说明</span>
            <span className="icp-privacy-chevron" aria-hidden="true">
              ▾
            </span>
          </summary>
          <p className="icp-privacy-panel">
            访问统计子系统仅使用浏览器本地随机标识经服务端单向散列统计各页面去重访客数（UV）、浏览次数（PV）与外部来源裸域名；统计采集接口关闭访问日志，统计库不保存原始
            IP、原始访客 ID、User-Agent 或完整来源 URL，不关联登录账号，不使用第三方统计脚本与追踪
            Cookie（不影响站点常规 Web 服务与 CDN 基础运行日志）。在线统计库中的原始访问明细保留最近
            180 个自然日，期满清理后在线库仅保留不含访客标识的每日页面汇总计数（后端发布与数据库恢复前生成的源站本地全库灾备快照默认合计滚动保留最近
            10 份，随发布或回退触发清理，不适用在线库的 180 天期限）。开启浏览器 GPC / DNT（跨页面始终生效），或点击{" "}
            <a className="icp-privacy-action" href="/?wjh_optout=1">
              关闭本浏览器统计（/?wjh_optout=1）
            </a>{" "}
            写入本地退出标记即可停止统计（点击{" "}
            <a className="icp-privacy-action" href="/?wjh_optout=0">
              恢复统计（/?wjh_optout=0）
            </a>{" "}
            可恢复；参数仅在前端主站页面生效，跨次访问持久保存需浏览器允许本站使用{" "}
            <code>localStorage</code>，禁用存储时请开启 GPC / DNT）。
          </p>
        </details>
      </div>
    </footer>
  );
}
