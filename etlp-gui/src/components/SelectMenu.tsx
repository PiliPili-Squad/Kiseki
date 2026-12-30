import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface SelectOption<T extends string = string> {
    value: T;
    label: string;
    /** Optional dual-mode swatch preview (e.g. visual styles). */
    swatch?: [string, string];
}

interface SelectMenuProps<T extends string = string> {
    value: T;
    options: readonly SelectOption<T>[];
    onChange: (value: T) => void;
    disabled?: boolean;
    ariaLabel?: string;
    className?: string;
    minWidth?: number;
}

/**
 * Custom rounded popover dropdown replacing native OS `<select>` popups.
 * Uses a body portal with viewport auto-flip and full keyboard navigation.
 */
export function SelectMenu<T extends string = string>({
    value,
    options,
    onChange,
    disabled = false,
    ariaLabel,
    className,
    minWidth,
}: SelectMenuProps<T>) {
    const [open, setOpen] = useState(false);
    const [highlight, setHighlight] = useState(0);
    const [coords, setCoords] = useState<{
        left: number;
        top: number;
        width: number;
        maxHeight: number;
        above: boolean;
    } | null>(null);

    const triggerRef = useRef<HTMLButtonElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const listId = useId();

    const selectedIdx = Math.max(
        0,
        options.findIndex((o) => o.value === value),
    );
    const current = options[selectedIdx] ?? options[0];

    const close = () => {
        setOpen(false);
        setCoords(null);
    };

    const toggleOpen = () => {
        if (disabled) return;
        if (open) {
            close();
        } else {
            setHighlight(selectedIdx);
            setOpen(true);
        }
    };

    useLayoutEffect(() => {
        if (!open) return;
        const measure = () => {
            const btn = triggerRef.current;
            if (!btn) return;
            const rect = btn.getBoundingClientRect();
            const margin = 10;
            const gap = 5;
            const spaceBelow = window.innerHeight - rect.bottom - margin;
            const spaceAbove = rect.top - margin;
            const estimatedH = Math.min(280, options.length * 32 + 10);
            const above =
                spaceBelow < Math.min(180, estimatedH) && spaceAbove > spaceBelow;
            const maxHeight = Math.max(
                120,
                Math.min(280, above ? spaceAbove - gap : spaceBelow - gap),
            );
            const menuWidth = Math.max(rect.width, minWidth ?? 168);
            const left = Math.max(
                margin,
                Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - margin),
            );
            const top = above ? rect.top - gap : rect.bottom + gap;
            setCoords({ left, top, width: menuWidth, maxHeight, above });
        };
        measure();
        window.addEventListener("resize", measure);
        window.addEventListener("scroll", measure, true);
        return () => {
            window.removeEventListener("resize", measure);
            window.removeEventListener("scroll", measure, true);
        };
    }, [open, options.length, minWidth]);

    useEffect(() => {
        if (!open) return;
        const onPointerDown = (e: MouseEvent) => {
            const target = e.target as Node | null;
            if (
                triggerRef.current?.contains(target) ||
                listRef.current?.contains(target)
            ) {
                return;
            }
            close();
        };
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                close();
                triggerRef.current?.focus();
            } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setHighlight((h) => (h + 1) % options.length);
            } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setHighlight((h) => (h - 1 + options.length) % options.length);
            } else if (e.key === "Home") {
                e.preventDefault();
                setHighlight(0);
            } else if (e.key === "End") {
                e.preventDefault();
                setHighlight(options.length - 1);
            } else if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                const picked = options[highlight];
                if (picked) onChange(picked.value);
                close();
                triggerRef.current?.focus();
            } else if (e.key === "Tab") {
                close();
            }
        };
        document.addEventListener("mousedown", onPointerDown);
        document.addEventListener("keydown", onKeyDown);
        return () => {
            document.removeEventListener("mousedown", onPointerDown);
            document.removeEventListener("keydown", onKeyDown);
        };
    }, [open, highlight, options, onChange]);

    useEffect(() => {
        if (!open || !listRef.current) return;
        const el = listRef.current.children[highlight] as HTMLElement | undefined;
        el?.scrollIntoView({ block: "nearest" });
    }, [open, highlight]);

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                role="combobox"
                className={`select-trigger${open ? " open" : ""}${className ? ` ${className}` : ""}`}
                aria-haspopup="listbox"
                aria-expanded={open}
                aria-controls={open ? listId : undefined}
                aria-owns={open ? listId : undefined}
                aria-activedescendant={
                    open && highlight >= 0 && highlight < options.length
                        ? `${listId}-opt-${highlight}`
                        : undefined
                }
                aria-label={ariaLabel}
                disabled={disabled}
                onClick={toggleOpen}
                onKeyDown={(e) => {
                    if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                        e.preventDefault();
                        setHighlight(selectedIdx);
                        setOpen(true);
                    }
                }}
            >
                <span className="select-trigger-val">
                    {current?.swatch && (
                        <span className="select-swatch" aria-hidden="true">
                            <span style={{ background: current.swatch[0] }} />
                            <span style={{ background: current.swatch[1] }} />
                        </span>
                    )}
                    <span className="select-trigger-label">{current?.label ?? ""}</span>
                </span>
                <svg
                    className="select-caret"
                    width="11"
                    height="11"
                    viewBox="0 0 12 12"
                    fill="none"
                    aria-hidden="true"
                >
                    <path
                        d="M3 4.5L6 7.5L9 4.5"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                </svg>
            </button>
            {open &&
                coords &&
                createPortal(
                    <div
                        ref={listRef}
                        id={listId}
                        role="listbox"
                        aria-label={ariaLabel}
                        className={`select-popover${coords.above ? " above" : ""}`}
                        style={{
                            left: coords.left,
                            top: coords.top,
                            width: coords.width,
                            maxHeight: coords.maxHeight,
                        }}
                    >
                        {options.map((opt, idx) => {
                            const selected = opt.value === value;
                            const active = idx === highlight;
                            return (
                                <button
                                    key={opt.value}
                                    id={`${listId}-opt-${idx}`}
                                    type="button"
                                    role="option"
                                    aria-selected={selected}
                                    className={`select-option${selected ? " selected" : ""}${active ? " active" : ""}`}
                                    onMouseEnter={() => setHighlight(idx)}
                                    onClick={() => {
                                        onChange(opt.value);
                                        close();
                                        triggerRef.current?.focus();
                                    }}
                                >
                                    <span className="select-opt-left">
                                        {opt.swatch && (
                                            <span
                                                className="select-swatch"
                                                aria-hidden="true"
                                            >
                                                <span
                                                    style={{ background: opt.swatch[0] }}
                                                />
                                                <span
                                                    style={{ background: opt.swatch[1] }}
                                                />
                                            </span>
                                        )}
                                        <span className="select-opt-label">
                                            {opt.label}
                                        </span>
                                    </span>
                                    {selected && (
                                        <svg
                                            className="select-check"
                                            width="12"
                                            height="12"
                                            viewBox="0 0 12 12"
                                            fill="none"
                                            aria-hidden="true"
                                        >
                                            <path
                                                d="M2.5 6.3L4.8 8.6L9.5 3.6"
                                                stroke="currentColor"
                                                strokeWidth="1.5"
                                                strokeLinecap="round"
                                                strokeLinejoin="round"
                                            />
                                        </svg>
                                    )}
                                </button>
                            );
                        })}
                    </div>,
                    document.body,
                )}
        </>
    );
}

export interface SegmentedOption<T extends string = string> {
    value: T;
    label: string;
}

/** Compact 2–3 option segmented control for short enumerations. */
export function SegmentedControl<T extends string = string>({
    value,
    options,
    onChange,
    disabled = false,
    ariaLabel,
}: {
    value: T;
    options: readonly SegmentedOption<T>[];
    onChange: (value: T) => void;
    disabled?: boolean;
    ariaLabel?: string;
}) {
    return (
        <div
            className={`seg-ctrl${disabled ? " disabled" : ""}`}
            role="radiogroup"
            aria-label={ariaLabel}
        >
            {options.map((opt) => {
                const active = opt.value === value;
                return (
                    <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={disabled}
                        className={`seg-btn${active ? " active" : ""}`}
                        onClick={() => {
                            if (!disabled && opt.value !== value) onChange(opt.value);
                        }}
                    >
                        {opt.label}
                    </button>
                );
            })}
        </div>
    );
}
