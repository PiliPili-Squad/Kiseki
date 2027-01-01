import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, maskSensitiveMock } = vi.hoisted(() => ({
    invokeMock: vi.fn(),
    maskSensitiveMock: vi.fn((line: string) => line.replace(/secret/g, "***")),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../logMask", () => ({ maskSensitive: maskSensitiveMock }));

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
        maskSensitiveMock.mockClear();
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
                    offsets: [0],
                    start_bytes: 0,
                    next_bytes: cursor,
                });
            }
            if (cmd === "get_log_lines") {
                logCallCount += 1;
                const lines = nextLines;
                nextLines = [];
                if (lines.length > 0) cursor += 10;
                return Promise.resolve({
                    lines,
                    offsets: lines.map((_, i) => cursor - 10 + i * 5),
                    next_bytes: cursor,
                });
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

describe("Logs stable line identity, cap, and incremental display", () => {
    interface MockState {
        tailLines: string[];
        tailOffsets?: number[];
        tailStartBytes: number;
        tailNextBytes: number;
        pendingLines: string[];
        pendingOffsets?: number[];
        pendingNextBytes?: number;
        cursor: number;
        olderCalls: Array<{ beforeBytes: number; maxLines: number }>;
        olderLines: string[];
        olderOffsets?: number[];
        olderStartBytes: number;
    }

    function installMock(state: MockState) {
        invokeMock.mockImplementation((cmd: string, args?: unknown) => {
            if (cmd === "get_log_paths") {
                return Promise.resolve({ app_log: "/tmp/app.log", mpv_log: null });
            }
            if (cmd === "tail_log") {
                return Promise.resolve({
                    lines: state.tailLines,
                    offsets: state.tailOffsets,
                    start_bytes: state.tailStartBytes,
                    next_bytes: state.tailNextBytes,
                });
            }
            if (cmd === "get_log_lines") {
                const lines = state.pendingLines;
                const offsets = state.pendingOffsets;
                state.pendingLines = [];
                state.pendingOffsets = undefined;
                if (lines.length > 0) {
                    state.cursor =
                        state.pendingNextBytes ?? state.cursor + 10 * lines.length;
                }
                state.pendingNextBytes = undefined;
                return Promise.resolve({
                    lines,
                    offsets,
                    next_bytes: state.cursor,
                });
            }
            if (cmd === "read_log_before") {
                const payload = (args ?? {}) as {
                    beforeBytes?: number;
                    maxLines?: number;
                };
                state.olderCalls.push({
                    beforeBytes: payload.beforeBytes ?? 0,
                    maxLines: payload.maxLines ?? 0,
                });
                return Promise.resolve({
                    lines: state.olderLines,
                    offsets: state.olderOffsets,
                    start_bytes: state.olderStartBytes,
                });
            }
            return Promise.resolve(null);
        });
    }

    async function mountAndTick() {
        await act(async () => {
            root.render(<Logs active addToast={() => {}} />);
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        await flushMicrotasks();
    }

    async function advance(ms: number) {
        await act(async () => {
            await vi.advanceTimersByTimeAsync(ms);
        });
        await flushMicrotasks();
    }

    async function scrollToTop() {
        const body = container.querySelector<HTMLDivElement>(".log-body");
        expect(body).not.toBeNull();
        await act(async () => {
            if (body) body.scrollTop = 0;
            body?.dispatchEvent(new Event("scroll"));
        });
        await advance(20);
    }

    beforeEach(() => {
        vi.useFakeTimers();
        localStorage.clear();
        invokeMock.mockReset();
        maskSensitiveMock.mockClear();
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

    it("keeps existing row keys across tail append and older-page prepend", async () => {
        const state: MockState = {
            tailLines: ["INFO one", "INFO two"],
            tailOffsets: [20, 30],
            tailStartBytes: 20,
            tailNextBytes: 40,
            pendingLines: [],
            cursor: 40,
            olderCalls: [],
            olderLines: ["INFO zero"],
            olderOffsets: [10],
            olderStartBytes: 10,
        };
        installMock(state);
        await mountAndTick();

        const initialNodes = Array.from(container.querySelectorAll(".log-line"));
        expect(initialNodes).toHaveLength(2);

        // Live append: existing DOM rows are not remounted.
        state.pendingLines = ["INFO three"];
        state.pendingOffsets = [40];
        await advance(1500);
        let nodes = Array.from(container.querySelectorAll(".log-line"));
        expect(nodes).toHaveLength(3);
        expect(nodes[0]).toBe(initialNodes[0]);
        expect(nodes[1]).toBe(initialNodes[1]);

        // Prepending an older page keeps the current rows mounted and in place.
        await scrollToTop();
        expect(state.olderCalls).toEqual([{ beforeBytes: 20, maxLines: 200 }]);
        nodes = Array.from(container.querySelectorAll(".log-line"));
        expect(nodes).toHaveLength(4);
        expect(nodes[0].textContent).toContain("zero");
        expect(nodes[1]).toBe(initialNodes[0]);
        expect(nodes[2]).toBe(initialNodes[1]);
        expect(nodes[3].textContent).toContain("three");
    });

    it("falls back to index-based unique keys when offsets are absent", async () => {
        const state: MockState = {
            tailLines: ["INFO a"],
            tailOffsets: undefined,
            tailStartBytes: 0,
            tailNextBytes: 10,
            pendingLines: [],
            cursor: 10,
            olderCalls: [],
            olderLines: [],
            olderStartBytes: 0,
        };
        installMock(state);
        await mountAndTick();
        const first = container.querySelector(".log-line");

        state.pendingLines = ["INFO b"];
        state.pendingOffsets = undefined;
        await advance(1500);
        const nodes = Array.from(container.querySelectorAll(".log-line"));
        expect(nodes).toHaveLength(2);
        expect(nodes[0]).toBe(first);
    });

    it("starts a new key generation after file rotation or truncation", async () => {
        const state: MockState = {
            tailLines: ["INFO a"],
            tailOffsets: [0],
            tailStartBytes: 0,
            tailNextBytes: 10,
            pendingLines: [],
            cursor: 10,
            olderCalls: [],
            olderLines: [],
            olderStartBytes: 0,
        };
        installMock(state);
        await mountAndTick();
        const oldNode = container.querySelector(".log-line");

        // Cursor moves backwards (file truncated/rotated) and the new file's
        // first line reuses byte offset 0: keys must not collide.
        state.pendingLines = ["INFO rotated"];
        state.pendingOffsets = [0];
        state.pendingNextBytes = 5;
        await advance(1500);
        const nodes = Array.from(container.querySelectorAll(".log-line"));
        expect(nodes).toHaveLength(2);
        expect(nodes[0]).toBe(oldNode);
        expect(nodes[0].textContent).toContain("a");
        expect(nodes[1].textContent).toContain("rotated");
    });

    it("caps total resident lines when prepending older pages", async () => {
        const tailCount = 2990;
        const tailLines = Array.from({ length: tailCount }, (_, i) => `INFO t${i}`);
        const tailOffsets = Array.from({ length: tailCount }, (_, i) => 100000 + i * 10);
        const olderLines = Array.from({ length: 200 }, (_, i) => `INFO old${i}`);
        const olderOffsets = Array.from({ length: 200 }, (_, i) => i);
        const state: MockState = {
            tailLines,
            tailOffsets,
            tailStartBytes: 100000,
            tailNextBytes: 100000 + tailCount * 10,
            pendingLines: [],
            cursor: 100000 + tailCount * 10,
            olderCalls: [],
            olderLines,
            olderOffsets,
            olderStartBytes: 0,
        };
        installMock(state);
        await mountAndTick();
        expect(container.querySelectorAll(".log-line")).toHaveLength(tailCount);

        await scrollToTop();
        expect(state.olderCalls).toHaveLength(1);
        const nodes = Array.from(container.querySelectorAll(".log-line"));
        expect(nodes).toHaveLength(3000);
        // Only the newest 10 older lines fit under the cap, kept contiguous.
        expect(nodes[0].textContent).toContain("old190");
        expect(nodes[9].textContent).toContain("old199");
        expect(nodes[10].textContent).toContain("t0");

        // Further scroll-up attempts must not issue more read_log_before calls.
        await scrollToTop();
        expect(state.olderCalls).toHaveLength(1);
    });

    it("caches masking and filter results across live appends", async () => {
        localStorage.setItem("logs_anon", "1");
        const state: MockState = {
            tailLines: ["INFO needle secretA", "INFO other secretB"],
            tailOffsets: [0, 20],
            tailStartBytes: 0,
            tailNextBytes: 40,
            pendingLines: [],
            cursor: 40,
            olderCalls: [],
            olderLines: [],
            olderStartBytes: 0,
        };
        installMock(state);
        await mountAndTick();
        expect(maskSensitiveMock).toHaveBeenCalledTimes(2);

        // Filter for "needle" through the real input handler.
        const input = container.querySelector<HTMLInputElement>(".log-filter-input");
        expect(input).not.toBeNull();
        const valueSetter = Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "value",
        )?.set;
        await act(async () => {
            if (input && valueSetter) {
                valueSetter.call(input, "needle");
                input.dispatchEvent(new Event("input", { bubbles: true }));
            }
        });
        await flushMicrotasks();
        let contents = Array.from(
            container.querySelectorAll(".log-line .log-content"),
        ).map((n) => n.textContent ?? "");
        expect(contents).toHaveLength(1);
        expect(contents[0]).toContain("***A");

        // Appending a non-matching line masks only the new line.
        state.pendingLines = ["INFO plain secretC"];
        state.pendingOffsets = [40];
        await advance(1500);
        expect(maskSensitiveMock).toHaveBeenCalledTimes(3);
        contents = Array.from(container.querySelectorAll(".log-line .log-content")).map(
            (n) => n.textContent ?? "",
        );
        expect(contents).toHaveLength(1);
        expect(contents[0]).toContain("***A");

        // Appending a matching line still masks only that new line.
        state.pendingLines = ["INFO needle secretD"];
        state.pendingOffsets = [60];
        await advance(800);
        expect(maskSensitiveMock).toHaveBeenCalledTimes(4);
        contents = Array.from(container.querySelectorAll(".log-line .log-content")).map(
            (n) => n.textContent ?? "",
        );
        expect(contents).toHaveLength(2);
        expect(contents[0]).toContain("***A");
        expect(contents[1]).toContain("***D");
    });
});
