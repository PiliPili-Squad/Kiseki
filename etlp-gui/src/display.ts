export type FixedAccentColor =
    | "blue"
    | "indigo"
    | "purple"
    | "pink"
    | "red"
    | "orange"
    | "teal"
    | "green";

export type AccentColor = "auto" | FixedAccentColor;

export type ThemeMode = "system" | "light" | "dark";

/** Brand-native style plus the 12 legacy palettes kept for compatibility. */
export type UiStyle =
    | "kiseki"
    | "classic"
    | "charcoal"
    | "slate"
    | "vesper"
    | "github-dark"
    | "vscode"
    | "one-dark"
    | "tokyo-night"
    | "catppuccin"
    | "dracula"
    | "everforest"
    | "nord";

/** Topbar primary navigation pill style. */
export type NavStyle = "boxed" | "flat";

/** Optional ambient background atmosphere (pure CSS, zero cost). */
export type BgAtmos = "none" | "corners" | "mist";

/** Motion level for the logo track + view transitions. */
export type MotionLevel = "flow10" | "instant" | "static";

const VALID_UI_STYLES: ReadonlySet<string> = new Set<UiStyle>([
    "kiseki",
    "classic",
    "charcoal",
    "slate",
    "vesper",
    "github-dark",
    "vscode",
    "one-dark",
    "tokyo-night",
    "catppuccin",
    "dracula",
    "everforest",
    "nord",
]);

const VALID_NAV_STYLES: ReadonlySet<string> = new Set<NavStyle>(["boxed", "flat"]);
const VALID_BG_ATMOS: ReadonlySet<string> = new Set<BgAtmos>(["none", "corners", "mist"]);
const VALID_MOTION_LEVELS: ReadonlySet<string> = new Set<MotionLevel>([
    "flow10",
    "instant",
    "static",
]);

function normalizeUiStyle(value: unknown): UiStyle {
    if (value === "glass") return "slate";
    if (typeof value === "string" && VALID_UI_STYLES.has(value)) {
        return value as UiStyle;
    }
    // Fresh installations (no saved `uiStyle`) land on the brand-native style.
    return "kiseki";
}

function normalizeNavStyle(value: unknown): NavStyle {
    if (typeof value === "string" && VALID_NAV_STYLES.has(value)) {
        return value as NavStyle;
    }
    return "boxed";
}

function normalizeBgAtmos(value: unknown): BgAtmos {
    if (typeof value === "string" && VALID_BG_ATMOS.has(value)) {
        return value as BgAtmos;
    }
    return "none";
}

function normalizeMotionLevel(value: unknown): MotionLevel {
    if (typeof value === "string" && VALID_MOTION_LEVELS.has(value)) {
        return value as MotionLevel;
    }
    return "flow10";
}
export type LangMode =
    | "system"
    | "zh-CN"
    | "zh-TW"
    | "en"
    | "ja"
    | "ko"
    | "de"
    | "it"
    | "fr"
    | "ar"
    | "es"
    | "ru"
    | "pt"
    | "sk"
    | "uk"
    | "sr"
    | "tr"
    | "he"
    | "th"
    | "pl"
    | "id";

/** Locales rendered right-to-left; drive `dir="rtl"` and mirrored layout. */
export const RTL_LOCALES: ReadonlySet<string> = new Set(["ar", "he"]);

/**
 * Resolve a concrete locale code from the chosen language mode, mapping
 * `system` onto the closest supported locale via the browser language tag.
 */
export function resolveLocale(lang: LangMode): string {
    if (lang !== "system") return lang;
    const sys = navigator.language.toLowerCase();
    if (/^zh-(tw|hk|mo)/.test(sys)) return "zh-TW";
    if (sys.startsWith("zh")) return "zh-CN";
    if (sys.startsWith("he") || sys.startsWith("iw")) return "he";
    if (sys.startsWith("id") || sys.startsWith("in")) return "id";
    const base = sys.split("-")[0];
    const supported = [
        "ja",
        "ko",
        "de",
        "it",
        "fr",
        "ar",
        "es",
        "ru",
        "pt",
        "sk",
        "uk",
        "sr",
        "tr",
        "th",
        "pl",
    ];
    return supported.includes(base) ? base : "en";
}

