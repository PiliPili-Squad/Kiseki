import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useDocumentVisible } from "./useDocumentVisible";

const MINIMIZED_QUERY_DEBOUNCE_MS = 150;

export interface WindowActivityState {
    focused: boolean;
    minimized: boolean;
    documentVisible: boolean;
}

function safeUnlisten(unlisten: (() => void) | undefined): void {
    if (!unlisten) return;
    try {
        unlisten();
    } catch {
        /* ignore */
    }
}

/**
 * Track the main window's real focus / minimized state alongside document
 * visibility. Native minimize state is mirrored from `isMinimized()` with a
 * zero-size resize fast path and a debounced query for resize/move events, so
 * rapid geometry events never trigger one IPC call per event.
 */
export function useWindowActivity(): WindowActivityState {
    const documentVisible = useDocumentVisible();
    const [focused, setFocused] = useState(true);
    const [minimized, setMinimized] = useState(false);

    useEffect(() => {
        let win;
        try {
            win = getCurrentWindow();
        } catch {
            return;
        }
        let cancelled = false;
        let unlistenFocus: (() => void) | undefined;
        let unlistenResize: (() => void) | undefined;
        let unlistenMove: (() => void) | undefined;
        let queryTimer: ReturnType<typeof setTimeout> | null = null;

        const clearQueryTimer = () => {
            if (queryTimer !== null) {
                clearTimeout(queryTimer);
                queryTimer = null;
            }
        };

        const queryMinimized = () => {
            try {
                win.isMinimized()
                    .then((value) => {
                        if (!cancelled) setMinimized(value);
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
                    if (!cancelled) setFocused(value);
                })
                .catch(() => {});
        } catch {
            /* ignore */
        }
        queryMinimized();

        try {
            win.onFocusChanged(({ payload }) => {
                if (!cancelled) setFocused(payload);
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
                    setMinimized(true);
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

        return () => {
            cancelled = true;
            clearQueryTimer();
            safeUnlisten(unlistenFocus);
            safeUnlisten(unlistenResize);
            safeUnlisten(unlistenMove);
        };
    }, []);

    return { focused, minimized, documentVisible };
}
