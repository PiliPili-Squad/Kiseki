import { describe, expect, it } from "vitest";
import { computeSyncCoachmarkPosition, isSyncCoachmarkVisible } from "./syncCoachmark";

describe("isSyncCoachmarkVisible", () => {
    it("defers while onboarding state is unresolved, onboarding is open, or topbar brand coachmark is open", () => {
        expect(
            isSyncCoachmarkVisible({
                unread: true,
                dismissed: false,
                onboardingChecked: false,
                showOnboarding: false,
                isConsole: false,
                brandCoachmarkOpen: false,
            }),
        ).toBe(false);

        expect(
            isSyncCoachmarkVisible({
                unread: true,
                dismissed: false,
                onboardingChecked: true,
                showOnboarding: true,
                isConsole: false,
                brandCoachmarkOpen: false,
            }),
        ).toBe(false);

        expect(
            isSyncCoachmarkVisible({
                unread: true,
                dismissed: false,
                onboardingChecked: true,
                showOnboarding: false,
                isConsole: false,
                brandCoachmarkOpen: true,
            }),
        ).toBe(false);
    });

    it("shows in sidebar mode even if topbar brand coachmark flag is unread", () => {
        expect(
            isSyncCoachmarkVisible({
                unread: true,
                dismissed: false,
                onboardingChecked: true,
                showOnboarding: false,
                isConsole: true,
                brandCoachmarkOpen: true,
            }),
        ).toBe(true);
    });

    it("stays hidden when already read or dismissed", () => {
        expect(
            isSyncCoachmarkVisible({
                unread: false,
                dismissed: false,
                onboardingChecked: true,
                showOnboarding: false,
                isConsole: false,
                brandCoachmarkOpen: false,
            }),
        ).toBe(false);

        expect(
            isSyncCoachmarkVisible({
                unread: true,
                dismissed: true,
                onboardingChecked: true,
                showOnboarding: false,
                isConsole: false,
                brandCoachmarkOpen: false,
            }),
        ).toBe(false);
    });
});

describe("computeSyncCoachmarkPosition", () => {
    it("anchors below the sync tab in topbar mode and clamps within viewport", () => {
        const pos = computeSyncCoachmarkPosition({
            anchor: { left: 480, top: 8, right: 540, bottom: 40, width: 60, height: 32 },
            bubbleWidth: 260,
            bubbleHeight: 68,
            viewportWidth: 1000,
            viewportHeight: 700,
            mode: "topbar",
            isRtl: false,
        });
        expect(pos.arrowSide).toBe("top");
        expect(pos.top).toBe(50);
        expect(pos.left).toBe(380);
        expect(pos.arrowOffset).toBe(130);

        // Near right edge -> clamps inside viewport while keeping arrow on anchor.
        const clamped = computeSyncCoachmarkPosition({
            anchor: { left: 860, top: 8, right: 920, bottom: 40, width: 60, height: 32 },
            bubbleWidth: 260,
            bubbleHeight: 68,
            viewportWidth: 960,
            viewportHeight: 700,
            mode: "topbar",
            isRtl: false,
        });
        expect(clamped.left).toBe(960 - 260 - 12);
        expect(clamped.arrowOffset).toBe(890 - clamped.left);
    });

    it("anchors to the right of sidebar in LTR and to the left of sidebar in RTL", () => {
        const ltr = computeSyncCoachmarkPosition({
            anchor: {
                left: 10,
                top: 140,
                right: 194,
                bottom: 174,
                width: 184,
                height: 34,
            },
            bubbleWidth: 260,
            bubbleHeight: 68,
            viewportWidth: 1000,
            viewportHeight: 700,
            mode: "sidebar",
            isRtl: false,
        });
        expect(ltr.arrowSide).toBe("left");
        expect(ltr.left).toBe(204);
        expect(ltr.top).toBe(123);

        const rtl = computeSyncCoachmarkPosition({
            anchor: {
                left: 806,
                top: 140,
                right: 990,
                bottom: 174,
                width: 184,
                height: 34,
            },
            bubbleWidth: 260,
            bubbleHeight: 68,
            viewportWidth: 1000,
            viewportHeight: 700,
            mode: "sidebar",
            isRtl: true,
        });
        expect(rtl.arrowSide).toBe("right");
        expect(rtl.left).toBe(806 - 260 - 10);
        expect(rtl.top).toBe(123);
    });
});
