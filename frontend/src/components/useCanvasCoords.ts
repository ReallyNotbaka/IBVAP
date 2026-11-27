import type { CSSProperties } from "react";
import type { Box } from "./OverlayCanvas";

export function clampNorm(val: number): number {
  return Math.max(0, Math.min(1, val));
}

export function clientToNorm(
  clientX: number,
  clientY: number,
  rect: DOMRect,
): [number, number] {
  if (!rect.width || !rect.height) return [0, 0];
  return [
    clampNorm((clientX - rect.left) / rect.width),
    clampNorm((clientY - rect.top) / rect.height),
  ];
}

export function getInspectorStyle(
  box: { x: number; y: number; w: number; h: number } | null,
): CSSProperties | undefined {
  if (!box) return undefined;
  const top = `${Math.min(Math.max(box.y * 100, 12), 55)}%`;
  if (box.x * 100 > 55) {
    return {
      top,
      right: `${Math.min(Math.max(100 - box.x * 100 + 2, 4), 60)}%`,
      maxWidth: "min(280px, calc(100% - 24px))",
    };
  }
  return {
    top,
    left: `${Math.min(Math.max((box.x + box.w) * 100 + 2, 4), 60)}%`,
    maxWidth: "min(280px, calc(100% - 24px))",
  };
}

export function createFallbackThumb(box: Box, size = 160): string {
  if (typeof document === "undefined") return "";
  try {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "";
    ctx.fillStyle = "#0e1214";
    ctx.fillRect(0, 0, size, size);
    ctx.strokeStyle = box.isAlert ? "#ef4444" : "#6ea8ff";
    ctx.lineWidth = 2;
    const m = 18;
    const arm = 22;
    ctx.beginPath();
    ctx.moveTo(m, m + arm);
    ctx.lineTo(m, m);
    ctx.lineTo(m + arm, m);
    ctx.moveTo(size - m - arm, m);
    ctx.lineTo(size - m, m);
    ctx.lineTo(size - m, m + arm);
    ctx.moveTo(m, size - m - arm);
    ctx.lineTo(m, size - m);
    ctx.lineTo(m + arm, size - m);
    ctx.moveTo(size - m - arm, size - m);
    ctx.lineTo(size - m, size - m);
    ctx.lineTo(size - m, size - m - arm);
    ctx.stroke();

    ctx.fillStyle = "#dae1de";
    ctx.font = "bold 13px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const text = (box.targetName || box.label || "TARGET").slice(0, 16).toUpperCase();
    ctx.fillText(text, size / 2, size / 2 - 8);
    if (box.trackId) {
      ctx.fillStyle = "#879590";
      ctx.font = "11px monospace";
      ctx.fillText(`#${box.trackId}`, size / 2, size / 2 + 12);
    }
    return canvas.toDataURL("image/jpeg", 0.85);
  } catch {
    return "";
  }
}
