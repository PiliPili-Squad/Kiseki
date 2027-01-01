/**
 * Pure positioning and visibility helpers for the one-time sync notification
 * coachmark anchored to the primary "Sync" navigation item.
 */

export const SYNC_COACHMARK_KEY = "kiseki-sync-notify-coachmark-v1";

export interface RectLike {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
}

export interface CoachmarkPosition {
    left: number;
    top: number;
    /** Arrow side relative to the coachmark box. */
    arrowSide: "top" | "left" | "right";
    /** Offset in px along the arrow edge (horizontal for `top`, vertical for `left`/`right`). */
    arrowOffset: number;
}

const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 10;
const ARROW_INSET = 16;

function clamp(v: number, min: number, max: number): number {
    if (max < min) return min;
    return Math.min(Math.max(v, min), max);
}

/**
 * Compute fixed viewport coordinates for the sync coachmark, clamped inside
 * the viewport for both LTR and RTL layouts across topbar and sidebar modes.
 */
export function computeSyncCoachmarkPosition(params: {
    anchor: RectLike;
    bubbleWidth: number;
    bubbleHeight: number;
    viewportWidth: number;
    viewportHeight: number;
    mode: "topbar" | "sidebar";
    isRtl: boolean;
}): CoachmarkPosition {
    const {
        anchor,
        bubbleWidth,
        bubbleHeight,
        viewportWidth,
        viewportHeight,
        mode,
        isRtl,
    } = params;

    const maxLeft = Math.max(
        VIEWPORT_MARGIN,
        viewportWidth - bubbleWidth - VIEWPORT_MARGIN,
    );
    const maxTop = Math.max(
        VIEWPORT_MARGIN,
        viewportHeight - bubbleHeight - VIEWPORT_MARGIN,
    );

    if (mode === "topbar") {
        const anchorCenterX = anchor.left + anchor.width / 2;
        const left = clamp(anchorCenterX - bubbleWidth / 2, VIEWPORT_MARGIN, maxLeft);
        const top = clamp(anchor.bottom + ANCHOR_GAP, VIEWPORT_MARGIN, maxTop);
        const arrowOffset = clamp(
            anchorCenterX - left,
            ARROW_INSET,
            Math.max(ARROW_INSET, bubbleWidth - ARROW_INSET),
        );
        return { left, top, arrowSide: "top", arrowOffset };
    }

    const anchorCenterY = anchor.top + anchor.height / 2;
    const rawLeft = isRtl
        ? anchor.left - bubbleWidth - ANCHOR_GAP
        : anchor.right + ANCHOR_GAP;
    const left = clamp(rawLeft, VIEWPORT_MARGIN, maxLeft);
    const top = clamp(anchorCenterY - bubbleHeight / 2, VIEWPORT_MARGIN, maxTop);
    const arrowOffset = clamp(
        anchorCenterY - top,
        ARROW_INSET,
        Math.max(ARROW_INSET, bubbleHeight - ARROW_INSET),
    );
    return {
        left,
        top,
        arrowSide: isRtl ? "right" : "left",
        arrowOffset,
    };
}

/**
 * Determine whether the sync coachmark should currently be rendered.
 * Defers behind onboarding and (in topbar mode) the brand logo coachmark.
 */
export function isSyncCoachmarkVisible(params: {
    unread: boolean;
    dismissed: boolean;
    onboardingChecked: boolean;
    showOnboarding: boolean;
    isConsole: boolean;
    brandCoachmarkOpen: boolean;
}): boolean {
    if (!params.unread || params.dismissed) return false;
    if (!params.onboardingChecked || params.showOnboarding) return false;
    if (!params.isConsole && params.brandCoachmarkOpen) return false;
    return true;
}
