// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultDisplay } from "../display";
import { I18nProvider } from "../i18n/provider";
import Settings from "./Settings";

type SettingsSection = ComponentProps<typeof Settings>["section"];

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
    invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
    listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
    open: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
    openUrl: vi.fn(),
}));

const noopUpdateInstall = {
    downloading: false,
    error: null,
    startInstall: vi.fn().mockResolvedValue(undefined),
};

async function flushTimers() {
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
    });
}

describe("Settings config load error toast deduplication", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
        invokeMock.mockReset();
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

    it("deduplicates repeated load errors across section switches and re-toasts on new configRev or message", async () => {
        let errorText = "parse config failed: invalid toml";
        invokeMock.mockImplementation((cmd: string) => {
            if (cmd === "get_config") return Promise.reject(errorText);
            if (cmd === "get_autostart") return Promise.resolve(false);
            if (cmd === "list_system_fonts") return Promise.resolve([]);
            return Promise.resolve(null);
        });

        const addToast = vi.fn();
        const display = { ...defaultDisplay(), lang: "zh-CN" as const };
        const renderSection = async (section: SettingsSection, configRev = 0) => {
            await act(async () => {
                root.render(
                    <I18nProvider lang="zh-CN">
                        <Settings
                            section={section}
                            addToast={addToast}
                            display={display}
                            onDisplayChange={() => {}}
                            onAbout={() => {}}
                            onOpenOnboarding={() => {}}
                            updateInstall={noopUpdateInstall}
                            configRev={configRev}
                        />
                    </I18nProvider>,
                );
            });
            await flushTimers();
        };

        await renderSection("player", 0);
        expect(addToast).toHaveBeenCalledTimes(1);

        // Switching across config-backed sections under the same failure must not spam toasts.
        await renderSection("network", 0);
        await renderSection("bangumi", 0);
        expect(addToast).toHaveBeenCalledTimes(1);

        // Appearance skips config loading entirely.
        await renderSection("appearance", 0);
        expect(addToast).toHaveBeenCalledTimes(1);

        // A distinct failure message surfaces again.
        errorText = "permission denied";
        await renderSection("player", 0);
        expect(addToast).toHaveBeenCalledTimes(2);

        // A new configRev surfaces again even if the message matches.
        await renderSection("network", 1);
        expect(addToast).toHaveBeenCalledTimes(3);
    });
});
