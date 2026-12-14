import { useCallback, useLayoutEffect, useRef, useState } from "react";

const empty = { overflow: false, left: false, right: false, hiddenL: 0, hiddenR: 0 };

export function useTabOverflow(
  sid: string | null, collapseRev: number, count: number, names: Readonly<Record<string, string>>,
  scopeId: string | null,
) {
  const tabbarRef = useRef<HTMLDivElement | null>(null);
  const [tabScroll, setTabScroll] = useState(empty);
  const measureTabbar = useCallback(() => {
    const el = tabbarRef.current;
    if (!el) return;
    const width = el.scrollWidth - el.clientWidth;
    const overflow = width > 1;
    const left = el.scrollLeft > 1;
    const right = width - el.scrollLeft > 1;
    let hiddenL = 0, hiddenR = 0;
    if (overflow) {
      const bar = el.getBoundingClientRect();
      for (const tab of el.querySelectorAll(".tab")) {
        const rect = tab.getBoundingClientRect();
        if (rect.right < bar.left - 1) hiddenL++;
        else if (rect.left > bar.right + 1) hiddenR++;
      }
    }
    setTabScroll(prev =>
      prev.overflow === overflow && prev.left === left && prev.right === right &&
      prev.hiddenL === hiddenL && prev.hiddenR === hiddenR
        ? prev : { overflow, left, right, hiddenL, hiddenR });
  }, []);

  // 改名、增减标签只改变内容宽度，容器 ResizeObserver 未必触发。
  useLayoutEffect(measureTabbar, [measureTabbar, count, names, collapseRev]);
  useLayoutEffect(() => {
    const el = tabbarRef.current;
    if (!el) return;
    const reveal = () => {
      el.querySelector(".tab-active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      measureTabbar();
    };
    reveal();
    // 滚动按钮出现时容器会变窄，按实测宽度补滚，无需延时抢回用户滚动位置。
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    return () => observer.disconnect();
  }, [sid, scopeId, collapseRev, measureTabbar]);

  const scrollTabs = (dir: 1 | -1) => {
    const el = tabbarRef.current;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches ||
      document.documentElement.dataset.theme === "eink";
    el?.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: reduce ? "instant" : "smooth" });
  };
  return { tabbarRef, tabScroll, measureTabbar, scrollTabs };
}
