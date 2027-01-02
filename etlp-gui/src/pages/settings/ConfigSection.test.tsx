// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n/provider";
import ConfigSection from "./ConfigSection";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
    invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
    open: vi.fn(),
}));

const SAMPLE_BACKUP = {
    name: "kiseki-backup-20270102.zip",
    path: "D:/backups/kiseki-backup-20270102.zip",
    size: 4096,
    created_ms: Date.UTC(2027, 0, 2, 10, 0, 0),
};

describe("ConfigSection restore feedback (B16)", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
        vi.useFakeTimers();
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
        vi.useRealTimers();
    });

    async function mountAndTriggerRestore(
        addToast: (msg: string, err?: boolean) => void,
    ) {
        const onConfigRestored = vi.fn().mockResolvedValue(undefined);
        await act(async () => {
            root.render(
                <I18nProvider lang="zh-CN">
                    <ConfigSection
                        addToast={addToast}
                        onConfigRestored={onConfigRestored}
                    />
                </I18nProvider>,
            );
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1);
        });

        // Expand backup list and click the restore action, then confirm.
        const expandRow = container.querySelector<HTMLElement>(".backup-chevron");
        expect(expandRow).not.toBeNull();
        await act(async () => {
            expandRow?.click();
        });

        const restoreBtn = Array.from(
            container.querySelectorAll<HTMLButtonElement>(".backup-item button"),
        ).find((b) => b.textContent?.trim() === "还原");
        expect(restoreBtn).toBeDefined();
        await act(async () => {
            restoreBtn?.click();
        });

        const confirmBtn = container.querySelector<HTMLButtonElement>(
            ".modal-card .btn-primary, .modal-card .btn-danger",
        );
        expect(confirmBtn).not.toBeNull();
        return { confirmBtn: confirmBtn!, onConfigRestored };
    }

    it("completes a fast restore immediately without fake progress or modal flash", async () => {
        invokeMock.mockImplementation((cmd: string) => {
            if (cmd === "list_config_backups") return Promise.resolve([SAMPLE_BACKUP]);
            if (cmd === "restore_config") return Promise.resolve(null);
            return Promise.resolve(null);
        });

        const addToast = vi.fn();
        const { confirmBtn, onConfigRestored } = await mountAndTriggerRestore(addToast);

        await act(async () => {
            confirmBtn.click();
            await Promise.resolve();
        });

        // Fast completion finishes immediately without showing the progress modal.
        expect(container.querySelector(".restore-progress-card")).toBeNull();
        expect(onConfigRestored).toHaveBeenCalledTimes(1);
        expect(addToast).toHaveBeenCalledWith("配置已还原");

        // Advancing timers afterwards must not pop up a stale progress modal.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(500);
        });
        expect(container.querySelector(".restore-progress-card")).toBeNull();
    });

    it("shows an indeterminate modal after the anti-flash delay and closes immediately once restore resolves", async () => {
        let resolveRestore!: () => void;
        invokeMock.mockImplementation((cmd: string) => {
            if (cmd === "list_config_backups") return Promise.resolve([SAMPLE_BACKUP]);
            if (cmd === "restore_config") {
                return new Promise<void>((resolve) => {
                    resolveRestore = resolve;
                });
            }
            return Promise.resolve(null);
        });

        const addToast = vi.fn();
        const { confirmBtn, onConfigRestored } = await mountAndTriggerRestore(addToast);

        await act(async () => {
            confirmBtn.click();
            await Promise.resolve();
        });
        // Not shown before the 150ms anti-flash delay.
        expect(container.querySelector(".restore-progress-card")).toBeNull();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(160);
        });
        const modal = container.querySelector(".restore-progress-card");
        expect(modal).not.toBeNull();
        expect(
            modal?.querySelector(".update-progress-track.indeterminate"),
        ).not.toBeNull();
        expect(modal?.textContent).not.toMatch(/\d+%/);

        await act(async () => {
            resolveRestore();
            await Promise.resolve();
        });
        expect(container.querySelector(".restore-progress-card")).toBeNull();
        expect(onConfigRestored).toHaveBeenCalledTimes(1);
        expect(addToast).toHaveBeenCalledTimes(1);
    });

    it("shows semantic restore errors immediately without waiting for the anti-flash delay", async () => {
        invokeMock.mockImplementation((cmd: string) => {
            if (cmd === "list_config_backups") return Promise.resolve([SAMPLE_BACKUP]);
            if (cmd === "restore_config") {
                return Promise.reject("backup is missing config.toml");
            }
            return Promise.resolve(null);
        });

        const addToast = vi.fn();
        const { confirmBtn } = await mountAndTriggerRestore(addToast);

        await act(async () => {
            confirmBtn.click();
            await Promise.resolve();
        });

        const errModal = container.querySelector(".restore-progress-card-error");
        expect(errModal).not.toBeNull();
        expect(errModal?.textContent).toContain("备份");

        const ackBtn = errModal?.querySelector<HTMLButtonElement>(".btn-primary");
        expect(ackBtn).not.toBeNull();
        await act(async () => {
            ackBtn?.click();
        });
        expect(container.querySelector(".restore-progress-card")).toBeNull();
    });
});
