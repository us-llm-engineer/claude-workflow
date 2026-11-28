// What the page remembers about how the human arranged it, per browser and per project (localStorage; a blocked store just means nothing is remembered).
// Remembered: each graph box the human dragged (canvas.ts), the canvas zoom and pan for each Show mode, and the Show mode and list order.
import type { Order, View } from "./filter.js";

const read = <T>(key: string): T | null => { try { const raw = localStorage.getItem(key); return raw ? (JSON.parse(raw) as T) : null; } catch { return null; } };
const write = (key: string, value: unknown): void => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* not remembered */ } };

export interface Viewport { zoom: number; x: number; y: number }
const viewportKey = (slug: string, view: string): string => `cw-canvas-view:${slug}:${view}`;
export function saveViewport(slug: string, view: string, v: Viewport): void { if (Number.isFinite(v.zoom) && Number.isFinite(v.x) && Number.isFinite(v.y)) write(viewportKey(slug, view), v); }
export function loadViewport(slug: string, view: string): Viewport | null {
  const v = read<Viewport>(viewportKey(slug, view));
  return v && Number.isFinite(v.zoom) && v.zoom > 0 && Number.isFinite(v.x) && Number.isFinite(v.y) ? v : null;
}

/** True when at least one box (rendered bounding boxes, in pixels) overlaps the w x h viewport. A restored pan and zoom that frames none of the nodes is stale. */
export function framesAnything(boxes: { x1: number; y1: number; x2: number; y2: number }[], w: number, h: number): boolean {
  return boxes.some((b) => b.x2 > 0 && b.y2 > 0 && b.x1 < w && b.y1 < h);
}

export interface UiMemory { view: View; order: Order }
const uiKey = (slug: string): string => `cw-ui:${slug}`;
export function saveUi(slug: string, m: UiMemory): void { write(uiKey(slug), m); }
export function loadUi(slug: string): Partial<UiMemory> { return read<Partial<UiMemory>>(uiKey(slug)) ?? {}; }
