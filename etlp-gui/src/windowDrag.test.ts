import { beforeEach, describe, expect, it, vi } from "vitest";

const { startDraggingMock } = vi.hoisted(() => ({
    startDraggingMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
    invoke: startDraggingMock,
}));

import {
    armWindowDrag,
    DRAG_START_DISTANCE_PX,
    NAV_DRAG_START_DISTANCE_PX,
} from "./windowDrag";

describe("armWindowDrag", () => {
    beforeEach(() => {
        startDraggingMock.mockClear();
    });

    it("does not start dragging on a click without movement", () => {
        armWindowDrag(100, 100);
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0 }));
        expect(startDraggingMock).not.toHaveBeenCalled();
    });

    it("ignores movement below the default 4px threshold", () => {
        armWindowDrag(100, 100);
        window.dispatchEvent(
            new MouseEvent("mousemove", { buttons: 1, clientX: 102, clientY: 102 }),
        );
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0 }));
        expect(startDraggingMock).not.toHaveBeenCalled();
    });

    it("uses a higher threshold for nav buttons so jittery clicks do not drag", () => {
        expect(NAV_DRAG_START_DISTANCE_PX).toBeGreaterThan(DRAG_START_DISTANCE_PX);
        const onStart = vi.fn();
        armWindowDrag(100, 100, onStart, NAV_DRAG_START_DISTANCE_PX);
        // 6px would drag blank chrome, but must not drag a nav button.
        window.dispatchEvent(
            new MouseEvent("mousemove", { buttons: 1, clientX: 106, clientY: 100 }),
        );
        expect(startDraggingMock).not.toHaveBeenCalled();
        expect(onStart).not.toHaveBeenCalled();
        // Crossing the nav threshold starts the drag and fires onStart once.
        window.dispatchEvent(
            new MouseEvent("mousemove", {
                buttons: 1,
                clientX: 100 + NAV_DRAG_START_DISTANCE_PX,
                clientY: 100,
            }),
        );
        expect(onStart).toHaveBeenCalledTimes(1);
        expect(startDraggingMock).toHaveBeenCalledWith("start_window_drag");
    });

    it("never starts dragging after the button was released", () => {
        armWindowDrag(100, 100);
        window.dispatchEvent(
            new MouseEvent("mousemove", { buttons: 0, clientX: 200, clientY: 200 }),
        );
        window.dispatchEvent(
            new MouseEvent("mousemove", { buttons: 1, clientX: 200, clientY: 200 }),
        );
        expect(startDraggingMock).not.toHaveBeenCalled();
    });

    it("starts once when moved past the threshold while held", () => {
        const onStart = vi.fn();
        armWindowDrag(100, 100, onStart);
        window.dispatchEvent(
            new MouseEvent("mousemove", { buttons: 1, clientX: 105, clientY: 100 }),
        );
        window.dispatchEvent(
            new MouseEvent("mousemove", { buttons: 1, clientX: 120, clientY: 100 }),
        );
        expect(onStart).toHaveBeenCalledTimes(1);
        expect(startDraggingMock).toHaveBeenCalledWith("start_window_drag");
    });
});
