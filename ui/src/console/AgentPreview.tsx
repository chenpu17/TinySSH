import { ImageReview } from "./ImageReview";
import type { PushToast } from "../hooks/use-forwards";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "../adapter/bridge";
import { parseWireError } from "../adapter/errors";
import { IconX } from "../icons";
import { t } from "../i18n";
import { parsePath } from "../term-links";
import { absolute, loopback, markdownFile, openTunnel, resolveFile } from "./preview-links";
import "./agent-preview.css";

const Markdown = lazy(() => import("./MarkdownPreview"));
export type PreviewTarget = {
  sid: string;
  identity: string;
  raw: string;
  local: boolean;
  host: string;
  cwd: string | null;
};
type Props = {
  target: PreviewTarget;
  canUpload: () => boolean;
  toast: PushToast;
  close: () => void;
  valid: () => boolean;
  folder: (path: string) => void;
  append?: (value: string) => void;
  open: (url: string) => void;
  started: (port: number) => void;
  cleanupError: () => void;
  follow: (value: string) => void;
};
type Payload = Awaited<ReturnType<typeof invoke<"preview_file">>>;

export function AgentPreview(p: Props) {
  // 目标变化时一起丢弃旧请求、手工修正路径、选区和标注。
  const { sid, identity, raw, cwd, local, host } = p.target;
  return <PreviewContent key={JSON.stringify([sid, identity, raw, cwd, local, host])} {...p} />;
}

