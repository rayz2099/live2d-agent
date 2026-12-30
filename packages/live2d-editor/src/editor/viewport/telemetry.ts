import { createStore, useStore } from '../../store/store';

/** 视口高频遥测数据，独立于 uiStore 存储，避免光标/帧率刷新触发 WS 上下文高频上报。 */
export interface ViewportTelemetryState {
  cursor: [number, number] | null;
  fps: number | null;
}

const initialTelemetry: ViewportTelemetryState = {
  cursor: null,
  fps: null,
};

export const viewportTelemetry = createStore<ViewportTelemetryState>(initialTelemetry);

export function setTelemetryCursor(cursor: [number, number] | null): void {
  const cur = viewportTelemetry.get().cursor;
  if (cursor === null && cur === null) return;
  if (
    cursor !== null &&
    cur !== null &&
    Math.round(cursor[0]) === Math.round(cur[0]) &&
    Math.round(cursor[1]) === Math.round(cur[1])
  ) {
    return;
  }
  viewportTelemetry.patch({
    cursor: cursor ? [Math.round(cursor[0]), Math.round(cursor[1])] : null,
  });
}

export function setTelemetryFps(fps: number | null): void {
  if (viewportTelemetry.get().fps === fps) return;
  viewportTelemetry.patch({ fps });
}

export function useViewportTelemetry<T>(selector: (state: ViewportTelemetryState) => T): T {
  return useStore(viewportTelemetry, selector);
}