/** Whether the chosen language resolves to a right-to-left locale. */
export function isRTL(lang: LangMode): boolean {
    return RTL_LOCALES.has(resolveLocale(lang));
}

export interface DisplaySettings {
    theme: ThemeMode;
    uiStyle: UiStyle;
    lang: LangMode;
    fontSize: number;
    zoom: number;
    fontFamily: string;
    accentColor: AccentColor;
    accentSidebarActive: boolean;
    showBrandLogo: boolean;
    customBrandName: string;
    materialOpacity: number;
    materialOpacityModel: "alpha";
    materialBlur: number;
    liveBackdropBlur: boolean;
    /** Topbar primary-navigation pill style (`boxed` capsule or `flat`). */
    navStyle: NavStyle;
    /** Optional ambient background atmosphere. */
    bgAtmos: BgAtmos;
    /** Logo orbit / transition motion level. */
    motionLevel: MotionLevel;
    /** Show `127.0.0.1:{port} · {uptime}` + status dot beside the brand button. */
    showTopbarStatus: boolean;
    /** Deprecated local preference. Always coerced to false on load. */
    centerNav: boolean;
}

/** [light-hex, dark-hex, soft-rgba] */
export const ACCENT_PALETTES: Record<FixedAccentColor, [string, string, string]> = {
    blue: ["#1677ff", "#2f8cff", "rgba(47,140,255,0.16)"],
    indigo: ["#5856d6", "#6065d3", "rgba(88,86,214,0.14)"],
    purple: ["#af52de", "#bf5af2", "rgba(175,82,222,0.14)"],
    pink: ["#ff2d78", "#ff375f", "rgba(255,45,120,0.14)"],
    red: ["#ff3b30", "#ff453a", "rgba(255,59,48,0.14)"],
    orange: ["#ff9500", "#ff9f0a", "rgba(255,149,0,0.14)"],
    teal: ["#5ac8fa", "#64d2ff", "rgba(90,200,250,0.14)"],
    green: ["#34c759", "#30d158", "rgba(52,199,89,0.14)"],
};

/** Per-theme signature accent palettes used when `accentColor === "auto"`. */
export const THEME_ACCENT_PALETTES: Record<UiStyle, [string, string, string]> = {
    // Kiseki keeps the monochrome ivory ink accent: no global hue.
    kiseki: ["#181715", "#F2F1EC", "rgba(242,241,236,0.12)"],
    classic: ["#ff9500", "#ff9f0a", "rgba(255,159,10,0.16)"],
    charcoal: ["#1677ff", "#2f8cff", "rgba(47,140,255,0.16)"],
    slate: ["#ff9500", "#ff9f0a", "rgba(255,159,10,0.16)"],
    vesper: ["#e5a46d", "#ffc799", "rgba(255,199,153,0.16)"],
    "github-dark": ["#0969da", "#2f81f7", "rgba(47,129,247,0.16)"],
    vscode: ["#0066b8", "#007acc", "rgba(0,122,204,0.18)"],
    "one-dark": ["#4078f2", "#61afef", "rgba(97,175,239,0.16)"],
    "tokyo-night": ["#3d59a1", "#7aa2f7", "rgba(122,162,247,0.16)"],
    catppuccin: ["#8839ef", "#cba6f7", "rgba(203,166,247,0.16)"],
    dracula: ["#8b5cf6", "#bd93f9", "rgba(189,147,249,0.16)"],
    everforest: ["#8da101", "#a7c080", "rgba(167,192,128,0.16)"],
    nord: ["#5e81ac", "#88c0d0", "rgba(136,192,208,0.16)"],
};

