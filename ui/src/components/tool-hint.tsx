import { useEffect, useLayoutEffect, useRef, useState } from "react";

// One non-interactive hint for the workspace. The button retains its accessible
// name even when the hint is absent or dismissed.
export function ToolHint() {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const tip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let timer: number | undefined;
    let current: HTMLButtonElement | null = null;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const hide = () => {
      if (!current) return;
      window.clearTimeout(timer);
      current = null;
      setAnchor(null);
    };
    const enter = (event: PointerEvent | FocusEvent) => {
      const keyboard = event.type === "focusin";
      if ("pointerType" in event && (event.pointerType !== "mouse" || event.buttons)) return;
      const button = event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>("button[data-tool-hint]") : null;
      if (!button || current === button || (keyboard && !button.matches(":focus-visible"))) return;
      hide();
      current = button;
      timer = window.setTimeout(() => {
        if (button.isConnected && !button.closest("[inert]") && !button.matches('[aria-expanded="true"]')) setAnchor(button);
      }, keyboard ? 100 : 420);
    };
    const leave = (event: PointerEvent | FocusEvent) => {
      if (current && event.target instanceof Node && current.contains(event.target) &&
          !(event.relatedTarget instanceof Node && current.contains(event.relatedTarget))) hide();
    };
    document.addEventListener("pointerover", enter, options);
    document.addEventListener("pointerout", leave, options);
    document.addEventListener("focusin", enter, options);
    document.addEventListener("focusout", leave, options);
    for (const event of ["pointerdown", "keydown", "scroll", "visibilitychange"]) document.addEventListener(event, hide, options);
    window.addEventListener("blur", hide, options);
    window.addEventListener("resize", hide, options);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, []);

  useLayoutEffect(() => {
    const el = tip.current;
    if (!el || !anchor) return;
    const box = anchor.getBoundingClientRect();
    // 字体度量会出现小数像素，offsetWidth 取整会吃掉窗口边缘的留白。
    const { width, height } = el.getBoundingClientRect();
    const left = box.left + (box.width - width) / 2;
    const below = box.bottom + 8;
    el.style.left = Math.max(8, Math.floor(Math.min(left, innerWidth - width - 8))) + "px";
    el.style.top = Math.max(8, below + height <= innerHeight - 8 ? below : box.top - height - 8) + "px";
    const observer = new ResizeObserver(() => {
      if (!anchor.getClientRects().length) setAnchor(null);
    });
    observer.observe(anchor);
    return () => observer.disconnect();
  }, [anchor]);

  if (!anchor) return null;
  const { toolHint, shortcut } = anchor.dataset;
  return (
    <div className="tool-hint" ref={tip} aria-hidden="true" data-testid="tool-hint">
      {toolHint || anchor.getAttribute("aria-label")}
      {shortcut && <kbd>{shortcut}</kbd>}
    </div>
  );
}
