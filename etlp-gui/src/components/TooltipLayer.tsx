import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

const VIEWPORT_MARGIN = 8;
const TRIGGER_GAP = 8;
const TIP_ID = "kiseki-tooltip";

/**
 * Single shared Kiseki tooltip layer.
 *
 * Any element carrying `data-tip="…"` (read by a document-level event
 * delegation) shows the unified tooltip instead of the OS native `title`
 * box. `data-tip-placement="right"` anchors the tooltip beside the trigger
 * (used by the collapsed icon rail). Content is rendered with `pre-line`, so
 * newline-separated rich lines are preserved. Pointer events never reach the
 * layer, and scroll / resize / click / Escape hide it immediately.
 */
export function TooltipLayer() {
    const tipRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const tip = tipRef.current;
        if (!tip) return;

        let active: HTMLElement | null = null;

        const clearDescribedBy = (target: HTMLElement | null) => {
            if (target?.getAttribute("aria-describedby") === TIP_ID) {
                target.removeAttribute("aria-describedby");
            }
        };

        // Keep the visible tooltip in sync when a trigger's dynamic `data-tip`
        // changes while it is hovered/focused (e.g. status or progress copy).
        const attrObserver = new MutationObserver(() => {
            if (!active) return;
            if (!active.isConnected) {
                hide();
                return;
            }
            const next = active.getAttribute("data-tip");
            if (!next) {
                hide();
                return;
            }
            if (next !== tip.textContent) place(active);
        });

        // Hide if polling/list updates remove the active trigger from the DOM.
        const removalObserver = new MutationObserver(() => {
            if (active && !active.isConnected) hide();
        });

        const hide = () => {
            attrObserver.disconnect();
            removalObserver.disconnect();
            clearDescribedBy(active);
            active = null;
            if (tip.style.display !== "none") {
                tip.style.display = "none";
                tip.textContent = "";
            }
        };

        const place = (trigger: HTMLElement) => {
            const text = trigger.getAttribute("data-tip");
            if (!text) {
                hide();
                return;
            }
            if (active && active !== trigger) clearDescribedBy(active);
            active = trigger;
            trigger.setAttribute("aria-describedby", TIP_ID);
            attrObserver.disconnect();
            attrObserver.observe(trigger, {
                attributes: true,
                attributeFilter: ["data-tip"],
            });
            removalObserver.disconnect();
            removalObserver.observe(document.body, {
                childList: true,
                subtree: true,
            });
            tip.textContent = text;
            tip.style.display = "block";

            const rect = trigger.getBoundingClientRect();
            const tipRect = tip.getBoundingClientRect();
            const vw = window.innerWidth || document.documentElement.clientWidth || 0;
            const vh = window.innerHeight || document.documentElement.clientHeight || 0;
            const placement = trigger.getAttribute("data-tip-placement");

            let left: number;
            let top: number;

            if (placement === "right") {
                left = rect.right + TRIGGER_GAP;
                if (left + tipRect.width > vw - VIEWPORT_MARGIN) {
                    left = rect.left - TRIGGER_GAP - tipRect.width;
                }
                top = rect.top + rect.height / 2 - tipRect.height / 2;
            } else {
                left = rect.left + rect.width / 2 - tipRect.width / 2;
                const above = rect.top - TRIGGER_GAP - tipRect.height;
                const below = rect.bottom + TRIGGER_GAP;
                if (above >= VIEWPORT_MARGIN) {
                    top = above;
                } else if (below + tipRect.height <= vh - VIEWPORT_MARGIN) {
                    top = below;
                } else {
                    top =
                        rect.top >= vh - rect.bottom
                            ? Math.max(VIEWPORT_MARGIN, above)
                            : Math.min(vh - tipRect.height - VIEWPORT_MARGIN, below);
                }
            }

            left = Math.min(
                Math.max(VIEWPORT_MARGIN, left),
                Math.max(VIEWPORT_MARGIN, vw - tipRect.width - VIEWPORT_MARGIN),
            );
            top = Math.min(
                Math.max(VIEWPORT_MARGIN, top),
                Math.max(VIEWPORT_MARGIN, vh - tipRect.height - VIEWPORT_MARGIN),
            );

            tip.style.left = `${Math.round(left)}px`;
            tip.style.top = `${Math.round(top)}px`;
        };

        const triggerOf = (target: EventTarget | null): HTMLElement | null => {
            if (!(target instanceof Element)) return null;
            return target.closest<HTMLElement>("[data-tip]");
        };

        const onMouseOver = (event: MouseEvent) => {
            const trigger = triggerOf(event.target);
            if (!trigger) return;
            place(trigger);
        };

        const onMouseOut = (event: MouseEvent) => {
            if (!active) return;
            if (!(event.target instanceof Node) || !active.contains(event.target)) return;
            const related = event.relatedTarget;
            if (related instanceof Node && active.contains(related)) return;
            // Moving onto another tooltip trigger (or from a nested badge back
            // to its parent row) hands off on the next mouseover without a
            // hide/show flash.
            if (related instanceof Element && related.closest("[data-tip]")) {
                return;
            }
            hide();
        };

        const onFocusIn = (event: FocusEvent) => {
            const trigger = triggerOf(event.target);
            if (!trigger) return;
            // Keyboard-only: pointer clicks should not pin a tooltip.
            let focusVisible = true;
            const target = event.target;
            if (target instanceof HTMLElement) {
                try {
                    focusVisible = target.matches(":focus-visible");
                } catch {
                    focusVisible = true;
                }
            }
            if (focusVisible) place(trigger);
        };

        const onFocusOut = (event: FocusEvent) => {
            if (!active) return;
            if (!(event.target instanceof Node) || !active.contains(event.target)) return;
            const related = event.relatedTarget;
            if (related instanceof Node && active.contains(related)) return;
            hide();
        };

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") hide();
        };

        const onScrollOrResize = () => hide();
        const onClickOrDown = () => hide();
        const onVisibilityChange = () => {
            if (document.visibilityState === "hidden") hide();
        };

        document.addEventListener("mouseover", onMouseOver);
        document.addEventListener("mouseout", onMouseOut);
        document.addEventListener("focusin", onFocusIn);
        document.addEventListener("focusout", onFocusOut);
        document.addEventListener("keydown", onKeyDown);
        document.addEventListener("mousedown", onClickOrDown, true);
        document.addEventListener("click", onClickOrDown, true);
        document.addEventListener("visibilitychange", onVisibilityChange);
        window.addEventListener("blur", hide);
        window.addEventListener("scroll", onScrollOrResize, true);
        window.addEventListener("resize", onScrollOrResize);

        return () => {
            attrObserver.disconnect();
            removalObserver.disconnect();
            clearDescribedBy(active);
            document.removeEventListener("mouseover", onMouseOver);
            document.removeEventListener("mouseout", onMouseOut);
            document.removeEventListener("focusin", onFocusIn);
            document.removeEventListener("focusout", onFocusOut);
            document.removeEventListener("keydown", onKeyDown);
            document.removeEventListener("mousedown", onClickOrDown, true);
            document.removeEventListener("click", onClickOrDown, true);
            document.removeEventListener("visibilitychange", onVisibilityChange);
            window.removeEventListener("blur", hide);
            window.removeEventListener("scroll", onScrollOrResize, true);
            window.removeEventListener("resize", onScrollOrResize);
        };
    }, []);

    return createPortal(
        <div
            ref={tipRef}
            id={TIP_ID}
            className="k-tip"
            role="tooltip"
            style={{ display: "none" }}
        />,
        document.body,
    );
}
