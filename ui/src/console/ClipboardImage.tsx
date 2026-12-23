import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { readImage, readText } from "@tauri-apps/plugin-clipboard-manager";
import type { Terminal } from "@xterm/xterm";
import { inTauri, invoke } from "../adapter/bridge";
import type { SessionInfo } from "../adapter/wire";
import { errMsg } from "../adapter/errors";
import { friendlyError } from "../app-data";
import { t } from "../i18n";
import { isMobilePlatform } from "../platform";
import { isClipboardPath } from "./clipboardPath";
import { isTurnRunning } from "./types";

const limit = 8 * 1024 * 1024;
function canvas(width: number, height: number) {
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16_777_216)
    throw Error(t("图片尺寸过大，请先裁剪"));
  const el = document.createElement("canvas");
  el.width = width;
  el.height = height;
  return el.getContext("2d")!;
}

async function preview(file?: File) {
  let ctx: CanvasRenderingContext2D;
  if (file) {
    if (file.size > limit) throw Error(t("图片超过 8 MiB"));
    const bitmap = await createImageBitmap(file);
    try {
      ctx = canvas(bitmap.width, bitmap.height);
      ctx.drawImage(bitmap, 0, 0);
    } finally { bitmap.close(); }
  } else {
    // 原生快捷键在 Windows/Linux 上会拦截 paste，只有文本为空才尝试图片。
    const image = await readImage();
    try {
      const { width, height } = await image.size();
      ctx = canvas(width, height);
      const pixels = ctx.createImageData(width, height);
      pixels.data.set(await image.rgba());
      ctx.putImageData(pixels, 0, 0);
    } finally { await image.close(); }
  }
  const url = ctx.canvas.toDataURL("image/png");
  const png = url.split(",")[1];
  const bytes = png?.length * 3 / 4 - (png?.endsWith("==") ? 2 : png?.endsWith("=") ? 1 : 0);
  if (!png || bytes > limit) throw Error(t("图片超过 8 MiB"));
  return { url, png, size: ctx.canvas.width + " × " + ctx.canvas.height + " · PNG · " + Math.ceil(bytes / 1024) + " KiB" };
}

type Props = {
  current?: SessionInfo | null;
  endpoint: string;
  term: () => Terminal | undefined;
  blocked: () => boolean;
  generation: () => number;
  turn: (term: Terminal) => number | undefined;
  broadcast: boolean;
  paste: (term: Terminal, sid: string, text: string) => void;
  toast: (kind: "err" | "ok" | "info", text: string, action?: {label: string; title: string; run: () => void}, ttl?: number) => void;
};
type Pending = Awaited<ReturnType<typeof preview>> & { host: string; upload: () => Promise<void> };

