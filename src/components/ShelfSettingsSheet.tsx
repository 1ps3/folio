import React, { useEffect, useRef } from 'react';
import { ArrowCounterClockwise, ArrowRight, Plant, PlugsConnected, SpeakerHigh, SpeakerSlash, X } from '@phosphor-icons/react';
import { useDialogFocus } from '../dialog';
import { useFoley } from '../foley';
import type { CabinetStyle, CoverStatusStyle, PropStyle, ShelfPrefs } from '../shelfPrefs';

export interface ShelfSettingsSheetProps {
  prefs: ShelfPrefs;
  onUpdate: (patch: Partial<ShelfPrefs>) => void;
  onReset: () => void;
  onClose: () => void;
  onOpenDirectories?: () => void;
}

const CABINET_OPTIONS: Array<{ id: CabinetStyle; label: string; desc: string }> = [
  { id: 'recessed', label: 'Recessed Walnut', desc: 'Walnut stiles, inner cavity shadow & soft top wash' },
  { id: 'paneled', label: 'Paneled Study', desc: 'Subtle vertical wood-panel joins behind the spines' },
  { id: 'gallery', label: 'Gallery Lighting', desc: 'Slim stiles with twin overhead pools of warm light' },
  { id: 'rail', label: 'Brass Rail', desc: 'Beveled walnut stiles with an antique brass back rail' },
  { id: 'original', label: 'Minimal Flat', desc: 'Clean dark backdrop with no side framing' }
];

const PROP_OPTIONS: Array<{ id: PropStyle; label: string; desc: string }> = [
  { id: 'warm', label: 'Warm Archival Stock', desc: 'Lamp-lit parchment gradient & soft paper grain' },
  { id: 'aged', label: 'Aged Lending Library', desc: 'Tea-stained stock with subtle ruled lines' },
  { id: 'stamped', label: 'Stamped Card', desc: 'Rosewood header band & framed Ex Libris border' },
  { id: 'original', label: 'Crisp Cream', desc: 'Classic flat archival paper stock' }
];

const COVER_STATUS_OPTIONS: Array<{ id: CoverStatusStyle; label: string; desc: string }> = [
  { id: 'ribbon', label: 'Ribbon + Ghost Frame', desc: 'Bottom-left silk ribbon & dashed ghost frame with loan tag' },
  { id: 'baseline', label: 'Inscribed Baseline', desc: 'Rosewood & dashed brass grounding rule with quiet status text' }
];

const sectionLabel = 'font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#e2729b] mb-2';

