import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Link } from "react-router";
import {
  ImageLightbox,
  type ImageLightboxTarget,
} from "../components/ImageLightbox";
import { PageTransition } from "../components/PageTransition";
import { useToast } from "../components/ToastProvider";
import {
  buildAllPosters,
  rasterizeSvgToPngBlob,
  type GeneratedPoster,
  type PosterVariantId,
} from "../components/workshop/gitWrappedPosters";
import { isAbortLike } from "../data/comments";
import {
  GitWrappedApiError,
  MIN_WRAPPED_YEAR,
  fetchGitWrappedSummary,
  getDefaultWrappedYear,
  isValidGithubUsername,
  normalizeGithubUsername,
  type GitWrappedSummary,
} from "../data/gitWrapped";
import "./GitWrapped.css";

export default function GitWrapped() {
  const { showToast } = useToast();
  const maxYear = useMemo(() => getDefaultWrappedYear(), []);
  const yearOptions = useMemo(() => {
    const list: number[] = [];
    for (let y = maxYear; y >= MIN_WRAPPED_YEAR; y -= 1) {
      list.push(y);
    }
    return list;
  }, [maxYear]);

  const [usernameInput, setUsernameInput] = useState("");
  const [year, setYear] = useState<number>(maxYear);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [summary, setSummary] = useState<GitWrappedSummary | null>(null);
  const [downloadingId, setDownloadingId] = useState<PosterVariantId | null>(
    null,
  );
  const [lightboxTarget, setLightboxTarget] =
    useState<ImageLightboxTarget | null>(null);
  const lightboxTriggerRef = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    document.title = "王景宏 · GitHub 年度总结";
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const posters = useMemo<GeneratedPoster[]>(
    () => (summary ? buildAllPosters(summary) : []),
    [summary],
  );

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const normalized = normalizeGithubUsername(usernameInput);
      if (!normalized) {
        setFieldError("请输入 GitHub ID。");
        return;
      }
      if (!isValidGithubUsername(normalized)) {
        setFieldError("GitHub ID 仅支持 1-39 位字母、数字或单连字符。");
        return;
      }

      setFieldError(null);
      setRequestError(null);
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setLoading(true);

      try {
        const result = await fetchGitWrappedSummary(normalized, year, ctrl.signal);
        if (ctrl.signal.aborted) return;
        setSummary(result);
        setUsernameInput(result.user.login);
      } catch (err) {
        if (ctrl.signal.aborted || isAbortLike(err)) return;
        const message =
          err instanceof GitWrappedApiError
            ? err.message
            : "拉取 GitHub 数据失败，请稍后重试。";
        setRequestError(message);
        showToast({ tone: "error", text: message });
      } finally {
        if (abortRef.current === ctrl) {
          setLoading(false);
        }
      }
    },
    [showToast, usernameInput, year],
  );

  const handleOpenLightbox = useCallback(
    (poster: GeneratedPoster, trigger: HTMLElement | null) => {
      lightboxTriggerRef.current = trigger;
      setLightboxTarget({
        src: poster.previewUrl,
        alt: `${summary?.user.login ?? ""} ${summary?.year ?? year} GitHub 年度总结 · ${poster.label}`.trim(),
      });
    },
    [summary, year],
  );

  const handleDownload = useCallback(
    async (poster: GeneratedPoster) => {
      if (downloadingId) return;
      setDownloadingId(poster.id);
      try {
        const blob = await rasterizeSvgToPngBlob(poster.svg);
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = poster.filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        showToast({ tone: "ok", text: `已下载 ${poster.label} PNG` });
      } catch {
        showToast({ tone: "error", text: "图片导出失败，请稍后重试。" });
      } finally {
        setDownloadingId(null);
      }
    },
    [downloadingId, showToast],
  );

  return (
    <PageTransition testId="page-git-wrapped">
      <main className="gitwrapped-page">
        <div className="gitwrapped-container">
          <div className="gitwrapped-breadcrumb">
            <Link to="/workshop" className="gitwrapped-back-link">
              ← 返回数字工坊
            </Link>
          </div>

          <header className="gitwrapped-hero">
            <span className="gitwrapped-eyebrow">WORKSHOP · GITHUB</span>
            <h1 className="gitwrapped-headline">GitHub 年度总结</h1>
          </header>

          <section className="gitwrapped-form-card" aria-label="生成配置">
            <form
              className="gitwrapped-form"
              onSubmit={handleSubmit}
              noValidate
            >
              <div className="gitwrapped-field gitwrapped-field--username">
                <label className="gitwrapped-label" htmlFor="gitwrapped-username">
                  GitHub ID
                </label>
                <input
                  id="gitwrapped-username"
                  name="username"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="例如 ceilf6"
                  value={usernameInput}
                  aria-invalid={fieldError !== null}
                  aria-describedby={
                    fieldError ? "gitwrapped-field-error" : undefined
                  }
                  onChange={(e) => {
                    setUsernameInput(e.target.value);
                    if (fieldError) setFieldError(null);
                  }}
                />
              </div>

              <div className="gitwrapped-field gitwrapped-field--year">
                <label className="gitwrapped-label" htmlFor="gitwrapped-year">
                  年份
                </label>
                <select
                  id="gitwrapped-year"
                  name="year"
                  value={year}
                  onChange={(e) => setYear(Number(e.target.value))}
                >
                  {yearOptions.map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="submit"
                className="gitwrapped-submit-btn"
                disabled={loading}
              >
                {loading ? "生成中…" : "生成 4 张图片"}
              </button>
            </form>

            {fieldError && (
              <p
                id="gitwrapped-field-error"
                className="gitwrapped-inline-error"
                role="alert"
              >
                {fieldError}
              </p>
            )}
            {requestError && !loading && (
              <div className="gitwrapped-error-banner" role="alert">
                {requestError}
              </div>
            )}
          </section>

          {posters.length > 0 && summary && (
            <section
              className="gitwrapped-results"
              aria-label="生成的 4 张年度总结图片"
              data-testid="gitwrapped-results"
            >
              <div className="gitwrapped-results-head">
                <span className="gitwrapped-results-meta">
                  @{summary.user.login} · {summary.year}
                </span>
              </div>

              <div className="gitwrapped-grid">
                {posters.map((poster) => {
                  const isDownloading = downloadingId === poster.id;
                  return (
                    <article
                      key={poster.id}
                      className="gitwrapped-poster-card"
                      data-testid={`gitwrapped-poster-${poster.id}`}
                    >
                      <button
                        type="button"
                        className="gitwrapped-preview-btn"
                        aria-label={`查看大图：${poster.label}`}
                        onClick={(e) =>
                          handleOpenLightbox(poster, e.currentTarget)
                        }
                      >
                        <img
                          src={poster.previewUrl}
                          alt={`${summary.user.login} ${summary.year} GitHub 年度总结 · ${poster.label}`}
                          className="gitwrapped-preview-img"
                        />
                      </button>

                      <div className="gitwrapped-poster-bar">
                        <span className="gitwrapped-poster-name">
                          {poster.label}
                        </span>
                        <div className="gitwrapped-poster-actions">
                          <button
                            type="button"
                            className="gitwrapped-action-btn"
                            onClick={(e) =>
                              handleOpenLightbox(poster, e.currentTarget)
                            }
                          >
                            查看
                          </button>
                          <button
                            type="button"
                            className="gitwrapped-action-btn"
                            disabled={downloadingId !== null}
                            onClick={() => handleDownload(poster)}
                          >
                            {isDownloading ? "导出中…" : "下载 PNG"}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          )}
        </div>

        <ImageLightbox
          target={lightboxTarget}
          trigger={lightboxTriggerRef.current}
          onClose={() => setLightboxTarget(null)}
        />
      </main>
    </PageTransition>
  );
}
