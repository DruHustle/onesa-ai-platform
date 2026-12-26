"use client";

import { useEffect, type RefObject } from "react";

/** The question box grows with its text, up to the height set in the stylesheet. */
export function useGrowingBox(boxRef: RefObject<HTMLTextAreaElement | null>, text: string, layout?: unknown) {
  useEffect(() => {
    const element = boxRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [boxRef, text, layout]);
}

export const SendIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 19V5M6 11l6-6 6 6" /></svg>;
export const StopIcon = () => <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /></svg>;
