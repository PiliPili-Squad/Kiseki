// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
    invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
    listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("@tauri-apps/api/webview", () => ({
    getCurrentWebview: () => ({
        setZoom: vi.fn().mockResolvedValue(undefined),
    }),
}));

vi.mock("@tauri-apps/api/window", () => ({
    currentMonitor: vi.fn().mockResolvedValue(null),
    getCurrentWindow: () => ({
        setMinSize: vi.fn().mockResolvedValue(undefined),
        onMoved: vi.fn().mockResolvedValue(() => {}),
        minimize: vi.fn(),
        toggleMaximize: vi.fn(),
        close: vi.fn(),
        startDragging: vi.fn(),
    }),
    LogicalSize: class LogicalSize {
        width: number;
        height: number;
        constructor(width: number, height: number) {
            this.width = width;
            this.height = height;
        }
    },
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
    openUrl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
    open: vi.fn().mockResolvedValue(null),
}));

vi.mock("@tauri-apps/plugin-os", () => ({
    platform: () => "windows",
}));

import App from "./App";

class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
}

describe("App native language sync (B19)", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        localStorage.clear();
        Object.assign(globalThis, {
            IS_REACT_ACT_ENVIRONMENT: true,
            ResizeObserver: ResizeObserverStub,
        });
        invokeMock.mockReset();
        invokeMock.mockImplementation((cmd: string) => {
            if (cmd === "get_config") {
                return Promise.reject("parse config failed: invalid toml");
            }
            if (cmd === "get_onboarding_state") {
                return Promise.resolve({ needed: false });
            }
            if (cmd === "get_server_status") {
                return Promise.resolve({
                    running: true,
                    port: 58000,
                    uptime_secs: 10,
                });
            }
            if (cmd === "get_recent_syncs_page") {
                return Promise.resolve({ total: 0, records: [], today_total: 0 });
            }
            if (cmd === "get_recent_playback_errors") {
                return Promise.resolve([]);
            }
            if (cmd === "list_system_fonts") {
                return Promise.resolve([]);
            }
            return Promise.resolve(null);
        });
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
    });

    it("syncs legacy persisted language on mount and updates native language on Appearance switch even when config.toml is broken", async () => {
        localStorage.setItem("etlp-display", JSON.stringify({ lang: "zh-TW" }));

        await act(async () => {
            root.render(<App />);
        });
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
        });

        expect(invokeMock).toHaveBeenCalledWith("set_app_language", {
            lang: "zh-TW",
        });

        // Open Preferences -> Appearance tab (defaults to Appearance) and switch language to English.
        const navBtns = Array.from(
            container.querySelectorAll<HTMLButtonElement>(".top-nav button, nav button"),
        );
        const prefsBtn = navBtns.find((b) => {
            const txt = b.textContent?.trim() ?? "";
            return txt === "偏好" || txt === "Preferences";
        });
        expect(prefsBtn).toBeDefined();
        await act(async () => {
            prefsBtn?.click();
        });
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
        });

        // Find the language dropdown trigger in Appearance and pick English.
        const langRow = Array.from(container.querySelectorAll<HTMLElement>(".row")).find(
            (r) => r.textContent?.includes("語言") || r.textContent?.includes("语言"),
        );
        expect(langRow).toBeDefined();
        const trigger = langRow?.querySelector<HTMLButtonElement>("button");
        expect(trigger).not.toBeNull();
        await act(async () => {
            trigger?.click();
        });
        const englishOpt = Array.from(
            document.body.querySelectorAll<HTMLButtonElement>("[role='option']"),
        ).find((opt) => opt.textContent?.includes("English"));
        expect(englishOpt).toBeDefined();
        await act(async () => {
            englishOpt?.click();
        });
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
        });

        expect(invokeMock).toHaveBeenCalledWith("set_app_language", {
            lang: "en",
        });
    });
});
