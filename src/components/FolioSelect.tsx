import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CaretDown, Check } from '@phosphor-icons/react';

export interface FolioSelectOption {
  value: string;
  label: string;
  subtitle?: string;
  dot?: string;
  count?: number;
  icon?: React.ReactNode;
  disabled?: boolean;
}

export interface FolioSelectProps {
  value: string;
  onChange: (value: string) => void;
  options: ReadonlyArray<FolioSelectOption>;
  placeholder?: string;
  id?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  disabled?: boolean;
  variant?: 'default' | 'compact' | 'ghost';
  size?: 'sm' | 'md';
  align?: 'left' | 'right';
  className?: string;
  triggerClassName?: string;
  menuClassName?: string;
  menuMinWidth?: number;
  menuMaxWidth?: number;
  leadingIcon?: React.ReactNode;
  zIndex?: number;
}

interface MenuCoords {
  placement: 'bottom' | 'top';
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
}

function findFirstEnabled(options: ReadonlyArray<FolioSelectOption>): number {
  return options.findIndex((opt) => !opt.disabled);
}

function findLastEnabled(options: ReadonlyArray<FolioSelectOption>): number {
  for (let i = options.length - 1; i >= 0; i--) {
    if (!options[i].disabled) return i;
  }
  return -1;
}

function findStepEnabled(
  options: ReadonlyArray<FolioSelectOption>,
  from: number,
  step: 1 | -1
): number {
  if (options.length === 0) return -1;
  if (from < 0 || from >= options.length) {
    return step === 1 ? findFirstEnabled(options) : findLastEnabled(options);
  }
  for (let i = from + step; i >= 0 && i < options.length; i += step) {
    if (!options[i].disabled) return i;
  }
  return !options[from].disabled ? from : step === 1 ? findLastEnabled(options) : findFirstEnabled(options);
}

function findTypeaheadMatch(
  options: ReadonlyArray<FolioSelectOption>,
  prefix: string,
  startFrom: number
): number {
  const n = options.length;
  if (n === 0 || !prefix) return -1;
  const query = prefix.toLowerCase();
  const offset = ((startFrom % n) + n) % n;
  for (let i = 0; i < n; i++) {
    const idx = (offset + i) % n;
    const opt = options[idx];
    if (!opt.disabled && opt.label.trim().toLowerCase().startsWith(query)) {
      return idx;
    }
  }
  return -1;
}