function PreviewContent(p: Props) {
  const { sid, raw, local, host, cwd } = p.target;
  const remote = local ? undefined : loopback(raw);
  const hit = parsePath(raw);
  const dialog = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState("");
  const [manual, setManual] = useState({ path: "" });
  const [edit, setEdit] = useState(false);
  const [file, setFile] = useState<Payload>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reviewing, showReview] = useState(false);
  const [zoom, setZoom] = useState(0);
  const [source, setSource] = useState(!!hit.line);
  const [selection, setSelection] = useState("");
  const [page, setPage] = useState(Math.floor(((hit.line ?? 1) - 1) / 500));
  const lines = useMemo(() => (file && "text" in file ? file.text.split(/\r?\n/) : []), [file]);
  const markdown = !!file && "text" in file && /\.(?:md|mdx|markdown)$/i.test(path) && file.text.length < 150000;
  const first = Math.max(0, Math.min(page, Math.floor((lines.length - 1) / 500))) * 500;
  const active = () => !!dialog.current?.open && p.valid();
  const cancel = () => {
    dialog.current?.close();
    p.close();
  };
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useLayoutEffect(() => {
    if (!source && markdown) return;
    (
      dialog.current?.querySelector("[data-column]") ?? dialog.current?.querySelector("[data-current]")
    )?.scrollIntoView({ block: "center", inline: "center" });
  }, [file, first, source, markdown]);
  useEffect(() => {
    if (remote) return;
    let stopped = false;
    const current = () => !stopped && active();
    async function read() {
      setError("");
      setFile(undefined);
      setSelection("");
      setBusy(true);
      setPath("");
      setZoom(0);
      showReview(false);
      let full = manual.path || hit.path;
      try {
        if (!full) throw Error(t("无法解析链接"));
        // 显式传入的结果目录属于原回合。裸相对路径则按点击时的会话目录解析，
        // 避免刚切目录时使用至多 3 秒前的状态栏缓存或读到另一个目录的同名文件。
        let base = cwd ?? "";
        if (cwd === null && !absolute(full) && !full.startsWith("~/")) {
          base = await invoke("session_cwd", { sid }) ?? "";
        }
        if (full.startsWith("~/") && !local) {
          base = (await invoke("sftp_resolve_path", { sid, path: null })).canonical;
        } else if (full.startsWith("~/") || (!absolute(full) && !absolute(base))) {
          throw Error(t("无法确认目录，请输入文件绝对路径"));
        }
        if (!current()) return;
        full = resolveFile(full, base, local);
        setPath(full);
        if (!hit.line && !/\.[^/\\]+$/.test(full)) {
          const stat = await invoke("sftp_stat", { sid, path: full });
          if (!current()) return;
          if (stat.is_dir) {
            p.folder(full);
            return;
          }
        }
        const result = await invoke("preview_file", { sid, path: full });
        if (current()) setFile(result);
      } catch (e) {
        if (current()) {
          setError(parseWireError(e).message);
          setEdit(true);
        }
      } finally {
        if (current()) setBusy(false);
      }
    }
    void read();
    return () => {
      stopped = true;
    };
  }, [manual]);

  async function forward() {
    if (!remote || busy || !active()) return;
    setBusy(true);
    setError("");
    try {
      const port = await openTunnel(sid, remote, active, p.open, p.cleanupError);
      if (port && active()) {
        p.started(port);
        cancel();
      }
    } catch (e) {
      if (active()) setError(parseWireError(e).message);
    } finally {
      if (active()) setBusy(false);
    }
  }
  const location = hit.line
    ? hit.last
      ? "#L" + hit.line + "-L" + hit.last
      : ":" + hit.line + (hit.col ? ":" + hit.col : "")
    : "";
  const dir = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  function captureSelection() {
    const sel = window.getSelection();
    const line = (n: Node | null) =>
      (n instanceof Element ? n : n?.parentElement)?.closest<HTMLElement>("[data-line]")?.dataset.line;
    if (
      !sel ||
      sel.isCollapsed ||
      !dialog.current?.contains(sel.anchorNode) ||
      !dialog.current.contains(sel.focusNode)
    ) {
      setSelection("");
      return;
    }
    const a = Number(line(sel.anchorNode)),
      b = Number(line(sel.focusNode));
    setSelection(a && b ? "#L" + Math.min(a, b) + (a === b ? "" : "-L" + Math.max(a, b)) : "");
  }

  return (
    <dialog
      className="agent-preview"
      data-testid="agent-preview"
      ref={dialog}
      aria-label={remote ? t("远端服务") : t("文件预览")}
      onCancel={(e) => {
        e.preventDefault();
        cancel();
      }}
    >
      <header>
        <strong>{remote ? t("远端服务") : t("文件预览")}</strong>
        <bdi>{host}</bdi>
        <button className="ghost" aria-label={t("关闭")} data-testid="preview-close" onClick={cancel}>
          <IconX size={16} />
        </button>
      </header>
      <div className="ap-path">
        <bdi>
          {remote
            ? remote.url.origin + remote.url.pathname + (remote.url.search || remote.url.hash ? " …" : "")
            : path
              ? path + location
              : raw}
        </bdi>
        {!remote && (
          <button className="ghost" onClick={() => setEdit(!edit)}>
            {t("更改路径")}
          </button>
        )}
      </div>
      {edit && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const value = String(new FormData(e.currentTarget).get("path"));
            if (!absolute(value)) {
              setError(t("请核对连接和文件绝对路径"));
              return;
            }
            setManual({ path: value });
            setEdit(false);
          }}
        >
          <input name="path" aria-label={t("文件绝对路径")} defaultValue={path || hit.path} />
          <button className="ghost" disabled={busy}>
            {t("打开")}
          </button>
        </form>
      )}
      {error && <div role="alert">{error}</div>}
      {remote ? (
        <>
          <div className="ap-route">
            <p>{t("仅在本机 127.0.0.1 监听，自动选择端口。可在端口转发面板停止。")}</p>
            <code>
              127.0.0.1 → SSH → {remote.target === "::1" ? "[::1]" : remote.target}:{remote.port}
            </code>
            {remote.url.protocol === "https:" && <p>{t("HTTPS 证书可能与本地地址不匹配。")}</p>}
          </div>
          <footer>
            <button className="ghost" onClick={cancel}>
              {t("取消")}
            </button>
            <button className="primary" data-testid="preview-forward" disabled={busy} onClick={forward}>
              {t("转发并打开")}
            </button>
          </footer>
        </>
      ) : (
        <>
          {busy && <p role="status">{t("读取中…")}</p>}
          {file && "image" in file && (
            <>
              <div className="ap-tools">
                <button className="ghost" data-testid="image-review" onClick={() => showReview(!reviewing)}>
                  {reviewing ? t("返回原图") : t("对比与标注")}
                </button>
                {file.width} × {file.height}
                {!reviewing && (
                  <>
                    <button className="ghost" onClick={() => setZoom(0)}>
                      {t("适应窗口")}
                    </button>
                    <button className="ghost" onClick={() => setZoom(1)}>
                      100%
                    </button>
                    <button
                      className="ghost"
                      aria-label={t("缩小")}
                      onClick={() => setZoom(Math.max(0.125, (zoom || 1) / 2))}
                    >
                      −
                    </button>
                    <button
                      className="ghost"
                      aria-label={t("放大")}
                      onClick={() => setZoom(Math.min(8, (zoom || 1) * 2))}
                    >
                      ＋
                    </button>
                  </>
                )}
              </div>
              {reviewing && (
                <ImageReview
                  key={path}
                  {...file}
                  sid={sid}
                  path={path}
                  host={host}
                  local={local}
                  active={active}
                  canUpload={p.canUpload}
                  toast={p.toast}
                  append={p.append}
                />
              )}
              <div className="ap-image" style={reviewing ? { display: "none" } : undefined}>
                <img
                  src={file.image}
                  alt={path}
                  data-testid="preview-image"
                  style={zoom ? { width: file.width * zoom, maxWidth: "none", maxHeight: "none" } : {}}
                  onError={() => setError(t("图片解码失败"))}
                />
              </div>
            </>
          )}
          {file && "text" in file && (
            <>
              <div className="ap-tools">
                {markdown && (
                  <button
                    className="ghost"
                    data-testid="preview-source"
                    onClick={() => {
                      setSelection("");
                      setSource(!source);
                    }}
                  >
                    {source ? t("渲染 Markdown") : t("查看源码")}
                  </button>
                )}
                {(!markdown || source) && (
                  <>
                    {first + 1}–{Math.min(first + 500, lines.length)} / {lines.length}
                    {lines.length > 500 && (
                      <>
                        <button
                          className="ghost"
                          disabled={!first}
                          onClick={() => {
                            setSelection("");
                            setPage(first / 500 - 1);
                          }}
                        >
                          {t("上一页")}
                        </button>
                        <button
                          className="ghost"
                          disabled={first + 500 >= lines.length}
                          onClick={() => {
                            setSelection("");
                            setPage(first / 500 + 1);
                          }}
                        >
                          {t("下一页")}
                        </button>
                      </>
                    )}
                    {hit.line && hit.line > lines.length && t("行号超出文件范围")}
                  </>
                )}
              </div>
              {markdown && !source ? (
                <Suspense fallback={<p>{t("读取中…")}</p>}>
                  <Markdown
                    text={file.text}
                    follow={(link) => {
                      try {
                        p.follow(markdownFile(link, dir, local));
                      } catch {
                        setError(t("无法解析链接"));
                      }
                    }}
                  />
                </Suspense>
              ) : (
                <pre
                  key={first}
                  className="ap-code"
                  data-testid="preview-code"
                  tabIndex={0}
                  onMouseUp={captureSelection}
                  onKeyUp={captureSelection}
                >
                  {lines.slice(first, first + 500).map((line, i) => {
                    const n = first + i + 1;
                    const chars = hit.line === n && hit.col ? Array.from(line) : null;
                    const col = (hit.col ?? 1) - 1;
                    const highlight = hit.line && n >= hit.line && n <= (hit.last || hit.line);
                    return (
                      <span key={n} data-line={n} data-current={highlight || undefined}>
                        {chars && col < chars.length ? (
                          <>
                            {chars.slice(0, col).join("")}
                            <mark data-column>{chars[col]}</mark>
                            {chars.slice(col + 1).join("")}
                          </>
                        ) : (
                          line
                        )}
                        {"\n"}
                      </span>
                    );
                  })}
                </pre>
              )}
            </>
          )}
          <footer>
            {dir && (
              <button className="ghost" data-testid="preview-folder" onClick={() => p.folder(dir)}>
                {t("所在目录")}
              </button>
            )}
            {file && !reviewing && p.append && (
              <button
                className="primary"
                data-testid="preview-reference"
                onClick={() => {
                  if (active()) p.append?.(path + (selection || location));
                }}
              >
                {t("引用到草稿")} {selection || location}
              </button>
            )}
          </footer>
        </>
      )}
    </dialog>
  );
}
