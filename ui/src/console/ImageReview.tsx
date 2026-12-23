import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { invoke } from "../adapter/bridge";
import { errMsg } from "../adapter/errors";
import { t } from "../i18n";
import { resolveFile } from "./preview-links";
import { isClipboardPath } from "./clipboardPath";
import type { PushToast } from "../hooks/use-forwards";

type Point = { x: number; y: number };
type Mark = { kind: "rect" | "arrow"; start: Point; end: Point; text: string };
type Props = {
  sid: string;
  path: string;
  image: string;
  width: number;
  height: number;
  local: boolean;
  host: string;
  active: () => boolean;
  append?: (s: string) => void;
  canUpload: () => boolean;
  toast: PushToast;
};
function draw(ctx: CanvasRenderingContext2D, mark: Mark) {
  const { start: a, end: b } = mark;
  const size = Math.max(2, Math.max(ctx.canvas.width, ctx.canvas.height) / 350);
  ctx.lineWidth = size;
  ctx.strokeStyle = "#f43f43";
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  if (mark.kind === "rect") ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
  else {
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    for (const d of [-0.55, 0.55]) {
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - size * 5 * Math.cos(angle + d), b.y - size * 5 * Math.sin(angle + d));
    }
    ctx.stroke();
  }
  if (mark.text && ctx.canvas.width > 8) {
    const h = Math.max(14, size * 5);
    ctx.font = "bold " + h + "px sans-serif";
    const w = Math.min(ctx.measureText(mark.text).width + 10, ctx.canvas.width);
    const x = Math.max(0, Math.min(a.x, ctx.canvas.width - w)),
      y = Math.max(0, Math.min(a.y - h - 4, ctx.canvas.height - h - 6));
    ctx.fillStyle = "#ae172b";
    ctx.fillRect(x, y, w, h + 6);
    ctx.fillStyle = "white";
    ctx.fillText(mark.text, x + 4, y + h, w - 8);
  }
}
export function ImageReview(p: Props) {
  const [path, setPath] = useState(p.path);
  const [compare, setCompare] = useState<{ image: string; name: string }>();
  const [split, slide] = useState(50);
  const [tool, setTool] = useState<Mark["kind"]>("rect");
  const [note, write] = useState("");
  const [marks, save] = useState<Mark[]>([]);
  const [drag, setDrag] = useState<Mark>();
  const [error, fail] = useState("");
  const [pending, review] = useState("");
  const [busy, lock] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [original, ready] = useState<HTMLImageElement>();
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx || !original) return;
    ctx.clearRect(0, 0, p.width, p.height);
    ctx.drawImage(original, 0, 0, p.width, p.height);
    for (const mark of marks) draw(ctx, mark);
    if (drag) draw(ctx, drag);
  }, [marks, drag, original]);
  function coord(e: PointerEvent<HTMLCanvasElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * p.width),
      y: Math.round(Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) * p.height),
    };
  }
  async function load() {
    if (!p.active() || busy) return;
    lock(true);
    fail("");
    try {
      const name = resolveFile(
        path,
        p.path.slice(0, Math.max(p.path.lastIndexOf("/"), p.path.lastIndexOf("\\")) + 1),
        p.local,
      );
      const result = await invoke("preview_file", { sid: p.sid, path: name });
      if (!("image" in result)) throw Error(t("请选择图片文件"));
      if (p.active() && mounted.current) setCompare({ image: result.image, name });
    } catch (e) {
      fail(errMsg(e));
    } finally {
      lock(false);
    }
  }
  const ref = () =>
    p.path +
    "\n" +
    marks
      .map((m, i) =>
        [
          i + 1,
          m.kind === "rect" ? t("框选") : t("箭头"),
          "(" + m.start.x + "," + m.start.y + ") → (" + m.end.x + "," + m.end.y + ")",
          m.text,
        ].join(" "),
      )
      .join("\n");
  async function upload() {
    if (busy || !p.active() || !p.canUpload() || !pending || !p.append) return;
    lock(true);
    fail("");
    const sid = p.sid;
    try {
      const path = await invoke("upload_clipboard_png", { sid, png: pending });
      if (!isClipboardPath(path)) throw Error(t("图片路径无效"));
      const remove = async () => {
        try {
          await invoke("remove_clipboard_png", { sid, path });
          p.toast("ok", t("远端图片已删除"));
        } catch {
          p.toast("err", t("清理未确认，请在原主机检查图片和所在目录 {0}", path), undefined, 0);
        }
      };
      if (!p.active() || !p.canUpload() || !mounted.current) {
        await remove();
        return;
      }
      p.append(ref() + "\n" + t("标注图") + " " + path);
      p.toast(
        "ok",
        t("图片已上传，路径已插入"),
        { label: t("删除远端图片"), title: path, run: () => void remove() },
        12000,
      );
    } catch (e) {
      fail(errMsg(e));
      review("");
    } finally {
      lock(false);
    }
  }
  return (
    <div className="ir-review">
      <img hidden src={p.image} onLoad={(e) => ready(e.currentTarget)} alt="" />
      {error && <div role="alert">{error}</div>}
      {!pending && (
        <div className="ad-controls">
          <input
            aria-label={t("对比图路径")}
            data-testid="compare-path"
            value={path}
            onChange={(e) => setPath(e.target.value)}
          />
          <button className="ghost" data-testid="compare-load" disabled={busy} onClick={load}>
            {path === p.path ? t("对比最新版本") : t("载入对比图")}
          </button>
        </div>
      )}
      {compare && !pending ? (
        <div className="ad-controls">
          <span>{t("对比图")}</span>
          <input
            type="range"
            data-testid="compare-slider"
            aria-label={t("图片对比")}
            value={split}
            onChange={(e) => slide(+e.target.value)}
          />
          <span>{t("原图")}</span>
          <button className="ghost" data-testid="compare-end" onClick={() => setCompare(undefined)}>
            {t("结束对比")}
          </button>
        </div>
      ) : (
        !pending && (
          <div className="ad-controls">
            <button className="ghost" aria-pressed={tool === "rect"} onClick={() => setTool("rect")}>
              {t("框选")}
            </button>
            <button
              className="ghost"
              data-testid="mark-arrow"
              aria-pressed={tool === "arrow"}
              onClick={() => setTool("arrow")}
            >
              {t("箭头")}
            </button>
            <input
              value={note}
              data-testid="mark-label"
              placeholder={t("填写标注再拖动")}
              maxLength={100}
              onChange={(e) => write(e.target.value)}
            />
            <button
              className="ghost"
              data-testid="mark-undo"
              disabled={!marks.length}
              onClick={() => save(marks.slice(0, -1))}
            >
              {t("撤销")}
            </button>
          </div>
        )
      )}
      <div
        className="ir-stage"
        style={{ aspectRatio: p.width + "/" + p.height, width: "min(100%, " + (p.width / p.height) * 35 + "vh)" }}
      >
        <canvas
          width={p.width}
          height={p.height}
          ref={canvas}
          data-testid="mark-canvas"
          onPointerDown={(e) => {
            if (compare || !original || busy || pending || e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            setDrag({ kind: tool, start: coord(e), end: coord(e), text: note.trim() });
          }}
          onPointerMove={(e) => {
            if (drag && e.isPrimary) setDrag({ ...drag, end: coord(e) });
          }}
          onPointerUp={(e) => {
            if (!drag || !e.isPrimary) return;
            save([...marks, { ...drag, end: coord(e) }]);
            write("");
            setDrag(undefined);
          }}
          onPointerCancel={() => setDrag(undefined)}
        />
        {compare && (
          <>
            <img
              data-testid="compare-overlay"
              alt={compare.name}
              src={compare.image}
              style={{ clipPath: "inset(0 " + (100 - split) + "% 0 0)" }}
            />
            <i style={{ left: split + "%" }} />
          </>
        )}
      </div>
      {compare && <small>{compare.name}</small>}
      {!compare && p.append && marks.length > 0 && (
        <div className="ad-controls">
          {pending ? (
            <>
              <span>
                {p.host} · {t("远端临时目录")} · {Math.ceil((pending.length * 3) / 4096)} KiB
              </span>
              <button className="ghost" disabled={busy} onClick={() => review("")}>
                {t("取消")}
              </button>
              <button
                className="sc-send-btn"
                data-testid="mark-confirm"
                disabled={busy || !p.canUpload()}
                onClick={upload}
              >
                {t("确认上传并引用")}
              </button>
            </>
          ) : (
            <>
              <button className="ghost" data-testid="mark-reference" onClick={() => p.append?.(ref())}>
                {t("引用坐标与文字")}
              </button>
              {p.canUpload() && (
                <button
                  className="sc-send-btn"
                  data-testid="mark-upload"
                  onClick={() => {
                    const png = canvas.current?.toDataURL("image/png").split(",")[1];
                    if (!png || (png.length * 3) / 4 > 8 * 1024 * 1024) fail(t("图片超过 8 MiB"));
                    else review(png);
                  }}
                >
                  {t("上传标注图…")}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