export const FolioSelect: React.FC<FolioSelectProps> = ({
  value,
  onChange,
  options,
  placeholder = 'Select…',
  id,
  ariaLabel,
  ariaLabelledBy,
  disabled = false,
  variant = 'default',
  size = 'md',
  align = 'left',
  className = '',
  triggerClassName = '',
  menuClassName = '',
  menuMinWidth,
  menuMaxWidth,
  leadingIcon,
  zIndex = 80
}) => {
  const reactId = useId();
  const baseId = id || reactId;
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number) => `${baseId}-opt-${index}`;

  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [menuPos, setMenuPos] = useState<MenuCoords | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  const typeaheadRef = useRef<{ chars: string; timer: number | undefined }>({
    chars: '',
    timer: undefined
  });

  const selectedIndex = options.findIndex((opt) => opt.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;

  const initialActiveIndex = useCallback(
    (fallback: 'first' | 'last' = 'first') => {
      if (selectedIndex >= 0 && !options[selectedIndex]?.disabled) {
        return selectedIndex;
      }
      return fallback === 'last' ? findLastEnabled(options) : findFirstEnabled(options);
    },
    [options, selectedIndex]
  );

  const openMenu = useCallback(
    (explicitIndex?: number) => {
      if (disabled) return;
      setActiveIndex(explicitIndex !== undefined ? explicitIndex : initialActiveIndex('first'));
      setOpen(true);
    },
    [disabled, initialActiveIndex]
  );

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const selectOption = useCallback(
    (opt: FolioSelectOption) => {
      if (opt.disabled) return;
      setOpen(false);
      if (opt.value !== value) {
        onChange(opt.value);
      }
      triggerRef.current?.focus({ preventScroll: true });
    },
    [onChange, value]
  );

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setOpen(false);
      return;
    }

    const vv = window.visualViewport;
    const vpLeft = vv?.offsetLeft ?? 0;
    const vpTop = vv?.offsetTop ?? 0;
    const vw = vv?.width ?? window.innerWidth;
    const vh = vv?.height ?? window.innerHeight;
    const layoutH = window.innerHeight;
    const edgePad = 8;
    const gap = 6;

    const estimatedHeight = Math.max(
      48,
      options.reduce((sum, opt) => sum + (opt.subtitle ? 50 : 44), 14)
    );
    const rawHeight = menuRef.current ? menuRef.current.scrollHeight + 2 : estimatedHeight;
    const desiredHeight = Math.min(320, Math.max(48, rawHeight));

    const spaceBelow = Math.max(0, vpTop + vh - rect.bottom - gap - edgePad);
    const spaceAbove = Math.max(0, rect.top - vpTop - gap - edgePad);
    const flipAbove = spaceBelow < Math.min(desiredHeight, 220) && spaceAbove > spaceBelow;

    const hardMaxW = Math.max(120, vw - edgePad * 2);
    const maxW = menuMaxWidth !== undefined ? Math.min(menuMaxWidth, hardMaxW) : hardMaxW;
    const defaultMinW = variant === 'default' ? rect.width : Math.max(rect.width, 180);
    const minW = menuMinWidth !== undefined ? Math.max(rect.width, menuMinWidth) : defaultMinW;
    const width = Math.max(Math.min(rect.width, maxW), Math.min(minW, maxW));

    const rawLeft = align === 'right' ? rect.right - width : rect.left;
    const left = Math.max(vpLeft + edgePad, Math.min(rawLeft, vpLeft + vw - width - edgePad));

    if (flipAbove) {
      const minBottom = Math.max(edgePad, layoutH - (vpTop + vh) + edgePad);
      const maxBottom = Math.max(minBottom, layoutH - (vpTop + edgePad) - 44);
      const bottom = Math.max(minBottom, Math.min(layoutH - rect.top + gap, maxBottom));
      const maxHeight = Math.min(320, Math.max(44, Math.floor(layoutH - bottom - (vpTop + edgePad))));
      setMenuPos({ placement: 'top', bottom, left, width, maxHeight });
    } else {
      const top = Math.max(vpTop + edgePad, Math.min(rect.bottom + gap, vpTop + vh - edgePad - 44));
      const maxHeight = Math.min(320, Math.max(44, Math.floor(vpTop + vh - top - edgePad)));
      setMenuPos({ placement: 'bottom', top, left, width, maxHeight });
    }
  }, [align, menuMaxWidth, menuMinWidth, options, variant]);

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useEffect(() => {
    if (!open) return;
    if (activeIndex >= options.length || (activeIndex >= 0 && options[activeIndex]?.disabled)) {
      setActiveIndex(initialActiveIndex('first'));
    }
  }, [activeIndex, initialActiveIndex, open, options]);

  useEffect(() => {
    return () => {
      window.clearTimeout(typeaheadRef.current.timer);
    };
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setMenuPos(null);
      return;
    }
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeIndex]);

  // Capture-phase Escape registered on mount (before parent modals' useEffects) so closing
  // an open FolioSelect never dismisses a parent modal like EditBookSheet or ShareToClubModal.
  useEffect(() => {
    const onCaptureKeyDown = (e: KeyboardEvent) => {
      if (!openRef.current || e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', onCaptureKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onCaptureKeyDown, true);
    };
  }, []);

  useEffect(() => {
    if (!open) return;

    const onOutsidePointer = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      const labels = triggerRef.current?.labels;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target) ||
        (labels && Array.from(labels).some((lbl) => lbl.contains(target)))
      ) {
        return;
      }
      setOpen(false);
    };

    const onCaptureScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      updatePosition();
    };

    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', onCaptureScroll, true);
    window.visualViewport?.addEventListener('resize', updatePosition);
    window.visualViewport?.addEventListener('scroll', updatePosition);
    document.addEventListener('pointerdown', onOutsidePointer);
    document.addEventListener('mousedown', onOutsidePointer);

    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', onCaptureScroll, true);
      window.visualViewport?.removeEventListener('resize', updatePosition);
      window.visualViewport?.removeEventListener('scroll', updatePosition);
      document.removeEventListener('pointerdown', onOutsidePointer);
      document.removeEventListener('mousedown', onOutsidePointer);
    };
  }, [open, updatePosition]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        openMenu(initialActiveIndex('first'));
      } else {
        setActiveIndex((cur) => findStepEnabled(options, cur, 1));
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        openMenu(initialActiveIndex('last'));
      } else {
        setActiveIndex((cur) => findStepEnabled(options, cur, -1));
      }
      return;
    }

    if (e.key === 'Home') {
      e.preventDefault();
      const first = findFirstEnabled(options);
      if (!open) openMenu(first);
      else setActiveIndex(first);
      return;
    }

    if (e.key === 'End') {
      e.preventDefault();
      const last = findLastEnabled(options);
      if (!open) openMenu(last);
      else setActiveIndex(last);
      return;
    }

    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!open) {
        openMenu();
      } else if (activeIndex >= 0 && options[activeIndex] && !options[activeIndex].disabled) {
        selectOption(options[activeIndex]);
      } else {
        closeMenu(true);
      }
      return;
    }

    if (e.key === 'Tab') {
      if (open) closeMenu(false);
      return;
    }

    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const ch = e.key.toLowerCase();
      window.clearTimeout(typeaheadRef.current.timer);

      let match = -1;
      if (typeaheadRef.current.chars === ch) {
        const start = open && activeIndex >= 0 ? activeIndex + 1 : selectedIndex >= 0 ? selectedIndex + 1 : 0;
        match = findTypeaheadMatch(options, ch, start);
      } else {
        const nextChars = typeaheadRef.current.chars + ch;
        typeaheadRef.current.chars = nextChars;
        const start = open && activeIndex >= 0 ? activeIndex : 0;
        match = findTypeaheadMatch(options, nextChars, start);
        if (match < 0 && nextChars.length > 1) {
          typeaheadRef.current.chars = ch;
          const retryStart = open && activeIndex >= 0 ? activeIndex + 1 : 0;
          match = findTypeaheadMatch(options, ch, retryStart);
        }
      }

      typeaheadRef.current.timer = window.setTimeout(() => {
        typeaheadRef.current.chars = '';
      }, 500);

      if (match >= 0) {
        if (!open) openMenu(match);
        else setActiveIndex(match);
      }
    }
  };

  const variantClasses = (() => {
    if (variant === 'ghost') {
      return `${
        size === 'sm' ? 'px-1.5 text-[10.5px]' : 'px-2 text-[11px]'
      } h-full rounded-md border border-transparent font-mono-editorial transition-colors ${
        open
          ? 'bg-[#f4f1ea]/[0.07] text-[#f4f1ea]'
          : 'bg-transparent hover:bg-[#f4f1ea]/[0.05] text-[#c9c4ba] hover:text-[#f4f1ea]'
      }`;
    }

    if (variant === 'compact') {
      return `${
        size === 'sm' ? 'h-8 px-2 text-[11.5px]' : 'h-9 px-2.5 text-[12px]'
      } rounded-lg border text-[#f4f1ea] transition-colors ${
        open
          ? 'bg-[#262421] border-[#e2729b]/60'
          : 'bg-[#1e1d1b] hover:bg-[#262421] border-[#f4f1ea]/12 hover:border-[#f4f1ea]/20'
      }`;
    }

    return `w-full ${
      size === 'sm' ? 'h-9 px-2.5 text-[12px]' : 'h-10 px-3 text-[13px]'
    } rounded-lg border bg-[#12110f] text-[#f4f1ea] transition-colors ${
      open
        ? 'border-[#e2729b]/65'
        : 'border-[#f4f1ea]/14 hover:border-[#f4f1ea]/24'
    }`;
  })();

  const wrapperBase =
    variant === 'default'
      ? 'relative w-full min-w-0'
      : variant === 'ghost'
        ? 'relative inline-flex items-center h-full min-w-0'
        : 'relative inline-flex min-w-0';

  const menuNode =
    open && menuPos ? (
      <div
        ref={menuRef}
        role="listbox"
        id={listboxId}
        data-folio-select-listbox="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabel ? undefined : ariaLabelledBy}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        onMouseDown={(e) => e.preventDefault()}
        style={{
          position: 'fixed',
          left: menuPos.left,
          width: menuPos.width,
          maxHeight: menuPos.maxHeight,
          zIndex,
          ...(menuPos.placement === 'top' ? { bottom: menuPos.bottom } : { top: menuPos.top })
        }}
        className={`rounded-xl bg-[#1a1917]/95 backdrop-blur-xl border border-[#f4f1ea]/14 shadow-[0_18px_44px_rgba(0,0,0,0.62)] py-1.5 overflow-y-auto focus:outline-none ${menuClassName}`}
      >
        {options.length === 0 ? (
          <div className="mx-1.5 px-2.5 py-2 text-[12px] text-[#8f887d]">No options</div>
        ) : (
          options.map((opt, idx) => {
            const isSelected = opt.value === value;
            const isActive = idx === activeIndex;
            const rowClasses = opt.disabled
              ? 'opacity-40 cursor-not-allowed text-[#8f887d]'
              : isSelected && isActive
                ? 'bg-[#e2729b]/18 text-[#f4f1ea] font-medium cursor-pointer'
                : isSelected
                  ? 'bg-[#e2729b]/12 text-[#f4f1ea] font-medium cursor-pointer hover:bg-[#e2729b]/16'
                  : isActive
                    ? 'bg-[#f4f1ea]/[0.08] text-[#f4f1ea] cursor-pointer'
                    : 'text-[#c9c4ba] hover:bg-[#f4f1ea]/[0.06] hover:text-[#f4f1ea] cursor-pointer';

            return (
              <div
                key={`${opt.value}-${idx}`}
                ref={(el) => {
                  optionRefs.current[idx] = el;
                }}
                id={optionId(idx)}
                role="option"
                aria-selected={isSelected}
                aria-disabled={opt.disabled || undefined}
                onMouseMove={() => {
                  if (!opt.disabled && activeIndex !== idx) {
                    setActiveIndex(idx);
                  }
                }}
                onClick={() => selectOption(opt)}
                className={`folio-select-option rounded-lg mx-1.5 px-2.5 py-2 flex items-center gap-2.5 text-left text-[12.5px] transition-colors select-none ${rowClasses}`}
              >
                {opt.dot && (
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: opt.dot }}
                    aria-hidden="true"
                  />
                )}
                {opt.icon && (
                  <span className="shrink-0 inline-flex items-center text-[#8f887d]" aria-hidden="true">
                    {opt.icon}
                  </span>
                )}
                <span className="flex-1 min-w-0">
                  <span className="block truncate leading-tight">{opt.label}</span>
                  {opt.subtitle && (
                    <span className="block font-mono-editorial text-[9.5px] text-[#8f887d] truncate mt-0.5 leading-tight">
                      {opt.subtitle}
                    </span>
                  )}
                </span>
                {opt.count !== undefined && (
                  <span className="font-mono-editorial text-[10.5px] text-[#8f887d] tabular-nums shrink-0">
                    {opt.count}
                  </span>
                )}
                <span className="w-3.5 grid place-items-center shrink-0" aria-hidden="true">
                  {isSelected && <Check size={12} weight="bold" className="text-[#e2729b]" />}
                </span>
              </div>
            );
          })
        )}
      </div>
    ) : null;

  return (
    <div className={`${wrapperBase} ${className}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        disabled={disabled}
        onClick={() => {
          if (open) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={handleKeyDown}
        className={`folio-select-trigger inline-flex items-center justify-between gap-2 text-left cursor-pointer min-w-0 focus:outline-none focus-visible:border-[#e2729b]/70 focus-visible:ring-1 focus-visible:ring-[#e2729b]/35 disabled:opacity-50 disabled:cursor-not-allowed ${variantClasses} ${triggerClassName}`}
      >
        <span className="min-w-0 flex items-center gap-2 flex-1">
          {leadingIcon && (
            <span className="shrink-0 inline-flex items-center text-[#8f887d]" aria-hidden="true">
              {leadingIcon}
            </span>
          )}
          {selectedOption?.dot && (
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: selectedOption.dot }}
              aria-hidden="true"
            />
          )}
          {!selectedOption?.dot && selectedOption?.icon && (
            <span className="shrink-0 inline-flex items-center text-[#8f887d]" aria-hidden="true">
              {selectedOption.icon}
            </span>
          )}
          <span
            className={`truncate leading-tight ${
              selectedOption
                ? ''
                : variant === 'default'
                  ? 'text-[#8f887d]'
                  : 'text-[#c9c4ba]'
            }`}
          >
            {selectedOption ? selectedOption.label : placeholder}
          </span>
          {selectedOption && selectedOption.count !== undefined && (
            <span className="font-mono-editorial text-[10.5px] text-[#8f887d] tabular-nums shrink-0">
              {selectedOption.count}
            </span>
          )}
        </span>
        <CaretDown
          size={12}
          aria-hidden="true"
          className={`shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180 text-[#e2729b]' : 'text-[#8f887d]'
          }`}
        />
      </button>

      {menuNode && typeof document !== 'undefined' ? createPortal(menuNode, document.body) : null}
    </div>
  );
};
