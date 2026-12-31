import { getCurrentWindow } from "@tauri-apps/api/window";

/** Squared 4px movement threshold before a press becomes a window drag. */
const DRAG_START_DISTANCE_SQ = 16;

/**
 * Arm a frameless-window drag from a `mousedown` event and only invoke
 * `startDragging()` once the pointer moves past a small threshold while the
 * primary button is still held.
 *
 * Invoking `startDragging()` directly inside `mousedown` races the async IPC:
 * a quick click or the first half of a double-click can release the button
 * before Windows receives the request. On Windows that leaves tao's internal
 * `dragging` flag latched with no move loop to clear it, so every later title
 * bar drag is ignored until the window is resized.
 */
export function armWindowDrag(
    clientX: number,
    clientY: number,
    onStart?: () => void,
): void {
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
        if (dx * dx + dy * dy >= DRAG_START_DISTANCE_SQ) {
            cleanup();
            onStart?.();
            void getCurrentWindow().startDragging();
        }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanup);
    window.addEventListener("blur", cleanup);
}
