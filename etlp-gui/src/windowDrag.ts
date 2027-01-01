import { invoke } from "@tauri-apps/api/core";

/** Default 4px movement threshold on blank window chrome. */
export const DRAG_START_DISTANCE_PX = 4;

/** Higher 10px movement threshold on nav buttons so quick clicks never misfire. */
export const NAV_DRAG_START_DISTANCE_PX = 10;

/**
 * Arm a frameless-window drag from a `mousedown` event and only invoke
 * `startDragging()` once the pointer moves past a movement threshold while the
 * primary button is still held.
 *
 * Invoking a native drag directly inside `mousedown` races the async IPC:
 * a quick click or the first half of a double-click can release the button
 * before Windows receives the request. On Windows the backend command re-checks
 * the real physical primary button state on the UI thread immediately before
 * starting the move loop, so released presses are ignored safely.
 */
export function armWindowDrag(
    clientX: number,
    clientY: number,
    onStart?: () => void,
    thresholdPx = DRAG_START_DISTANCE_PX,
): void {
    const thresholdSq = thresholdPx * thresholdPx;
    let active = true;
    const cleanup = () => {
        if (!active) return;
        active = false;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", cleanup);
        window.removeEventListener("blur", cleanup);
    };
    const onMove = (moveEvent: MouseEvent) => {
        if ((moveEvent.buttons & 1) === 0) {
            cleanup();
            return;
        }
        const dx = moveEvent.clientX - clientX;
        const dy = moveEvent.clientY - clientY;
        if (dx * dx + dy * dy >= thresholdSq) {
            cleanup();
            onStart?.();
            void invoke("start_window_drag");
        }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
    window.addEventListener("blur", cleanup);
}
