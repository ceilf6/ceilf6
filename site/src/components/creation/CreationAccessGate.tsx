import type { FormEvent } from "react";
import { Link } from "react-router";
import "../../pages/CreationOnline.css";
import "../../pages/CreationSession.css";
import "./CreationPageShell.css";
import "./SessionMarkdown.css";

export interface CreationStatusBannerProps {
  readonly tone: "warn" | "error";
  readonly title: string;
  readonly description: string;
  readonly actionLabel: string;
  readonly onAction: () => void;
  readonly testId?: string;
}

export function CreationStatusBanner({
  tone,
  title,
  description,
  actionLabel,
  onAction,
  testId,
}: CreationStatusBannerProps) {
  return (
    <div
      className={`creation-session-banner creation-session-banner--${tone}`}
      role={tone === "error" ? "alert" : "status"}
      data-testid={testId}
    >
      <strong>{title}</strong>
      <span>{description}</span>
      <button
        type="button"
        className="creation-online-retry-btn"
        onClick={onAction}
      >
        {actionLabel}
      </button>
    </div>
  );
}

export interface CreationNotFoundCardProps {
  readonly title: string;
  readonly description: string;
  readonly isAuthenticated: boolean;
  readonly loginNextHref: string;
  readonly backTo: string;
  readonly backLabel: string;
  readonly testId?: string;
}

export function CreationNotFoundCard({
  title,
  description,
  isAuthenticated,
  loginNextHref,
  backTo,
  backLabel,
  testId,
}: CreationNotFoundCardProps) {
  return (
    <section className="creation-notfound-card" data-testid={testId}>
      <h1 className="creation-lock-title">{title}</h1>
      <p className="creation-lock-sub">{description}</p>
      <div>
        {!isAuthenticated ? (
          <a href={loginNextHref} className="creation-session-back">
            前往登录账号 →
          </a>
        ) : (
          <Link to={backTo} className="creation-session-back">
            {backLabel}
          </Link>
        )}
      </div>
    </section>
  );
}

export interface CreationPasscodeGateCardProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly workspaceLabel?: string;
  readonly description: string;
  readonly inputId: string;
  readonly passcodeValue: string;
  readonly onPasscodeChange: (value: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly unlocking: boolean;
  readonly submitLabel: string;
  readonly fieldError: string | null;
  readonly isAuthenticated: boolean;
  readonly loginNextHref: string;
  readonly cardTestId?: string;
  readonly errorTestId?: string;
}

export function CreationPasscodeGateCard({
  title,
  subtitle,
  workspaceLabel,
  description,
  inputId,
  passcodeValue,
  onPasscodeChange,
  onSubmit,
  unlocking,
  submitLabel,
  fieldError,
  isAuthenticated,
  loginNextHref,
  cardTestId,
  errorTestId,
}: CreationPasscodeGateCardProps) {
  return (
    <section className="creation-lock-card" data-testid={cardTestId}>
      {workspaceLabel && (
        <div className="creation-session-badges">
          <span className="creation-session-mono">{workspaceLabel}</span>
        </div>
      )}

      <h1 className="creation-lock-title">{title}</h1>
      {subtitle && <p className="creation-lock-sub">{subtitle}</p>}
      <p className="creation-lock-sub">{description}</p>

      <form className="creation-lock-form" onSubmit={onSubmit} noValidate>
        <label htmlFor={inputId} className="creation-lock-label">
          访问授权码
        </label>
        <div className="creation-lock-input-row">
          <input
            id={inputId}
            type="password"
            autoComplete="off"
            placeholder="输入 12 位授权码…"
            value={passcodeValue}
            aria-invalid={fieldError ? "true" : "false"}
            className={`creation-lock-input${fieldError ? " is-invalid" : ""}`}
            onChange={(e) => onPasscodeChange(e.target.value)}
          />
          <button
            type="submit"
            className="creation-lock-submit"
            disabled={unlocking}
          >
            {unlocking ? "验证中…" : submitLabel}
          </button>
        </div>
        {fieldError && (
          <p
            className="creation-field-error"
            role="alert"
            data-testid={errorTestId}
          >
            {fieldError}
          </p>
        )}
      </form>

      {!isAuthenticated && (
        <div className="creation-lock-alt">
          持有预先配置的专属账号？{" "}
          <a href={loginNextHref} className="session-md-link">
            直接登录账号查看 →
          </a>
        </div>
      )}
    </section>
  );
}