/** Same-hue [light-top-left, primary-bottom-right] duotone swatch pairs for the "auto" dot. */
export const THEME_ACCENT_SWATCHES: Record<UiStyle, [string, string]> = {
    kiseki: ["#F7F6F1", "#10100F"],
    classic: ["#ffd066", "#ff9f0a"],
    charcoal: ["#7cc4ff", "#2f8cff"],
    slate: ["#ffd066", "#ff9f0a"],
    vesper: ["#ffe2c6", "#e89c5e"],
    "github-dark": ["#79c0ff", "#2f81f7"],
    vscode: ["#56c4ff", "#007acc"],
    "one-dark": ["#9bd6ff", "#4d98e8"],
    "tokyo-night": ["#b2caff", "#638ef0"],
    catppuccin: ["#e5c8ff", "#b07ef2"],
    dracula: ["#e2c4ff", "#a56ef5"],
    everforest: ["#cde09b", "#7fa358"],
    nord: ["#b3e3ee", "#5c9ab5"],
};

function normalizeAccentColor(value: unknown): AccentColor {
    if (value === "auto") return "auto";
    if (
        typeof value === "string" &&
        Object.prototype.hasOwnProperty.call(ACCENT_PALETTES, value)
    ) {
        return value as FixedAccentColor;
    }
    return "auto";
}

export function resolveAccentPalette(
    accentColor: AccentColor | undefined,
    uiStyle: UiStyle,
): [string, string, string] {
    const resolved = normalizeAccentColor(accentColor);
    if (resolved === "auto") {
        return THEME_ACCENT_PALETTES[normalizeUiStyle(uiStyle)];
    }
    return ACCENT_PALETTES[resolved];
}

export function defaultDisplay(): DisplaySettings {
    return {
        theme: "system",
        uiStyle: "kiseki",
        lang: "system",
        fontSize: 13,
        zoom: 1,
        fontFamily: "",
        accentColor: "auto",
        accentSidebarActive: false,
        showBrandLogo: true,
        customBrandName: "",
        materialOpacity: 100,
        materialOpacityModel: "alpha",
        materialBlur: 9,
        liveBackdropBlur: false,
        navStyle: "boxed",
        bgAtmos: "none",
        motionLevel: "flow10",
        showTopbarStatus: false,
        centerNav: false,
    };
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
}

export function loadDisplay(): DisplaySettings {
    try {
        const raw = localStorage.getItem("etlp-display");
        if (raw) {
            const rawParsed = JSON.parse(raw);
            const parsed = { ...defaultDisplay(), ...rawParsed };
            const isLegacyMaterialScale = !Object.prototype.hasOwnProperty.call(
                rawParsed,
                "materialOpacityModel",
            );
            const storedOpacity = clampNumber(parsed.materialOpacity, 0, 115, 100);
            const materialOpacity = isLegacyMaterialScale
                ? Math.round(72 + Math.min(storedOpacity, 50) * 0.56)
                : storedOpacity;
            return {
                ...parsed,
                uiStyle: normalizeUiStyle(parsed.uiStyle),
                accentColor: normalizeAccentColor(parsed.accentColor),
                accentSidebarActive: parsed.accentSidebarActive === true,
                customBrandName:
                    typeof parsed.customBrandName === "string"
                        ? parsed.customBrandName
                        : "",
                materialOpacity: clampNumber(materialOpacity, 0, 100, 100),
                materialOpacityModel: "alpha",
                materialBlur: clampNumber(parsed.materialBlur, 0, 18, 9),
                liveBackdropBlur: parsed.liveBackdropBlur === true,
                navStyle: normalizeNavStyle(parsed.navStyle),
                bgAtmos: normalizeBgAtmos(parsed.bgAtmos),
                motionLevel: normalizeMotionLevel(parsed.motionLevel),
                showTopbarStatus: parsed.showTopbarStatus === true,
                centerNav: false,
            };
        }
    } catch {
        /* ignore */
    }
    return defaultDisplay();
}

