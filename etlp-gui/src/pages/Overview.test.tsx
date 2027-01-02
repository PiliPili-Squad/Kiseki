import { act, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, openUrlMock } = vi.hoisted(() => ({
    invokeMock: vi.fn(),
    openUrlMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: openUrlMock }));

import Overview from "./Overview";
import { I18nContext, LocaleContext, makeT } from "../i18n";
import { de } from "../i18n/de";
import { en } from "../i18n/en";

const HOME_CURTAIN_KEY = "kiseki-home-curtain";

class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
}

const noop = () => {};

interface JumpApi {
    jump: () => void;
}

let consumedSeqs: number[] = [];

type SyncRecordFixture = Record<string, unknown>;

function makeLocalOnlyRecord(id = 202): SyncRecordFixture {
    return {
        id,
        timestamp_ms: Date.now(),
        title: "本地-only 影片",
        series_title: "本地-only 影片",
        season_label: null,
        watched_summary: "",
        backfill_count: 0,
        is_movie: true,
        results: [],
        playback: { server: "jellyfin", web_url: null },
    };
}

function makeFailedRecord(id: number): SyncRecordFixture {
    return {
        id,
        timestamp_ms: Date.now(),
        title: `失败番剧 ${id}`,
        series_title: `失败番剧 ${id}`,
        season_label: "S1",
        watched_summary: "E1",
        backfill_count: 0,
        is_movie: false,
        results: [
            {
                platform: "trakt",
                outcome: {
                    kind: "failed",
                    target_title: `失败番剧 ${id}`,
                    reason: "unmatched",
                    url: null,
                },
            },
        ],
        playback: null,
    };
}

function makeRecord(id = 101): SyncRecordFixture {
    return {
        id,
        timestamp_ms: Date.now(),
        title: "测试番剧",
        series_title: "测试番剧",
        season_label: "S1",
        watched_summary: "E1",
        backfill_count: 0,
        is_movie: false,
        results: [
            {
                platform: "bangumi",
                outcome: {
                    kind: "succeeded",
                    target_title: "测试番剧",
                    current_summary: "E1",
                    backfill_summary: "",
                    backfill_count: 0,
                    backfill_single_segment: true,
                    episodes_summary: "E1",
                    url: null,
                },
            },
        ],
        playback: null,
    };
}

let syncHoldNext = false;
let syncGate: (() => void) | null = null;

function setupInvoke(
    records: SyncRecordFixture[],
    opts: { todayTotal?: number; config?: Record<string, unknown> } = {},
) {
    syncHoldNext = false;
    syncGate = null;
    const page = () => ({
        total: records.length,
        records,
        ...(opts.todayTotal === undefined ? {} : { today_total: opts.todayTotal }),
    });
    invokeMock.mockImplementation((command: string) => {
        if (command === "get_config") {
            return Promise.resolve({
                bangumi_enabled: true,
                bangumi_access_token: "t",
                ...(opts.config ?? {}),
            });
        }
        if (command === "get_recent_syncs_page") {
            if (syncHoldNext) {
                syncHoldNext = false;
                return new Promise((resolve) => {
                    syncGate = () => resolve(page());
                });
            }
            return Promise.resolve(page());
        }
        return Promise.resolve(null);
    });
    return () => {
        if (syncGate) {
            const release = syncGate;
            syncGate = null;
            release();
        }
    };
}

function Harness({
    apiRef,
    staticMotion = false,
    dialPaused = false,
    running = true,
    initialJump = null,
    onOpenSync = noop,
}: {
    apiRef: { current: JumpApi | null };
    staticMotion?: boolean;
    dialPaused?: boolean;
    running?: boolean;
    initialJump?: { seq: number } | null;
    onOpenSync?: () => void;
}) {
    const [jump, setJump] = useState<{ seq: number } | null>(initialJump ?? null);
    const seqRef = useRef(initialJump?.seq ?? 0);
    useEffect(() => {
        apiRef.current = {
            jump: () => setJump({ seq: ++seqRef.current }),
        };
    }, [apiRef]);
    return (
        <Overview
            addToast={noop}
            status={{ running, port: 58000, uptime_secs: running ? 12 : null }}
            staticMotion={staticMotion}
            dialPaused={dialPaused}
            onOpenBangumiMapping={noop}
            onOpenSync={onOpenSync}
            onToggleService={noop}
            pendingTimelineJump={jump}
            onConsumeTimelineJump={(seq) => {
                consumedSeqs.push(seq);
                setJump((prev) => (prev && prev.seq === seq ? null : prev));
            }}
        />
    );
}

