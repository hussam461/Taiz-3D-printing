"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

type ScrollMetrics = {
  hasOverflow: boolean;
  thumbWidth: number;
  progress: number;
};

const HIDE_DELAY_MS = 1200;

export function ColorOptionsScroller({ children }: { children: ReactNode }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const pointerInsideRef = useRef(false);
  const [metrics, setMetrics] = useState<ScrollMetrics>({ hasOverflow: false, thumbWidth: 100, progress: 0 });
  const [visible, setVisible] = useState(false);

  const updateMetrics = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const maxScroll = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    const hasOverflow = maxScroll > 2;
    const thumbWidth = hasOverflow ? Math.min(100, (viewport.clientWidth / viewport.scrollWidth) * 100) : 100;
    const progress = hasOverflow ? Math.min(1, Math.abs(viewport.scrollLeft) / maxScroll) : 0;

    setMetrics((current) => {
      if (
        current.hasOverflow === hasOverflow &&
        Math.abs(current.thumbWidth - thumbWidth) < 0.5 &&
        Math.abs(current.progress - progress) < 0.01
      ) return current;

      return { hasOverflow, thumbWidth, progress };
    });
  }, []);

  const scheduleHide = useCallback(() => {
    if (pointerInsideRef.current) return;
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => setVisible(false), HIDE_DELAY_MS);
  }, []);

  const revealIndicator = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport || viewport.scrollWidth - viewport.clientWidth <= 2) return;

    updateMetrics();
    setVisible(true);
    scheduleHide();
  }, [scheduleHide, updateMetrics]);

  const handlePointerEnter = useCallback(() => {
    pointerInsideRef.current = true;
    const viewport = viewportRef.current;
    if (!viewport || viewport.scrollWidth - viewport.clientWidth <= 2) return;

    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    updateMetrics();
    setVisible(true);
  }, [updateMetrics]);

  const handlePointerLeave = useCallback(() => {
    pointerInsideRef.current = false;
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const frame = window.requestAnimationFrame(updateMetrics);
    const observer = new ResizeObserver(updateMetrics);
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);

    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    };
  }, [updateMetrics]);

  return (
    <div className="relative w-full min-w-0 max-w-full">
      <div
        ref={viewportRef}
        className="storefront-color-options w-full min-w-0 max-w-full overflow-x-auto overflow-y-hidden overscroll-x-contain pb-2 touch-pan-x"
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onScroll={revealIndicator}
        onClickCapture={revealIndicator}
        onKeyDownCapture={revealIndicator}
      >
        {children}
      </div>
      {metrics.hasOverflow ? (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-0 bottom-1 z-10 h-[3px] overflow-hidden rounded-full bg-slate-200/70 transition-opacity duration-200 ${visible ? "opacity-100" : "opacity-0"}`}
        >
          <span
            className="absolute top-0 h-full rounded-full bg-slate-400/80 transition-[right,width] duration-100"
            style={{
              width: `${metrics.thumbWidth}%`,
              right: `${metrics.progress * (100 - metrics.thumbWidth)}%`,
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
