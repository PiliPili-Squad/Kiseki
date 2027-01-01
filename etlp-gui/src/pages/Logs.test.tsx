import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
    invokeMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

import Logs from "./Logs";

let container: HTMLDivElement;
let root: Root;

async function flushMicrotasks() {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

describe("Logs adaptive polling", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        localStorage.clear();
        invokeMock.mockReset();
        Object.defineProperty(document, "hidden", {
            configurable: true,
            get: () => false,
        });
        Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
        vi.useRealTimers();
    });

    it("backs off while idle, resets on new lines, wakes on clear, and pauses when hidden/inactive", async () => {
        let logCallCount = 0;
        let nextLines: string[] = [];
        let cursor = 10;

        invokeMock.mockImplementation((cmd: string) => {
            if (cmd === "get_log_paths") {
                return Promise.resolve({ app_log: "/tmp/app.log", mpv_log: null });
            }
            if (cmd === "tail_log") {
                return Promise.resolve({
                    lines: ["INFO start"],
                    start_bytes: 0,
                    next_bytes: cursor,
                });
            }
            if (cmd === "get_log_lines") {
                logCallCount += 1;
                const lines = nextLines;
                nextLines = [];
                if (lines.length > 0) cursor += 10;
                return Promise.resolve({ lines, next_bytes: cursor });
            }
            if (cmd === "clear_log_file") {
                cursor = 0;
                return Promise.resolve(null);
            }
            return Promise.resolve(null);
        });

        await act(async () => {
            root.render(<Logs active addToast={() => {}} />);
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        await flushMicrotasks();
        expect(logCallCount).toBe(1);

        // Idle streak 1 -> delay 1500ms
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1000);
        });
        expect(logCallCount).toBe(1);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(500);
        });
        await flushMicrotasks();
        expect(logCallCount).toBe(2);

        // Idle streak 2 -> delay 3000ms
        await act(async () => {
            await vi.advanceTimersByTimeAsync(2000);
        });
        expect(logCallCount).toBe(2);
        nextLines = ["INFO fresh"];
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1000);
        });
        await flushMicrotasks();
        expect(logCallCount).toBe(3);

        // New lines reset backoff to 800ms.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(800);
        });
        await flushMicrotasks();
        expect(logCallCount).toBe(4);

        // Advance deep into idle backoff (1500 + 3000 -> waiting on 5000ms step).
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
        });
        await flushMicrotasks();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(3000);
        });
        await flushMicrotasks();
        const beforeClear = logCallCount;

        // Manual double-click clear must cancel the pending 5000ms timer and wake immediately.
        const clearBtn = container.querySelector<HTMLButtonElement>(".log-clear-btn");
        expect(clearBtn).not.toBeNull();
        await act(async () => {
            clearBtn?.click();
        });
        await act(async () => {
            clearBtn?.click();
        });
        await flushMicrotasks();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(50);
        });
        await flushMicrotasks();
        expect(logCallCount).toBe(beforeClear + 1);

        // Hiding the document pauses polling completely; restoring visibility resumes immediately.
        const beforeHidden = logCallCount;
        await act(async () => {
            Object.defineProperty(document, "hidden", {
                configurable: true,
                get: () => true,
            });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(15000);
        });
        expect(logCallCount).toBe(beforeHidden);

        await act(async () => {
            Object.defineProperty(document, "hidden", {
                configurable: true,
                get: () => false,
            });
            document.dispatchEvent(new Event("visibilitychange"));
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        await flushMicrotasks();
        expect(logCallCount).toBe(beforeHidden + 1);

        // Switching away pauses polling completely.
        const beforeInactive = logCallCount;
        await act(async () => {
            root.render(<Logs active={false} addToast={() => {}} />);
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(15000);
        });
        expect(logCallCount).toBe(beforeInactive);
    });
});
