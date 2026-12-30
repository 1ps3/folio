import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, BookBookmark, Check, Plus } from '@phosphor-icons/react';
import type { ClubSummary } from '../types';

export interface SpaceSwitcherProps {
  activeClubId: string | null;
  clubs: ClubSummary[];
  bookCount: number;
  onSelectPersonal: () => void;
  onOpenLedger?: () => void;
  isLedgerActive?: boolean;
  onSelectClub: (clubId: string) => void;
  onCreateClub: () => void;
  onJoinClub: () => void;
  compact?: boolean;
}

interface MenuCoords {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

export const SpaceSwitcher: React.FC<SpaceSwitcherProps> = ({
  activeClubId,
  clubs,
  bookCount,
  onSelectPersonal,
  onOpenLedger,
  isLedgerActive = false,
  onSelectClub,
  onCreateClub,
  onJoinClub,
  compact = false
}) => {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<MenuCoords | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const activeClub = activeClubId ? clubs.find((c) => c.id === activeClubId) ?? null : null;
  const dotColor = activeClub ? activeClub.accent_color || '#e2729b' : '#e2729b';
  const triggerLabel = activeClub ? activeClub.name : 'my folio';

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
    const width = Math.min(268, Math.max(200, vw - 16));
    const left = Math.max(vpLeft + 8, Math.min(rect.left, vpLeft + vw - width - 8));
    const top = Math.max(vpTop + 8, Math.min(rect.bottom + 8, vpTop + vh - 160));
    const maxHeight = Math.max(120, Math.min(vpTop + vh - top - 12, vh - 24));
    setMenuPos({ top, left, width, maxHeight });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setMenuPos(null);
      return;
    }
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onOutsidePointer = (e: Event) => {
      const target = e.target as Node | null;
      if (!target || containerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    window.visualViewport?.addEventListener('resize', updatePosition);
    window.visualViewport?.addEventListener('scroll', updatePosition);
    document.addEventListener('pointerdown', onOutsidePointer);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      window.visualViewport?.removeEventListener('resize', updatePosition);
      window.visualViewport?.removeEventListener('scroll', updatePosition);
      document.removeEventListener('pointerdown', onOutsidePointer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, updatePosition]);

  const menuNode =
    open && menuPos ? (
      <div
        ref={menuRef}
        role="menu"
        aria-label="Spaces and book clubs"
        style={{
          position: 'fixed',
          top: menuPos.top,
          left: menuPos.left,
          width: menuPos.width,
          maxHeight: menuPos.maxHeight
        }}
        className="z-50 overflow-y-auto rounded-2xl bg-[#171614]/96 backdrop-blur-xl border border-[#f4f1ea]/14 shadow-[0_18px_48px_rgba(0,0,0,0.68)] p-1.5 text-left"
      >
        {/* Personal Library */}
        <button
          type="button"
          role="menuitemradio"
          aria-checked={!activeClub}
          onClick={() => {
            setOpen(false);
            onSelectPersonal();
          }}
          className={`touch-target w-full min-h-11 md:min-h-0 flex items-center gap-2.5 px-2.5 py-2 rounded-xl border-0 text-left cursor-pointer transition-colors ${
            !activeClub
              ? 'bg-[#f4f1ea]/[0.08] text-[#f4f1ea]'
              : 'bg-transparent text-[#c9c4ba] hover:bg-[#f4f1ea]/[0.05] hover:text-[#f4f1ea]'
          }`}
        >
          <span className="w-2 h-2 rounded-full bg-[#e2729b] shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold tracking-[-0.02em] text-[#f4f1ea] truncate">
              my folio
            </div>
            <div className="font-mono-editorial text-[10px] text-[#8f887d] truncate">
              Personal library · {bookCount} {bookCount === 1 ? 'book' : 'books'}
            </div>
          </div>
          {!activeClub && <Check size={14} weight="bold" className="text-[#e2729b] shrink-0" />}
        </button>

        {onOpenLedger && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onOpenLedger();
            }}
            className={`w-full min-h-11 flex items-center gap-2.5 px-2.5 py-2 mt-0.5 rounded-xl border-0 text-left text-[12.5px] cursor-pointer transition-colors ${
              isLedgerActive
                ? 'bg-[#f4f1ea]/[0.08] text-[#f4f1ea] font-medium'
                : 'bg-transparent text-[#c9c4ba] hover:bg-[#f4f1ea]/[0.05] hover:text-[#f4f1ea]'
            }`}
          >
            <BookBookmark size={14} className="text-[#e2729b] shrink-0" />
            <span className="flex-1 truncate">Reading Ledger</span>
            {isLedgerActive && <Check size={14} weight="bold" className="text-[#e2729b] shrink-0" />}
          </button>
        )}

        {/* Joined Book Clubs */}
        {clubs.length > 0 && (
          <>
            <div className="h-px bg-[#f4f1ea]/10 my-1.5 mx-1.5" />
            <div className="font-mono-editorial text-[9.5px] tracking-[0.14em] uppercase text-[#6f6a62] px-2.5 pt-0.5 pb-1">
              Book Clubs
            </div>
            <div className="flex flex-col gap-0.5 max-h-[240px] overflow-y-auto">
              {clubs.map((club) => {
                const selected = activeClubId === club.id;
                const pickTitle = club.current_pick?.title || 'No pick yet';
                return (
                  <button
                    key={club.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    onClick={() => {
                      setOpen(false);
                      onSelectClub(club.id);
                    }}
                    className={`touch-target w-full min-h-11 md:min-h-0 flex items-center gap-2.5 px-2.5 py-2 rounded-xl border-0 text-left cursor-pointer transition-colors ${
                      selected
                        ? 'bg-[#f4f1ea]/[0.08] text-[#f4f1ea]'
                        : 'bg-transparent text-[#c9c4ba] hover:bg-[#f4f1ea]/[0.05] hover:text-[#f4f1ea]'
                    }`}
                  >
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: club.accent_color || '#e2729b' }}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-medium text-[#f4f1ea] truncate">
                        {club.name}
                      </div>
                      <div className="font-mono-editorial text-[10px] text-[#8f887d] truncate">
                        {pickTitle} · {club.member_count}{' '}
                        {club.member_count === 1 ? 'member' : 'members'}
                      </div>
                    </div>
                    {club.unread_count > 0 && (
                      <span className="font-mono-editorial text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-[#e2729b]/20 text-[#e2729b] border border-[#e2729b]/35 shrink-0">
                        {club.unread_count > 99 ? '99+' : club.unread_count}
                      </span>
                    )}
                    {selected && (
                      <Check size={14} weight="bold" className="text-[#e2729b] shrink-0" />
                    )}
                  </button>
                );
              })}
            </div>
          </>
        )}

        {/* Create / Join Actions */}
        <div className="h-px bg-[#f4f1ea]/10 my-1.5 mx-1.5" />
        <div className="flex flex-col gap-0.5">
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onCreateClub();
            }}
            className="touch-target w-full min-h-11 md:min-h-0 flex items-center gap-2 px-2.5 py-2 rounded-xl bg-transparent hover:bg-[#f4f1ea]/[0.06] border-0 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer text-left transition-colors"
          >
            <Plus size={14} className="text-[#e2729b] shrink-0" />
            <span>New book club</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onJoinClub();
            }}
            className="touch-target w-full min-h-11 md:min-h-0 flex items-center gap-2 px-2.5 py-2 rounded-xl bg-transparent hover:bg-[#f4f1ea]/[0.06] border-0 text-[12.5px] text-[#c9c4ba] hover:text-[#f4f1ea] cursor-pointer text-left transition-colors"
          >
            <ArrowUpRight size={14} className="text-[#8f887d] shrink-0" />
            <span>Join with invite link</span>
          </button>
        </div>
      </div>
    ) : null;

  return (
    <div ref={containerRef} className="relative inline-block max-w-full">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`Switch space. Current space: ${triggerLabel}`}
        className={`touch-target inline-flex items-center gap-2 rounded-full border border-[#f4f1ea]/12 bg-[#f4f1ea]/[0.05] hover:bg-[#f4f1ea]/[0.09] backdrop-blur-md text-[#f4f1ea] font-semibold tracking-[-0.025em] cursor-pointer transition-colors max-w-full ${
          compact ? 'min-h-11 min-w-11 px-3.5 py-2 text-[13.5px] max-w-[200px]' : 'px-3.5 py-1.5 text-[14px] max-w-[152px]'
        }`}
      >
        <span
          className="w-2 h-2 rounded-full shrink-0"
          style={{ backgroundColor: dotColor }}
          aria-hidden="true"
        />
        <span className="truncate leading-none">{triggerLabel}</span>
      </button>

      {menuNode && typeof document !== 'undefined' ? createPortal(menuNode, document.body) : null}
    </div>
  );
};