export function useClipboardImage(props: Props) {
  const latest = useRef(props);
  latest.current = props;
  const locked = useRef(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (!pending) return;
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, [pending]);

  const prepare = async (input: HTMLTextAreaElement, file?: File) => {
    const { current, toast, endpoint, generation, term, blocked, broadcast, paste } = latest.current;
    const target = term();
    if (locked.current || !target || !current || blocked() || isMobilePlatform()) return;
    if (current.kind !== "ssh" || current.state !== "Connected" || current.persistent_read_only || !endpoint)
      return toast("info", t("请选择已连接的可写 SSH 终端"));
    if (broadcast) return toast("info", t("请先关闭广播再粘贴图片"));
    const sid = current.id;
    const epoch = generation();
    const turn = latest.current.turn(target);
    const draft = input.dataset.testid === "stream-composer-input";
    const live = input.dataset.testid === "stream-live-input";
    if (!draft && !live && target.textarea !== input) return;
    const { value, selectionStart, selectionEnd } = input;
    const start = input.dataset.turn;
    const check = async () => {
      if (live) {
        const last = (await invoke("read_blocks", { sid, limit: 1 })).at(-1);
        if (!start || !last || last.start !== start || !isTurnRunning(last)) throw Error(t("交互已切换，未发送"));
      }
      const p = latest.current;
      if (p.current?.id !== sid || p.current.state !== "Connected" || p.current.persistent_read_only ||
          p.endpoint !== endpoint || p.broadcast || generation() !== epoch || p.term() !== target || p.turn(target) !== turn ||
          !input.isConnected || input.disabled || input.closest("[inert]") || !document.hasFocus() ||
          (draft && input.value !== value)) throw Error(t("交互已切换，未发送"));
    };
    locked.current = true;
    try {
      const image = await preview(file);
      await check();
      if (input !== document.activeElement || blocked()) throw Error(t("交互已切换，未发送"));
      const upload = async () => {
        await check();
        const path = await invoke("upload_clipboard_png", { sid, png: image.png });
        if (!isClipboardPath(path)) throw Error(t("图片路径无效"));
        const remove = async () => {
          try {
            await invoke("remove_clipboard_png", { sid, path });
            toast("ok", t("远端图片已删除"));
          } catch { toast("err", t("清理未确认，请在原主机检查图片和所在目录 {0}", path), undefined, 0); }
        };
        try {
          await check();
          if (draft) {
            input.setRangeText(path, selectionStart, selectionEnd, "end");
            input.dispatchEvent(new Event("input", { bubbles: true }));
          } else paste(target, sid, path);
        } catch (e) { await remove(); throw e; }
        toast("ok", t("图片已上传，路径已插入"), {
          label: t("删除远端图片"), title: path, run: () => void remove(),
        }, 12000);
      };
      setPending({ ...image, host: current.host_name + " · " + endpoint, upload });
    } catch (e) {
      locked.current = false;
      toast("err", friendlyError(e));
    }
  };
  const ref = useRef(prepare);
  ref.current = prepare;
  useEffect(() => {
    const capture = (e: ClipboardEvent) => {
      const input = e.target;
      if (!(input instanceof HTMLTextAreaElement) || input !== document.activeElement ||
          !input.matches(".xterm-helper-textarea, .sc-live-input, .sc-composer-input") ||
          !e.clipboardData || e.clipboardData.getData("text/plain") || isMobilePlatform()) return;
      const file = Array.from(e.clipboardData.files).find(x => /^image\/(png|jpeg|webp)$/.test(x.type));
      if (!file) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      void ref.current(input, file);
    };
    document.addEventListener("paste", capture, true);
    return () => document.removeEventListener("paste", capture, true);
  }, []);

  const read = async () => {
    const owner = document.activeElement;
    const epoch = latest.current.generation();
    const text = await (inTauri ? readText().catch(() => "") : navigator.clipboard.readText());
    if (epoch !== latest.current.generation() || owner !== document.activeElement) return "";
    if (!text && inTauri && owner instanceof HTMLTextAreaElement && owner === document.activeElement &&
        owner.matches(".xterm-helper-textarea, .sc-live-input, .sc-composer-input")) await ref.current(owner);
    return text;
  };
  const close = () => { locked.current = false; setPending(null); };
  const submit = async () => {
    if (!pending || busy) return;
    setBusy(true);
    try { await pending.upload(); }
    catch (e) {
      // 上传中断时保留原主机和清理路径，避免被通用超时提示覆盖。
      const raw = errMsg(e);
      if (raw.includes("/tmp/tinyssh-")) props.toast("err", pending.host + " · " + raw, undefined, 0);
      else props.toast("err", friendlyError(e));
    }
    finally { setBusy(false); close(); }
  };
  return { read, open: !!pending, view: pending && (
    <dialog ref={dialog} className="clip-image" aria-labelledby="clip-heading" data-testid="clip-image"
      onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
      <h3 id="clip-heading">{t("粘贴图片到远端")}</h3>
      <bdi>{pending.host}</bdi>
      <img src={pending.url} alt={t("图片预览")} />
      <small className="mono dim">{pending.size}</small>
      <p>{t("图片保存在远端 /tmp 下的私有目录。仅插入路径，不自动回车。上传后 12 秒内可撤回。")}</p>
      <footer>
        <button className="ghost" disabled={busy} onClick={close}>{t("取消")}</button>
        <button disabled={busy} data-testid="clip-upload" onClick={() => void submit()}>
          {busy ? t("上传中…") : t("上传并插入路径")}
        </button>
      </footer>
    </dialog>
  ) };
}
