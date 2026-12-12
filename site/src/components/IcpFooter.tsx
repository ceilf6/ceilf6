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
          <summary className="icp-privacy-summary">访问统计说明</summary>
          <p className="icp-privacy-panel">
            本站仅使用浏览器本地随机标识经服务端单向散列统计各页面去重访客数（UV）、浏览次数（PV）与外部来源域名；不持久化原始
            IP、原始访客 ID、User-Agent 或完整来源 URL，不关联登录账号，不使用第三方统计脚本与追踪
            Cookie。原始访问明细保留最近 180 个自然日，期满清理后仅保留不含访客标识的每日页面汇总计数。开启浏览器
            GPC / DNT，或访问任意页面附加 <code>?wjh_optout=1</code>{" "}
            即可在本浏览器关闭统计（<code>?wjh_optout=0</code> 可恢复）。
          </p>
        </details>
      </div>
    </footer>
  );
}