export const ShelfSettingsSheet: React.FC<ShelfSettingsSheetProps> = ({
  prefs,
  onUpdate,
  onReset,
  onClose,
  onOpenDirectories
}) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const { enabled: soundOn, toggle: toggleSound } = useFoley();

  useDialogFocus(dialogRef);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-5"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shelf-settings-title"
        tabIndex={-1}
        className="w-full sm:max-w-[508px] max-h-[90dvh] sm:max-h-[min(88dvh,820px)] flex flex-col overflow-hidden bg-[#171614] border border-[#f4f1ea]/15 rounded-t-[24px] sm:rounded-[24px] shadow-2xl focus:outline-none"
      >
        <div className="shrink-0 flex items-center justify-between gap-3 pl-5 pr-3.5 pt-3.5 pb-3.5 sm:pl-6 sm:pr-4 sm:pt-4 sm:pb-4 border-b border-[#f4f1ea]/10">
          <div>
            <div className="font-mono-editorial text-[9.5px] tracking-[0.14em] uppercase text-[#6f6a62]">
              LIBRARY DISPLAY
            </div>
            <h3 id="shelf-settings-title" className="font-serif-editorial italic text-[22px] leading-tight text-[#f4f1ea] m-0">
              Shelf settings
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close shelf settings"
            className="shrink-0 w-9 h-9 grid place-items-center rounded-full bg-[#f4f1ea]/[0.05] hover:bg-[#f4f1ea]/[0.11] border border-[#f4f1ea]/10 text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer transition-colors"
          >
            <X size={17} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 sm:px-6 pt-5 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] sm:pb-6 flex flex-col gap-5">
          {/* 1. Bookcase Cabinet Depth */}
          <div role="radiogroup" aria-label="Bookcase cabinet backdrop">
            <div className={sectionLabel}>Bookcase Cabinet Backdrop</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {CABINET_OPTIONS.map((opt) => {
                const active = prefs.cabinetStyle === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onUpdate({ cabinetStyle: opt.id })}
                    className={`text-left rounded-xl px-3 py-2.5 border cursor-pointer transition-colors ${
                      active
                        ? 'bg-[#e2729b]/14 border-[#e2729b] text-[#f4f1ea]'
                        : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#c9c4ba] hover:border-[#f4f1ea]/25'
                    }`}
                  >
                    <div className="text-[12.5px] font-medium text-[#f4f1ea]">{opt.label}</div>
                    <div className="text-[11px] text-[#8f887d] mt-0.5 leading-snug">{opt.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. Lamp-Lit Paper Shelf Props */}
          <div role="radiogroup" aria-label="Paper shelf prop lighting">
            <div className={sectionLabel}>Paper Props (Ex Libris &amp; Lending Card)</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {PROP_OPTIONS.map((opt) => {
                const active = prefs.propStyle === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onUpdate({ propStyle: opt.id })}
                    className={`text-left rounded-xl px-3 py-2.5 border cursor-pointer transition-colors ${
                      active
                        ? 'bg-[#e2729b]/14 border-[#e2729b] text-[#f4f1ea]'
                        : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#c9c4ba] hover:border-[#f4f1ea]/25'
                    }`}
                  >
                    <div className="text-[12.5px] font-medium text-[#f4f1ea]">{opt.label}</div>
                    <div className="text-[11px] text-[#8f887d] mt-0.5 leading-snug">{opt.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. 3D Covers Status Cues */}
          <div role="radiogroup" aria-label="3D Covers status style">
            <div className={sectionLabel}>3D Covers Status Cues</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {COVER_STATUS_OPTIONS.map((opt) => {
                const active = prefs.coverStatusStyle === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onUpdate({ coverStatusStyle: opt.id })}
                    className={`text-left rounded-xl px-3 py-2.5 border cursor-pointer transition-colors ${
                      active
                        ? 'bg-[#e2729b]/14 border-[#e2729b] text-[#f4f1ea]'
                        : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#c9c4ba] hover:border-[#f4f1ea]/25'
                    }`}
                  >
                    <div className="text-[12.5px] font-medium text-[#f4f1ea]">{opt.label}</div>
                    <div className="text-[11px] text-[#8f887d] mt-0.5 leading-snug">{opt.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Quick Toggles */}
          <div className="flex items-center gap-2 flex-wrap pt-3.5 border-t border-[#f4f1ea]/10">
            <button
              type="button"
              onClick={() => onUpdate({ decorEnabled: !prefs.decorEnabled })}
              aria-pressed={prefs.decorEnabled}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 border font-mono-editorial text-[11px] cursor-pointer transition-colors ${
                prefs.decorEnabled
                  ? 'bg-[#e2729b]/14 border-[#e2729b] text-[#f4f1ea]'
                  : 'bg-[#12110f] border-[#f4f1ea]/12 text-[#8f887d]'
              }`}
            >
              <Plant size={13} className={prefs.decorEnabled ? 'text-[#e2729b]' : ''} />
              Shelf decor: {prefs.decorEnabled ? 'On' : 'Off'}
            </button>

            <button
              type="button"
              onClick={toggleSound}
              aria-pressed={soundOn}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 border font-mono-editorial text-[11px] cursor-pointer transition-colors ${
                soundOn
                  ? 'bg-[#e2729b]/14 border-[#e2729b] text-[#f4f1ea]'
                  : 'bg-[#12110f] border-[#f4f1ea]/12 text-[#8f887d]'
              }`}
            >
              {soundOn ? <SpeakerHigh size={13} className="text-[#e2729b]" /> : <SpeakerSlash size={13} />}
              Sounds: {soundOn ? 'On' : 'Muted'}
            </button>

            <button
              type="button"
              onClick={onReset}
              className="ml-auto inline-flex items-center gap-1 bg-transparent border-0 font-mono-editorial text-[10.5px] text-[#8f887d] hover:text-[#f4f1ea] cursor-pointer py-1.5"
            >
              <ArrowCounterClockwise size={12} /> Reset defaults
            </button>
          </div>

          {/* Server, Kindle & Directories Shortcut */}
          {onOpenDirectories && (
            <div className="pt-4 border-t border-[#f4f1ea]/10">
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenDirectories();
                }}
                className="group w-full flex items-center gap-3 rounded-xl px-3.5 py-3 bg-[#12110f] hover:bg-[#1e1d1b] border border-[#f4f1ea]/10 hover:border-[#e2729b]/45 text-left cursor-pointer transition-colors"
              >
                <span className="shrink-0 w-9 h-9 rounded-lg bg-[#e2729b]/12 border border-[#e2729b]/25 grid place-items-center text-[#e2729b]">
                  <PlugsConnected size={17} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium text-[#f4f1ea]">
                    Server, Kindle &amp; Directories
                  </span>
                  <span className="block text-[11px] text-[#8f887d] mt-0.5 leading-snug">
                    Search sources, OPDS feed &amp; Send-to-Kindle
                  </span>
                </span>
                <ArrowRight
                  size={16}
                  className="shrink-0 text-[#8f887d] group-hover:text-[#e2729b] group-hover:translate-x-0.5 transition-all"
                />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