export function displayZoomFactor(s: DisplaySettings): number {
    return s.zoom * (s.fontSize / 13);
}

/** Whether the OS asks for reduced motion (guarded for non-browser contexts). */
export function prefersReducedMotion(): boolean {
    try {
        return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
        return false;
    }
}

/** Resolve `system` to a concrete `light` / `dark` mode. */
export function resolveThemeMode(theme: ThemeMode): "light" | "dark" {
    if (theme === "light") return "light";
    if (theme === "dark") return "dark";
    try {
        return window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light";
    } catch {
        return "dark";
    }
}

export function applyDisplay(s: DisplaySettings) {
    const root = document.documentElement;
    const mode = resolveThemeMode(s.theme);
    const uiStyle = normalizeUiStyle(s.uiStyle);
    const motionLevel = normalizeMotionLevel(s.motionLevel);

    // `data-theme` / `data-mode` drive the token blocks; `data-style` carries the
    // brand palette (with `data-ui-style` kept as the legacy attribute name).
    root.setAttribute("data-theme", mode);
    root.setAttribute("data-mode", mode);
    root.setAttribute("data-style", uiStyle);
    root.setAttribute("data-ui-style", uiStyle);
    root.setAttribute("data-nav", normalizeNavStyle(s.navStyle));
    root.setAttribute("data-bg", normalizeBgAtmos(s.bgAtmos));
    // System reduced-motion always wins over the stored motion level.
    root.setAttribute("data-orbit", prefersReducedMotion() ? "static" : motionLevel);
    root.setAttribute("data-addr", s.showTopbarStatus === true ? "full" : "none");
    root.setAttribute("data-accent-nav", s.accentSidebarActive ? "true" : "false");
    root.setAttribute("dir", isRTL(s.lang) ? "rtl" : "ltr");

    // Native webview zoom is applied from App.tsx. Keeping CSS zoom off avoids
    // scroll invalidation bugs in scaled WebView layouts.
    const effectiveZoom = displayZoomFactor(s);
    const materialOpacity = clampNumber(s.materialOpacity, 0, 100, 100);
    root.style.setProperty("--base-font-size", `${s.fontSize}px`);
    root.style.removeProperty("--app-zoom");
    root.style.setProperty("--material-opacity", String(materialOpacity / 100));
    root.style.setProperty("--material-opacity-percent", `${materialOpacity}%`);
    root.style.setProperty("--material-density", "0");
    root.style.setProperty("--material-blur", `${s.materialBlur}px`);

    // Leaving `--app-font` unset falls through to the brand font stack; an
    // explicit user pick overrides it.
    const fontCss = s.fontFamily ? `"${s.fontFamily}"` : "";
    if (fontCss) {
        root.style.setProperty("--app-font", fontCss);
    } else {
        root.style.removeProperty("--app-font");
    }

    const accentColor = normalizeAccentColor(s.accentColor);
    const [lightHex, darkHex, soft] = resolveAccentPalette(accentColor, uiStyle);
    root.style.setProperty("--accent", mode === "light" ? lightHex : darkHex);
    root.style.setProperty("--accent-soft", soft);
    root.removeAttribute("data-center-nav");

    const computed = getComputedStyle(root);
    console.debug(
        "[display] applied — " +
            `font: ${s.fontFamily || "(system)"} → css: ${fontCss || "(brand stack)"} ` +
            `| computed font-family: ${computed.getPropertyValue("--app-font").trim()} ` +
            `| size: ${s.fontSize}px, zoom: ${s.zoom} ` +
            `→ effective: ${effectiveZoom.toFixed(3)} ` +
            `| lang: ${s.lang} (rtl=${isRTL(s.lang)}) ` +
            `| style: ${uiStyle}, mode: ${mode}, accent: ${s.accentColor}`,
    );
}
