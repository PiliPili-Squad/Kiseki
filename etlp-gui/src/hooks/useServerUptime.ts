import { useEffect, useState, useSyncExternalStore } from "react";

export interface ServerUptimeSnapshot {
    running: boolean;
    /** Authoritative seconds since start at `anchoredAt`, or null when stopped. */
    uptimeSecs: number | null;
    /** `Date.now()` when the authoritative value was last observed. */
    anchoredAt: number;
}

let snapshot: ServerUptimeSnapshot = {
    running: false,
    uptimeSecs: null,
    anchoredAt: Date.now(),
};
const listeners = new Set<() => void>();

/**
 * Publish authoritative service status from a poll or start/stop transition.
 * Unchanged running/uptime values only re-anchor the local clock without
 * notifying subscribers, so periodic polls never re-render the app tree.
 */
export function publishServerUptime(running: boolean, uptimeSecs: number | null): void {
    const nextUptime = running && uptimeSecs != null ? uptimeSecs : null;
    if (snapshot.running === running && snapshot.uptimeSecs === nextUptime) {
        snapshot.anchoredAt = Date.now();
        return;
    }
    snapshot = { running, uptimeSecs: nextUptime, anchoredAt: Date.now() };
    for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function getSnapshot(): ServerUptimeSnapshot {
    return snapshot;
}

/**
 * Live seconds-since-start for the running service. Each consumer owns its own
 * 1-second ticker so only that leaf re-renders; the authoritative value
 * re-anchors on each status poll without involving `AppInner`.
 */
interface UptimeTick {
    uptimeSecs: number;
    anchoredAt: number;
    elapsed: number;
}

export function useServerUptime(visible: boolean): number {
    const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    const [tick, setTick] = useState<UptimeTick | null>(null);

    useEffect(() => {
        if (!visible || !snap.running || snap.uptimeSecs == null) return;
        const update = () => {
            setTick({
                uptimeSecs: snap.uptimeSecs as number,
                anchoredAt: snap.anchoredAt,
                elapsed: Math.max(0, Math.floor((Date.now() - snap.anchoredAt) / 1000)),
            });
        };
        update();
        const iv = setInterval(update, 1000);
        return () => clearInterval(iv);
    }, [visible, snap.running, snap.uptimeSecs, snap.anchoredAt]);

    if (!snap.running || snap.uptimeSecs == null) return 0;
    // Ignore `elapsed` measured against a previous anchor/snapshot so the first
    // render after a poll never overshoots the authoritative value.
    const elapsed =
        tick !== null &&
        tick.uptimeSecs === snap.uptimeSecs &&
        tick.anchoredAt === snap.anchoredAt
            ? tick.elapsed
            : 0;
    return snap.uptimeSecs + elapsed;
}
