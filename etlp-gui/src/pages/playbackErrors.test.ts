import { describe, expect, it } from "vitest";
import {
    acknowledgePlaybackErrors,
    countUnreadPlaybackErrors,
    mergePlaybackErrors,
} from "./playbackErrors";
import type { PlaybackErrorDto } from "./settings/types";

function makeError(
    id: number,
    overrides: Partial<PlaybackErrorDto> = {},
): PlaybackErrorDto {
    return {
        id,
        item_title: "Show",
        episode: 1,
        code: "player_spawn_failed",
        reason: "boom",
        timestamp_ms: 1000 + id,
        dedupe_key: `1|1|Show`,
        ...overrides,
    };
}

describe("playbackErrors", () => {
    it("does not double count when a live event and snapshot deliver the same record", () => {
        const acknowledged = new Set<number>();
        const live = makeError(1);
        const afterLive = mergePlaybackErrors([], [live]);
        const afterSnapshot = mergePlaybackErrors(afterLive, [live]);
        expect(afterSnapshot).toHaveLength(1);
        expect(countUnreadPlaybackErrors(afterSnapshot, acknowledged, false)).toBe(1);
    });

    it("preserves unread count across Overview remounts while the drawer stayed closed", () => {
        const acknowledged = new Set<number>();
        const stored = [makeError(1)];
        // First mount receives failure while drawer is closed.
        const firstMount = mergePlaybackErrors([], stored);
        expect(countUnreadPlaybackErrors(firstMount, acknowledged, false)).toBe(1);

        // User switches tabs and returns without having opened the drawer:
        // component state starts empty and re-fetches stored errors.
        const remount = mergePlaybackErrors([], stored);
        expect(countUnreadPlaybackErrors(remount, acknowledged, false)).toBe(1);
    });

    it("collapses repeated failures with the same dedupe_key without inflating unread", () => {
        const acknowledged = new Set<number>();
        const first = makeError(1, { dedupe_key: "media|/a/ep1.mkv" });
        const second = makeError(2, { dedupe_key: "media|/a/ep1.mkv" });
        const third = makeError(3, { dedupe_key: "media|/a/ep1.mkv" });

        let list = mergePlaybackErrors([], [first]);
        list = mergePlaybackErrors(list, [second]);
        list = mergePlaybackErrors(list, [third]);

        expect(list.map((r) => r.id)).toEqual([3]);
        expect(countUnreadPlaybackErrors(list, acknowledged, false)).toBe(1);
    });

    it("clears unread once acknowledged and stays zero across remounts", () => {
        const acknowledged = new Set<number>();
        const list = mergePlaybackErrors(
            [],
            [makeError(1), makeError(2, { dedupe_key: "2|2|Other" })],
        );
        expect(countUnreadPlaybackErrors(list, acknowledged, false)).toBe(2);

        // User opens the drawer.
        acknowledgePlaybackErrors(list, acknowledged);
        expect(countUnreadPlaybackErrors(list, acknowledged, true)).toBe(0);
        // Closing or remounting keeps those ids acknowledged.
        expect(countUnreadPlaybackErrors(list, acknowledged, false)).toBe(0);

        // A new failure arriving while the drawer is open is acknowledged immediately.
        const third = makeError(3, { dedupe_key: "3|3|New" });
        const updated = mergePlaybackErrors(list, [third]);
        acknowledgePlaybackErrors([third], acknowledged);
        expect(countUnreadPlaybackErrors(updated, acknowledged, false)).toBe(0);
    });

    it("does not let a stale async snapshot overwrite a newer live failure or drop its unread badge", () => {
        const acknowledged = new Set<number>([1]);
        const stale = makeError(1, {
            timestamp_ms: 1000,
            reason: "old failure",
            dedupe_key: "media|/a/ep1.mkv",
        });
        const fresher = makeError(2, {
            timestamp_ms: 2000,
            reason: "new failure",
            dedupe_key: "media|/a/ep1.mkv",
        });

        // Live event arrives before the older snapshot resolves.
        const afterLive = mergePlaybackErrors([], [fresher]);
        const afterStaleSnapshot = mergePlaybackErrors(afterLive, [stale]);

        expect(afterStaleSnapshot).toHaveLength(1);
        expect(afterStaleSnapshot[0]?.id).toBe(2);
        expect(afterStaleSnapshot[0]?.reason).toBe("new failure");
        expect(countUnreadPlaybackErrors(afterStaleSnapshot, acknowledged, false)).toBe(
            1,
        );
    });

    it("breaks same-millisecond ties in favor of the higher id", () => {
        const older = makeError(1, {
            timestamp_ms: 5000,
            dedupe_key: "media|/a/ep1.mkv",
        });
        const newer = makeError(2, {
            timestamp_ms: 5000,
            dedupe_key: "media|/a/ep1.mkv",
        });

        const merged = mergePlaybackErrors([newer], [older]);
        expect(merged.map((r) => r.id)).toEqual([2]);
    });

    it("tolerates missing dedupe_key on legacy or malformed payloads", () => {
        const legacyA = {
            ...makeError(1, { timestamp_ms: 1000 }),
            dedupe_key: undefined as unknown as string,
        };
        const legacyB = {
            ...makeError(2, { timestamp_ms: 2000 }),
            dedupe_key: undefined as unknown as string,
        };

        const merged = mergePlaybackErrors([legacyA], [legacyB]);
        expect(merged.map((r) => r.id)).toEqual([2]);
    });
});
