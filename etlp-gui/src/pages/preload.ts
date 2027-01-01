/**
 * Intent-based chunk prefetch for lazily loaded pages and settings sections.
 *
 * Cold start still only parses the shell and the home view; these loaders are
 * triggered on pointer hover / keyboard focus over navigation targets so the
 * first switch to a not-yet-opened page or settings section resolves from the
 * module cache instead of waiting on a dynamic import round-trip.
 */
import type { SectionId } from "../navState";
import { DEFAULTS_SUB } from "../navState";
import type { SectionTab } from "./Settings";

type PageChunk = "settings" | "logs" | "onboarding";

const pageChunkLoaders: Record<PageChunk, () => Promise<unknown>> = {
    settings: () => import("./Settings"),
    logs: () => import("./Logs"),
    onboarding: () => import("../components/Onboarding"),
};

const settingsSectionLoaders: Record<SectionTab, () => Promise<unknown>> = {
    appearance: () => import("./settings/AppearanceSection"),
    config: () => import("./settings/ConfigSection"),
    player: () => import("./settings/PlayerSection"),
    "version-prefer": () => import("./settings/VersionPreferSection"),
    network: () => import("./settings/NetworkSection"),
    bangumi: () => import("./settings/BangumiSection"),
    trakt: () => import("./settings/TraktSection"),
    "sync-records": () => import("./settings/SyncRecordsSection"),
    "log-settings": () => import("./settings/LogSettingsSection"),
    system: () => import("./settings/SystemSection"),
};

export function preloadPageChunk(page: PageChunk): void {
    void pageChunkLoaders[page]().catch(() => {});
}

export function preloadSettingsSection(section: SectionTab): void {
    void settingsSectionLoaders[section]().catch(() => {});
}

function settingsSectionFor(section: SectionId, sub: string): SectionTab | null {
    switch (section) {
        case "play":
            return sub === "version-prefer" ? "version-prefer" : "player";
        case "sync":
            if (sub === "trakt") return "trakt";
            if (sub === "records") return "sync-records";
            return "bangumi";
        case "logs":
            return sub === "settings" ? "log-settings" : null;
        case "prefs":
            if (sub === "system") return "system";
            if (sub === "network") return "network";
            if (sub === "config") return "config";
            return "appearance";
        default:
            return null;
    }
}

/**
 * Prefetch the chunks a navigation target needs: `sub` is the sub-tab id for
 * the target section (pass `null` for the remembered/default sub-tab).
 */
export function preloadSectionTarget(section: SectionId, sub: string | null): void {
    if (section === "overview") return;
    const resolved = sub ?? DEFAULTS_SUB[section];
    if (section === "logs" && resolved !== "settings") {
        preloadPageChunk("logs");
        return;
    }
    preloadPageChunk("settings");
    const leaf = settingsSectionFor(section, resolved);
    if (leaf) preloadSettingsSection(leaf);
}
