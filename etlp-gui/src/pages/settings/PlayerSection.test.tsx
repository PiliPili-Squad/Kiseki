// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n/provider";
import PlayerSection from "./PlayerSection";
import { detectPlayerFromPath, type ConfigDto } from "./types";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
    invoke: (...args: unknown[]) => invokeMock(...args),
}));

function makeCfg(overrides: Partial<ConfigDto> = {}): ConfigDto {
    return {
        player: "mpv",
        player_path: "",
        fullscreen: false,
        disable_audio: false,
        pretty_title: true,
        kill_process_at_start: false,
        completion_percent: 90,
        resume_rewind_sec: 0,
        chapters_priority: "fallback",
        item_limit: 0,
        ...overrides,
    } as ConfigDto;
}

describe("PlayerSection path precedence and conflict hints (B14)", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
        invokeMock.mockReset();
        invokeMock.mockResolvedValue(true);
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

    it("detects players solely from executable filename with aliases and ignores parent dirs", () => {
        expect(detectPlayerFromPath("D:\\mpv\\vlc.exe")).toBe("vlc");
        expect(detectPlayerFromPath("/opt/vlc/bin/mpv")).toBe("mpv");
        expect(detectPlayerFromPath("C:\\Tools\\ddplay\\ddplay.exe")).toBe("dandanplay");
        expect(detectPlayerFromPath("C:\\Program Files\\MPC-HC\\mpc-hc64.exe")).toBe(
            "mpc-hc",
        );
        expect(detectPlayerFromPath("/Applications/IINA.app/")).toBe("iina");
        expect(detectPlayerFromPath("C:\\Players\\myplayer.exe")).toBeNull();
    });

    it("shows a non-blocking conflict warning when path executable differs from selected player type", async () => {
        const update = vi.fn();
        await act(async () => {
            root.render(
                <I18nProvider lang="zh-CN">
                    <PlayerSection
                        cfg={makeCfg({ player: "mpv", player_path: "D:\\Apps\\vlc.exe" })}
                        update={update}
                        addToast={() => {}}
                    />
                </I18nProvider>,
            );
        });

        const warn = container.querySelector(".path-warn-hint");
        expect(warn).not.toBeNull();
        expect(warn?.textContent).toContain("VLC");
        expect(warn?.textContent).toContain("mpv");
        expect(container.querySelector(".path-info-hint")).toBeNull();

        // Saving a conflicting path is not blocked (player_path still takes precedence).
        const input = container.querySelector<HTMLInputElement>("input.input.code");
        expect(input).not.toBeNull();
        await act(async () => {
            input?.focus();
            const setter = Object.getOwnPropertyDescriptor(
                window.HTMLInputElement.prototype,
                "value",
            )?.set;
            setter?.call(input, "D:\\Apps\\PotPlayerMini64.exe");
            input?.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => {
            input?.blur();
        });
        expect(update).toHaveBeenCalledWith(
            "dev",
            "player_path",
            "D:\\Apps\\PotPlayerMini64.exe",
        );
    });

    it("does not false-positive when parent directory mentions another player", async () => {
        await act(async () => {
            root.render(
                <I18nProvider lang="zh-CN">
                    <PlayerSection
                        cfg={makeCfg({ player: "vlc", player_path: "D:\\mpv\\vlc.exe" })}
                        update={() => {}}
                        addToast={() => {}}
                    />
                </I18nProvider>,
            );
        });

        expect(container.querySelector(".path-warn-hint")).toBeNull();
        expect(container.querySelector(".path-info-hint")).toBeNull();
    });

    it("does not warn conflict for a renamed executable and instead shows neutral info", async () => {
        await act(async () => {
            root.render(
                <I18nProvider lang="zh-CN">
                    <PlayerSection
                        cfg={makeCfg({
                            player: "mpv",
                            player_path: "D:\\Apps\\myplayer.exe",
                        })}
                        update={() => {}}
                        addToast={() => {}}
                    />
                </I18nProvider>,
            );
        });

        expect(container.querySelector(".path-warn-hint")).toBeNull();
        const info = container.querySelector(".path-info-hint");
        expect(info).not.toBeNull();
        expect(info?.textContent).toContain("mpv");
    });
});
