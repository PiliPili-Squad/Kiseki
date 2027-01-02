import type { PlaybackErrorDto } from "./settings/types";

/** Upper bound mirrored from the backend so the drawer can never grow unbounded. */
export const PLAYBACK_ERROR_LIMIT = 50;

/**
 * Merge incoming playback errors into the current bounded list, keeping the
 * newest record (by `timestamp_ms`, breaking ties by higher `id`) for each
 * dedupe slot so a stale async snapshot can never overwrite a fresher live
 * event.
 */
export function mergePlaybackErrors(
    prev: readonly PlaybackErrorDto[],
    incoming: readonly PlaybackErrorDto[],
    limit = PLAYBACK_ERROR_LIMIT,
): PlaybackErrorDto[] {
    if (incoming.length === 0) return [...prev];
    const ordered = [...incoming, ...prev].sort(
        (a, b) => b.timestamp_ms - a.timestamp_ms || b.id - a.id,
    );
    const merged: PlaybackErrorDto[] = [];
    for (const rec of ordered) {
        if (!merged.some((kept) => isSameErrorSlot(kept, rec))) {
            merged.push(rec);
            if (merged.length >= limit) break;
        }
    }
    return merged;
}

function isSameErrorSlot(a: PlaybackErrorDto, b: PlaybackErrorDto): boolean {
    if (a.id === b.id) return true;
    const keyA = a.dedupe_key ?? "";
    const keyB = b.dedupe_key ?? "";
    if (keyA.length > 0 && keyA === keyB) return true;
    return (
        keyA.length === 0 &&
        keyB.length === 0 &&
        a.item_title === b.item_title &&
        a.episode === b.episode
    );
}

/**
 * Derive the unread badge count from the currently visible error list and the
 * set of user-acknowledged error ids.
 */
export function countUnreadPlaybackErrors(
    errors: readonly PlaybackErrorDto[],
    acknowledged: ReadonlySet<number>,
    isOpen: boolean,
): number {
    if (isOpen) return 0;
    let count = 0;
    for (const rec of errors) {
        if (!acknowledged.has(rec.id)) count += 1;
    }
    return count;
}

/** Mark every error in `errors` as acknowledged by the user. */
export function acknowledgePlaybackErrors(
    errors: readonly PlaybackErrorDto[],
    acknowledged: Set<number>,
): void {
    for (const rec of errors) {
        acknowledged.add(rec.id);
    }
}
