import { useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

const MINIMIZED_QUERY_DEBOUNCE_MS = 150;

export interface WindowActivityState {
    focused: boolean;
    minimized: boolean;
    documentVisible: boolean;
}

function readDocumentVisible(): boolean {
    if (typeof document === "undefined") return true;
    return !document.hidden;
}

function safeUnlisten(unlisten: (() => void) | undefined): void {
    if (!unlisten) return;
    try {
        unlisten();
    } catch {
        /* ignore */
    }
}

let snapshot: WindowActivityState = {
    focused: true,
    minimized: false,
    documentVisible: readDocumentVisible(),
};
const listeners = new Set<() => void>();
let cleanupTracking: (() => void) | null = null;

function notify(): void {
    for (const listener of listeners) listener();
}

function updateSnapshot(patch: Partial<WindowActivityState>): void {
    const nextFocused = patch.focused ?? snapshot.focused;
    const nextMinimized = patch.minimized ?? snapshot.minimized;
    const nextVisible = patch.documentVisible ?? snapshot.documentVisible;
    if (
        nextFocused === snapshot.focused &&
        nextMinimized === snapshot.minimized &&
        nextVisible === snapshot.documentVisible
    ) {
        return;
    }
    snapshot = {
        focused: nextFocused,
        minimized: nextMinimized,
        documentVisible: nextVisible,
    };
    notify();
}

function startTracking(): () => void {
    let cancelled = false;
    let unlistenFocus: (() => void) | undefined;
    let unlistenResize: (() => void) | undefined;
    let unlistenMove: (() => void) | undefined;
    let queryTimer: ReturnType<typeof setTimeout> | null = null;

    const currentVisible = readDocumentVisible();
    if (
        snapshot.focused !== true ||
        snapshot.minimized !== false ||
        snapshot.documentVisible !== currentVisible
    ) {
        snapshot = {
            focused: true,
            minimized: false,
            documentVisible: currentVisible,
        };
    }

    const onVisibilityChange = () => {
        if (!cancelled) {
            updateSnapshot({ documentVisible: readDocumentVisible() });
        }
    };
    if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityChange);
    }

    const clearQueryTimer = () => {
        if (queryTimer !== null) {
            clearTimeout(queryTimer);
            queryTimer = null;
        }
    };

    const cleanup = () => {
        cancelled = true;
        clearQueryTimer();
        if (typeof document !== "undefined") {
            document.removeEventListener("visibilitychange", onVisibilityChange);
        }
        safeUnlisten(unlistenFocus);
        safeUnlisten(unlistenResize);
        safeUnlisten(unlistenMove);
    };

    let win;
    try {
        win = getCurrentWindow();
    } catch {
        return cleanup;
    }

    const queryMinimized = () => {
        try {
            win.isMinimized()
                .then((value) => {
                    if (!cancelled) updateSnapshot({ minimized: value });
                })
                .catch(() => {});
        } catch {
            /* ignore */
        }
    };

    const scheduleMinimizedQuery = () => {
        clearQueryTimer();
        queryTimer = setTimeout(() => {
            queryTimer = null;
            if (!cancelled) queryMinimized();
        }, MINIMIZED_QUERY_DEBOUNCE_MS);
    };

    try {
        win.isFocused()
            .then((value) => {
                if (!cancelled) updateSnapshot({ focused: value });
            })
            .catch(() => {});
    } catch {
        /* ignore */
    }
    queryMinimized();

    try {
        win.onFocusChanged(({ payload }) => {
            if (!cancelled) updateSnapshot({ focused: payload });
        })
            .then((fn) => {
                if (cancelled) safeUnlisten(fn);
                else unlistenFocus = fn;
            })
            .catch(() => {});
    } catch {
        /* ignore */
    }

    // Windows WebView2 can leave `document.hidden` unreliable on minimize;
    // mirror native zero-size resize + `isMinimized()` so the dial and
    // polling always pause when minimized regardless of visibility signal.
    try {
        win.onResized(({ payload }) => {
            if (cancelled) return;
            if (payload.width === 0 || payload.height === 0) {
                clearQueryTimer();
                updateSnapshot({ minimized: true });
                return;
            }
            scheduleMinimizedQuery();
        })
            .then((fn) => {
                if (cancelled) safeUnlisten(fn);
                else unlistenResize = fn;
            })
            .catch(() => {});
    } catch {
        /* ignore */
    }

    try {
        win.onMoved(() => {
            if (!cancelled) scheduleMinimizedQuery();
        })
            .then((fn) => {
                if (cancelled) safeUnlisten(fn);
                else unlistenMove = fn;
            })
            .catch(() => {});
    } catch {
        /* ignore */
    }

    return cleanup;
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    if (listeners.size === 1) {
        cleanupTracking = startTracking();
    }
    return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
            cleanupTracking?.();
            cleanupTracking = null;
            // Reset module state when no subscribers remain so subsequent mounts
            // (and isolated tests) never observe stale focus/minimized flags.
            snapshot = {
                focused: true,
                minimized: false,
                documentVisible: readDocumentVisible(),
            };
        }
    };
}

function getSnapshot(): WindowActivityState {
    const visible = readDocumentVisible();
    if (listeners.size === 0 && snapshot.documentVisible !== visible) {
        snapshot = {
            focused: true,
            minimized: false,
            documentVisible: visible,
        };
    }
    return snapshot;
}

/**
 * Track the main window's real focus / minimized state alongside document
 * visibility through a single shared listener set across all consumers.
 */
export function useWindowActivity(): WindowActivityState {
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
