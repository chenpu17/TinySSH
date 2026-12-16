import { useLayoutEffect, useRef, useState, type ReactElement } from "react";

// 每个历史回合只保留一个占位元素。观察器共享一个滚动容器，测过的高度用于反向滚动。
export function TurnWindow({ children }: { children: ReactElement[] }) {
  const list = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  const count = children.length;
  const ids = children.map(child => String(child.key));
  const keys = JSON.stringify(ids);
  useLayoutEffect(() => {
    const parent = list.current!;
    const root = parent.closest(".sc-feed");
    let active = true;
    const retained = new Set(ids);
    setVisible(prev => Array.from(prev).some(id=>!retained.has(id))
      ? new Set(Array.from(prev).filter(id=>retained.has(id))) : prev);
    const observer = new IntersectionObserver(entries => {
      if (!active) return;
      const changes: [string, boolean][] = [];
      for (const { target, isIntersecting } of entries) {
        const row = target as HTMLElement;
        if (!isIntersecting) {
          if (row.matches(":focus-within") || row.querySelector(".sc-turn-filter, .sc-fold-bar[aria-expanded=true]")) continue;
          if (row.firstElementChild) row.style.setProperty("--turn-height", row.offsetHeight + "px");
        }
        changes.push([ids[Number(row.dataset.index)], isIntersecting]);
      }
      setVisible(prev => {
        let next = prev;
        for (const [index, show] of changes) {
          if (next.has(index) === show) continue;
          if (next === prev) next = new Set(prev);
          if (show) next.add(index);
          else next.delete(index);
        }
        return next;
      });
    }, { root, rootMargin: "720px 0px" });
    for (const row of parent.children) observer.observe(row);
    return () => { active = false; observer.disconnect(); };
  }, [keys]);
  return (
    <div ref={list} className="sc-window">
      {children.map((child, index) => (
        <div className="sc-slot" key={child.key} data-index={index}>
          {visible.has(ids[index]) || index >= count - 3 ? child : null}
        </div>
      ))}
    </div>
  );
}