let container: HTMLDivElement;
let root: Root;
let mounted = false;

async function mount(node: ReactNode) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mounted = true;
    await act(async () => {
        root.render(node);
    });
}

async function unmount() {
    if (!mounted) return;
    mounted = false;
    await act(async () => {
        root.unmount();
    });
    container.remove();
}

async function waitFor(check: () => void, timeout = 2000) {
    const start = performance.now();
    let lastError: unknown;
    for (;;) {
        try {
            check();
            return;
        } catch (error) {
            lastError = error;
            if (performance.now() - start > timeout) throw lastError;
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 15));
            });
        }
    }
}

const stage = () => container?.querySelector<HTMLElement>(".ov-stage") ?? null;
const trail = () => container?.querySelector<HTMLElement>(".ov-trail") ?? null;
const curtain = () => container?.querySelector<HTMLElement>(".ov-curtain") ?? null;

describe("Overview notification timeline jump", () => {
    beforeEach(() => {
        localStorage.clear();
        consumedSeqs = [];
        invokeMock.mockReset();
        openUrlMock.mockReset();
        Object.assign(globalThis, {
            IS_REACT_ACT_ENVIRONMENT: true,
            ResizeObserver: ResizeObserverStub,
        });
    });

    it("animates the curtain open when a notification jump arrives on a mounted dial with a saved closed pref", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "closed");
        const release = setupInvoke([makeRecord()]);
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() => {
            expect(stage()?.classList.contains("is-closed")).toBe(true);
            expect(trail()?.hasAttribute("inert")).toBe(true);
            expect(trail()?.getAttribute("aria-hidden")).toBe("true");
        });

        // Hold the jump's refresh so we can prove the layout effect neither
        // settles nor drags the curtain back while the jump is pending.
        syncHoldNext = true;
        await act(async () => {
            apiRef.current?.jump();
        });
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 25));
        });
        expect(stage()?.classList.contains("is-closed")).toBe(true);
        expect(curtain()?.style.transition ?? "").not.toContain("420ms");
        expect(curtain()?.style.transform ?? "").toMatch(/translate3d\([^,]+,\s*0%/);

        await act(async () => {
            release();
            await Promise.resolve();
        });
        await waitFor(() => {
            expect(stage()?.classList.contains("is-open")).toBe(true);
            expect(trail()?.hasAttribute("inert")).toBe(false);
            expect(trail()?.getAttribute("aria-hidden")).toBe("false");
        });
        expect(curtain()?.style.transition ?? "").toContain("420ms");
        expect(curtain()?.style.transform ?? "").toContain("-100%");

        // Consumed only after the 460ms transition window, then stays open.
        expect(consumedSeqs).toEqual([]);
        await waitFor(() => expect(consumedSeqs).toEqual([1]), 1500);
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
        });
        expect(stage()?.classList.contains("is-open")).toBe(true);
        expect(curtain()?.style.transform ?? "").toContain("-100%");
        await unmount();
    });

    it("plays the curtain animation when Overview mounts fresh with a pending jump", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "closed");
        setupInvoke([makeRecord()]);
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} initialJump={{ seq: 1 }} />);
        await waitFor(() => {
            expect(stage()?.classList.contains("is-open")).toBe(true);
            expect(trail()?.hasAttribute("inert")).toBe(false);
            expect(trail()?.getAttribute("aria-hidden")).toBe("false");
        });
        expect(curtain()?.style.transition ?? "").toContain("420ms");
        expect(curtain()?.style.transform ?? "").toContain("-100%");
        await waitFor(() => expect(consumedSeqs).toEqual([1]), 1500);
        await unmount();
    });

    it("reveals immediately without a transition under static motion", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "closed");
        setupInvoke([makeRecord()]);
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} staticMotion initialJump={{ seq: 1 }} />);
        await waitFor(() => {
            expect(stage()?.classList.contains("is-open")).toBe(true);
            expect(curtain()?.style.transition).toBe("none");
            expect(curtain()?.style.transform ?? "").toContain("-100%");
        });
        await waitFor(() => expect(consumedSeqs).toEqual([1]), 600);
        await unmount();
    });

    it("scrolls to top and consumes immediately when the timeline is already open", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "open");
        setupInvoke([makeRecord()]);
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() => expect(stage()?.classList.contains("is-open")).toBe(true));
        await act(async () => {
            apiRef.current?.jump();
        });
        await waitFor(() => expect(consumedSeqs).toEqual([1]), 600);
        expect(curtain()?.style.transition).toBe("none");
        expect(stage()?.classList.contains("is-open")).toBe(true);
        await unmount();
    });

    it("renders the digest failure entry and cycles today's failed rows", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "closed");
        setupInvoke([makeFailedRecord(1), makeRecord(2), makeFailedRecord(3)]);
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() => expect(stage()?.classList.contains("is-closed")).toBe(true));
        await waitFor(() => {
            const failBtn = container.querySelector<HTMLElement>(".digest-fail-btn");
            expect(failBtn?.textContent).toContain("2 条失败");
        });

        // First failure entry click opens the curtain and flashes row 1.
        await act(async () => {
            container.querySelector<HTMLButtonElement>(".digest-fail-btn")?.click();
        });
        await waitFor(() => {
            expect(stage()?.classList.contains("is-open")).toBe(true);
            expect(
                container
                    .querySelector(".tl-row.is-flash")
                    ?.getAttribute("data-record-id"),
            ).toBe("1");
        });

        // Next failure click cycles to the second failed row.
        await act(async () => {
            container.querySelector<HTMLButtonElement>(".day-fail-btn")?.click();
        });
        await waitFor(() =>
            expect(
                container
                    .querySelector(".tl-row.is-flash")
                    ?.getAttribute("data-record-id"),
            ).toBe("3"),
        );
        await unmount();
    });

    it("uses the backend today total for overflow beyond the first page", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "closed");
        setupInvoke(
            Array.from({ length: 30 }, (_, i) => makeRecord(i + 1)),
            { todayTotal: 35 },
        );
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() => expect(stage()?.classList.contains("is-closed")).toBe(true));
        await waitFor(() => {
            expect(container.querySelectorAll(".dtick").length).toBe(30);
            expect(container.querySelector(".tick-more")?.textContent).toBe("+5");
            expect(container.querySelector(".digest-count")?.textContent).toContain("35");
        });
        await unmount();
    });

    it("caps today digest ticks and reports the hidden count", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "closed");
        setupInvoke(Array.from({ length: 35 }, (_, i) => makeRecord(i + 1)));
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() => expect(stage()?.classList.contains("is-closed")).toBe(true));
        await waitFor(() => {
            expect(container.querySelectorAll(".dtick").length).toBe(30);
            expect(container.querySelector(".tick-more")?.textContent).toBe("+5");
            expect(container.querySelector(".digest-count")?.textContent).toContain("35");
        });
        await unmount();
    });

    it("keeps non-link nodes keyboard focusable with the node tooltip trigger", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "open");
        setupInvoke([makeLocalOnlyRecord()]);
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() => expect(stage()?.classList.contains("is-open")).toBe(true));
        const node = container.querySelector<HTMLElement>(".tl-node-wrap");
        expect(node).not.toBeNull();
        expect(node?.getAttribute("tabindex")).toBe("0");
        expect(node?.getAttribute("role")).toBe("img");
        expect(node?.getAttribute("aria-label")).toContain("本地-only 影片");
        expect(node?.getAttribute("data-tip")).toContain("本地-only 影片");
        const row = container.querySelector<HTMLElement>(".tl-row");
        expect(row?.hasAttribute("tabindex")).toBe(false);
        const title = container.querySelector<HTMLElement>(".tl-title");
        expect(title?.hasAttribute("data-tip")).toBe(false);
        expect(title?.hasAttribute("tabindex")).toBe(false);
        await unmount();
    });

    it("starts curtain drag only from the lift control, not from the dial", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "closed");
        setupInvoke([makeRecord()]);
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() => expect(stage()?.classList.contains("is-closed")).toBe(true));

        const pointer = (target: EventTarget, type: string, clientY: number) => {
            const ev = new MouseEvent(type, {
                bubbles: true,
                clientX: 100,
                clientY,
                button: 0,
            });
            Object.defineProperty(ev, "isPrimary", { value: true });
            Object.defineProperty(ev, "pointerId", { value: 1 });
            target.dispatchEvent(ev);
        };

        // A drag that begins on the dial must not pull the curtain.
        await act(async () => {
            pointer(
                container.querySelector(".dial-core-content") as HTMLElement,
                "pointerdown",
                400,
            );
            pointer(window, "pointermove", 300);
        });
        expect(stage()?.classList.contains("is-dragging")).toBe(false);
        expect(curtain()?.style.transform ?? "").toMatch(/translate3d\([^,]+,\s*0%/);

        // The same gesture on the lift control does start the curtain pull.
        await act(async () => {
            pointer(
                container.querySelector(".curtain-lift") as HTMLElement,
                "pointerdown",
                400,
            );
            pointer(window, "pointermove", 300);
        });
        await waitFor(() =>
            expect(stage()?.classList.contains("is-dragging")).toBe(true),
        );
        await unmount();
    });

    it("uses loaded records when the notification refresh fails instead of closing", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "closed");
        setupInvoke([makeRecord()]);
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() => expect(stage()?.classList.contains("is-closed")).toBe(true));

        // Make the post-click refresh fail while the already loaded record exists.
        invokeMock.mockImplementation((command: string) => {
            if (command === "get_recent_syncs_page") {
                return Promise.reject(new Error("ipc down"));
            }
            return Promise.resolve(null);
        });

        await act(async () => {
            apiRef.current?.jump();
        });
        await waitFor(() => expect(stage()?.classList.contains("is-open")).toBe(true));
        await waitFor(() => expect(consumedSeqs).toEqual([1]), 1500);
        expect(curtain()?.style.transform ?? "").toContain("-100%");
        await unmount();
    });

    it("keeps the dial and consumes the intent when a refresh returns no records", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "closed");
        setupInvoke([]);
        const apiRef: { current: JumpApi | null } = { current: null };

        await mount(<Harness apiRef={apiRef} initialJump={{ seq: 1 }} />);
        await waitFor(() => expect(consumedSeqs).toEqual([1]), 1000);
        expect(stage()?.classList.contains("is-closed")).toBe(true);
        expect(stage()?.classList.contains("is-open")).toBe(false);
        expect(curtain()?.style.transform ?? "").toMatch(/translate3d\([^,]+,\s*0%/);
        await unmount();
    });

    it("splits the dial into independent compositor layers and pauses on all states", async () => {
        localStorage.setItem(HOME_CURTAIN_KEY, "closed");
        setupInvoke([makeRecord()]);
        const apiRef: { current: JumpApi | null } = { current: null };

        // Running, closed, visible, active -> independent spinning layers.
        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() => expect(stage()?.classList.contains("is-closed")).toBe(true));
        expect(
            container.querySelector("svg.dial-layer.dial-ring-outer.dial-spin-ccw"),
        ).not.toBeNull();
        expect(
            container.querySelector("svg.dial-layer.dial-ring-mid.dial-spin-cw"),
        ).not.toBeNull();
        expect(container.querySelector("svg.dial-layer.dial-core-bg")).not.toBeNull();
        expect(
            container.querySelector(".dial-hero")?.classList.contains("is-spinning"),
        ).toBe(true);

        // Blur / minimize pause keeps full opacity (is-paused, not is-stopped).
        await act(async () => {
            root.render(<Harness apiRef={apiRef} dialPaused />);
        });
        expect(
            container.querySelector(".dial-hero")?.classList.contains("is-paused"),
        ).toBe(true);
        expect(
            container.querySelector(".dial-hero")?.classList.contains("is-stopped"),
        ).toBe(false);
        expect(
            container.querySelector(".dial-hero")?.classList.contains("is-spinning"),
        ).toBe(false);

        // Static motion pauses rotation.
        await act(async () => {
            root.render(<Harness apiRef={apiRef} staticMotion />);
        });
        expect(
            container.querySelector(".dial-hero")?.classList.contains("is-paused"),
        ).toBe(true);

        // Offline stops rotation with is-stopped class.
        await act(async () => {
            root.render(<Harness apiRef={apiRef} running={false} />);
        });
        expect(
            container.querySelector(".dial-hero")?.classList.contains("is-stopped"),
        ).toBe(true);
        expect(
            container.querySelector(".dial-hero")?.classList.contains("is-spinning"),
        ).toBe(false);
        await unmount();
    });

    it("surfaces Trakt refresh_pending and reauth_required restrainedly and stays quiet when connected", async () => {
        const apiRef: { current: JumpApi | null } = { current: null };

        // Connected: zero daily noise (no Trakt chip rendered).
        setupInvoke([makeRecord()], {
            config: { trakt_enabled: true, trakt_status: "connected" },
        });
        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() => expect(stage()).not.toBeNull());
        expect(container.querySelector(".ov-trakt-chip")).toBeNull();
        await unmount();

        // Refresh pending: muted neutral chip with tooltip, no failure diamond.
        setupInvoke([makeRecord()], {
            config: { trakt_enabled: true, trakt_status: "refresh_pending" },
        });
        await mount(<Harness apiRef={apiRef} />);
        await waitFor(() =>
            expect(container.querySelector(".ov-trakt-chip")).not.toBeNull(),
        );
        const pendingChip = container.querySelector(
            ".ov-trakt-chip",
        ) as HTMLButtonElement;
        expect(pendingChip.classList.contains("is-reauth")).toBe(false);
        expect(pendingChip.querySelector(".ov-trakt-dot")).not.toBeNull();
        expect(pendingChip.getAttribute("data-tip")).toBeTruthy();
        await unmount();

        // Reauth required: diamond indicator + clicking navigates to sync settings.
        const openSync = vi.fn();
        setupInvoke([makeRecord()], {
            config: { trakt_enabled: true, trakt_status: "reauth_required" },
        });
        await mount(<Harness apiRef={apiRef} onOpenSync={openSync} />);
        await waitFor(() =>
            expect(container.querySelector(".ov-trakt-chip.is-reauth")).not.toBeNull(),
        );
        const reauthChip = container.querySelector(
            ".ov-trakt-chip.is-reauth",
        ) as HTMLButtonElement;
        expect(reauthChip.querySelector(".day-fail-diamond")).not.toBeNull();
        await act(async () => {
            reauthChip.click();
        });
        expect(openSync).toHaveBeenCalledTimes(1);
        await unmount();
    });

    it("renders smart relative headings (0..6d), weekday subtitles (>=7d), and lightweight year dividers", async () => {
        vi.useFakeTimers({
            now: new Date(2027, 0, 2, 12, 0, 0),
            toFake: ["Date"],
        });
        try {
            localStorage.setItem(HOME_CURTAIN_KEY, "open");
            const recAt = (id: number, y: number, m: number, d: number, h = 10) => ({
                ...makeRecord(id),
                timestamp_ms: new Date(y, m - 1, d, h, 30, 0).getTime(),
            });
            setupInvoke([
                recAt(1, 2027, 1, 2, 9),
                recAt(2, 2027, 1, 2, 3),
                recAt(3, 2027, 1, 1, 19),
                recAt(4, 2026, 12, 31, 1),
                recAt(5, 2026, 12, 30, 5),
                recAt(6, 2026, 12, 27, 10),
                recAt(7, 2026, 12, 26, 10),
                recAt(8, 2025, 12, 15, 22),
            ]);
            const apiRef: { current: JumpApi | null } = { current: null };

            await mount(<Harness apiRef={apiRef} />);
            await waitFor(() => {
                expect(container?.querySelectorAll(".day-block").length).toBe(7);
            });

            const blocks = Array.from(
                container?.querySelectorAll(".day-block") ?? [],
            ).map((el) => ({
                divider: el.querySelector(".day-year-divider")?.textContent ?? null,
                tag: el.querySelector(".day-tag")?.textContent ?? "",
                meta: el.querySelector(".day-date")?.textContent ?? "",
            }));

            expect(blocks).toEqual([
                { divider: null, tag: "今天", meta: "1月2日 · 2 条" },
                { divider: null, tag: "昨天", meta: "1月1日 · 1 条" },
                { divider: "2026", tag: "前天", meta: "12月31日 · 1 条" },
                { divider: null, tag: "3天前", meta: "12月30日 · 1 条" },
                { divider: null, tag: "6天前", meta: "12月27日 · 1 条" },
                { divider: null, tag: "12月26日", meta: "周六 · 1 条" },
                { divider: "2025", tag: "12月15日", meta: "周一 · 1 条" },
            ]);
        } finally {
            await unmount();
            vi.useRealTimers();
        }
    });

    it("shows a top year divider when the newest record is from a prior year and supports English locale", async () => {
        vi.useFakeTimers({
            now: new Date(2027, 0, 2, 12, 0, 0),
            toFake: ["Date"],
        });
        try {
            localStorage.setItem(HOME_CURTAIN_KEY, "open");
            const recAt = (id: number, y: number, m: number, d: number) => ({
                ...makeRecord(id),
                timestamp_ms: new Date(y, m - 1, d, 10, 0, 0).getTime(),
            });
            setupInvoke([recAt(1, 2026, 12, 31), recAt(2, 2026, 12, 15)]);
            const apiRef: { current: JumpApi | null } = { current: null };

            await mount(
                <LocaleContext.Provider value="en">
                    <I18nContext.Provider value={makeT(en, "en")}>
                        <Harness apiRef={apiRef} />
                    </I18nContext.Provider>
                </LocaleContext.Provider>,
            );
            await waitFor(() => {
                expect(container?.querySelectorAll(".day-block").length).toBe(2);
            });

            const blocks = Array.from(
                container?.querySelectorAll(".day-block") ?? [],
            ).map((el) => ({
                divider: el.querySelector(".day-year-divider")?.textContent ?? null,
                tag: el.querySelector(".day-tag")?.textContent ?? "",
                meta: el.querySelector(".day-date")?.textContent ?? "",
                hasClear: el.querySelector(".tl-clear-btn") !== null,
            }));

            expect(blocks).toEqual([
                {
                    divider: "2026",
                    tag: "2 days ago",
                    meta: "December 31 · 1 item",
                    hasClear: true,
                },
                {
                    divider: null,
                    tag: "December 15",
                    meta: "Tue · 1 item",
                    hasClear: false,
                },
            ]);
        } finally {
            await unmount();
            vi.useRealTimers();
        }
    });

    it("keeps 0..6d relative headings consistently localized in non-zh/en locales and guards invalid/future timestamps", async () => {
        vi.useFakeTimers({
            now: new Date(2027, 0, 2, 12, 0, 0),
            toFake: ["Date"],
        });
        try {
            localStorage.setItem(HOME_CURTAIN_KEY, "open");
            const recAt = (id: number, y: number, m: number, d: number) => ({
                ...makeRecord(id),
                timestamp_ms: new Date(y, m - 1, d, 10, 0, 0).getTime(),
            });
            setupInvoke([
                { ...makeRecord(90), timestamp_ms: Number.NaN },
                recAt(91, 2027, 1, 5),
                recAt(92, 2027, 1, 2),
                recAt(93, 2027, 1, 1),
                recAt(94, 2026, 12, 31),
                recAt(95, 2026, 12, 30),
            ]);
            const apiRef: { current: JumpApi | null } = { current: null };

            await mount(
                <LocaleContext.Provider value="de">
                    <I18nContext.Provider value={makeT(de, "de")}>
                        <Harness apiRef={apiRef} />
                    </I18nContext.Provider>
                </LocaleContext.Provider>,
            );
            await waitFor(() => {
                expect(container?.querySelectorAll(".day-block").length).toBe(6);
            });

            const blocks = Array.from(
                container?.querySelectorAll(".day-block") ?? [],
            ).map((el) => ({
                divider: el.querySelector(".day-year-divider")?.textContent ?? null,
                tag: el.querySelector(".day-tag")?.textContent ?? "",
                meta: el.querySelector(".day-date")?.textContent ?? "",
            }));

            expect(blocks).toEqual([
                { divider: null, tag: "Unbekanntes Datum", meta: "1 Einträge" },
                { divider: null, tag: "5. Januar", meta: "Di · 1 Einträge" },
                { divider: null, tag: "Heute", meta: "2. Januar · 1 Einträge" },
                { divider: null, tag: "Gestern", meta: "1. Januar · 1 Einträge" },
                { divider: "2026", tag: "Vorgestern", meta: "31. Dezember · 1 Einträge" },
                {
                    divider: null,
                    tag: "Vor 3 Tagen",
                    meta: "30. Dezember · 1 Einträge",
                },
            ]);
        } finally {
            await unmount();
            vi.useRealTimers();
        }
    });
});
