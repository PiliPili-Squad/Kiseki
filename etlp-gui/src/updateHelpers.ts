import type { T } from "./i18n";

const UPDATE_LAST_AUTO_CHECK_KEY = "etlp-update-last-auto-check";
const AUTO_UPDATE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export function recordAutoUpdateCheckNow(): void {
    try {
        localStorage.setItem(UPDATE_LAST_AUTO_CHECK_KEY, String(Date.now()));
    } catch {
        /* ignore storage quota / privacy mode errors */
    }
}

export function isAutoUpdateCooldownActive(now = Date.now()): boolean {
    try {
        const raw = localStorage.getItem(UPDATE_LAST_AUTO_CHECK_KEY);
        if (!raw) return false;
        const last = Number(raw);
        return (
            Number.isFinite(last) &&
            last > 0 &&
            now >= last &&
            now - last < AUTO_UPDATE_COOLDOWN_MS
        );
    } catch {
        return false;
    }
}

export function mapUpdateError(e: unknown, t: T): string | null {
    const raw = String(e);
    if (raw.includes("update already in progress")) {
        return t("ov_update_in_progress");
    }
    if (raw.includes("github rate limited")) {
        return t("ov_update_rate_limited");
    }
    if (raw.includes("update checksum mismatch")) {
        return t("ov_update_checksum_mismatch");
    }
    return null;
}
