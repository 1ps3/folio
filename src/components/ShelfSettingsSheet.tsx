import React, { useEffect, useRef } from 'react';
import { ArrowCounterClockwise, Plant, SpeakerHigh, SpeakerSlash, X } from '@phosphor-icons/react';
import { useDialogFocus } from '../dialog';
import { useFoley } from '../foley';
import type { CabinetStyle, CoverStatusStyle, PropStyle, ShelfPrefs } from '../shelfPrefs';

interface ShelfSettingsSheetProps {
  prefs: ShelfPrefs;
  onUpdate: (patch: Partial<ShelfPrefs>) => void;
  onReset: () => void;
  onClose: () => void;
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

const MINI_SPINES = [
  { w: 5, h: 17, bg: '#7d1d1c' },
  { w: 4, h: 15, bg: '#2b3d4a' },
  { w: 6, h: 19, bg: '#4d4c36' },
  { w: 5, h: 16, bg: '#8a2f4f' }
];

const CabinetSwatch: React.FC<{ styleId: CabinetStyle }> = ({ styleId }) => {
  const backdrop: Record<CabinetStyle, string> = {
    recessed:
      'radial-gradient(ellipse 75% 85% at 50% 0%, rgba(255, 196, 120, 0.2), transparent 76%), linear-gradient(180deg, #1b1611, #110e0c)',
    paneled:
      'radial-gradient(ellipse 85% 90% at 50% 0%, rgba(241, 183, 108, 0.16), transparent 76%), repeating-linear-gradient(90deg, transparent 0 11px, rgba(0,0,0,0.45) 11px 12px, rgba(255,223,181,0.09) 12px 13px), linear-gradient(180deg, #1f1a15, #14110e)',
    gallery:
      'radial-gradient(circle at 28% 8%, rgba(255, 206, 140, 0.34), transparent 46%), radial-gradient(circle at 72% 8%, rgba(255, 206, 140, 0.34), transparent 46%), #141210',
    rail:
      'radial-gradient(ellipse 65% 80% at 35% 0%, rgba(255, 198, 126, 0.22), transparent 72%), linear-gradient(180deg, #1c1712, #110e0b)',
    original: 'linear-gradient(180deg, #131210, #191714)'
  };

  const stileWidth =
    styleId === 'original' ? 0 : styleId === 'gallery' ? 2 : styleId === 'rail' ? 4.5 : 4;

  return (
    <span
      aria-hidden="true"
      className="w-12 h-9 shrink-0 rounded-[4px] relative overflow-hidden border border-[#f4f1ea]/12 flex flex-col justify-end mt-0.5"
      style={{
        background: backdrop[styleId],
        boxShadow: styleId === 'original' ? undefined : 'inset 0 6px 8px -5px rgba(0, 0, 0, 0.85)'
      }}
    >
      {stileWidth > 0 && (
        <>
          <span
            className="absolute inset-y-0 left-0"
            style={{
              width: stileWidth,
              background: 'linear-gradient(90deg, #3c2e22, #251c15 65%, #17110d)'
            }}
          />
          <span
            className="absolute inset-y-0 right-0"
            style={{
              width: stileWidth,
              background: 'linear-gradient(270deg, #3c2e22, #251c15 65%, #17110d)'
            }}
          />
        </>
      )}
      {styleId === 'rail' && (
        <span
          className="absolute inset-x-1 top-[7px] h-[1.5px]"
          style={{ background: 'linear-gradient(90deg, rgba(212,180,124,0.28), rgba(235,204,148,0.68), rgba(212,180,124,0.28))' }}
        />
      )}
      <span className="relative z-[1] flex items-end justify-center gap-[2px] px-2">
        {MINI_SPINES.map((sp, i) => (
          <span
            key={i}
            className="rounded-t-[1px]"
            style={{
              width: sp.w,
              height: sp.h,
              background: `linear-gradient(90deg, rgba(0,0,0,0.32), rgba(255,255,255,0.12) 40%, rgba(0,0,0,0.35)), ${sp.bg}`
            }}
          />
        ))}
      </span>
      <span
        className="relative z-[2] h-[3.5px] w-full"
        style={{
          background: 'linear-gradient(180deg, #4a382a, #241a13)',
          boxShadow: 'inset 0 0.5px 0 rgba(255,244,230,0.22)'
        }}
      />
    </span>
  );
};

const PropSwatch: React.FC<{ styleId: PropStyle }> = ({ styleId }) => {
  const cardBg: Record<PropStyle, string> = {
    warm:
      'radial-gradient(circle at 24% 12%, rgba(255, 245, 218, 0.45), transparent 65%), linear-gradient(155deg, #ebe3d4, #d2c7b3)',
    aged:
      'repeating-linear-gradient(180deg, transparent 0 4px, rgba(121, 84, 50, 0.24) 4px 5px), linear-gradient(150deg, #e2d3b9, #c4b08e)',
    stamped:
      'linear-gradient(180deg, rgba(143, 52, 81, 0.26) 0 5px, rgba(143, 52, 81, 0.55) 5px 6px, transparent 6px), linear-gradient(155deg, #e7dcc8, #cfc0a6)',
    original: '#f3efe8'
  };

  return (
    <span
      aria-hidden="true"
      className="w-12 h-9 shrink-0 rounded-[4px] relative overflow-hidden bg-[#141210] border border-[#f4f1ea]/12 grid place-items-center mt-0.5"
    >
      <span
        className="w-7 h-5 rounded-[2px] relative overflow-hidden flex flex-col justify-between p-[3px]"
        style={{
          background: cardBg[styleId],
          transform: 'rotate(-3deg)',
          boxShadow:
            styleId === 'stamped'
              ? 'inset 0 0 0 1px rgba(131, 45, 72, 0.48), 0 3px 6px rgba(0, 0, 0, 0.6)'
              : '0 3px 6px rgba(0, 0, 0, 0.6)'
        }}
      >
        <span
          className="block h-[2px] w-3 rounded-[0.5px]"
          style={{ background: styleId === 'original' ? '#a8385f' : '#832d48', opacity: styleId === 'stamped' ? 0 : 0.78 }}
        />
        <span className="flex flex-col gap-[2px]">
          <span className="block h-[1.5px] w-4 rounded-[0.5px] bg-[#382d24]/55" />
          <span className="block h-[1.5px] w-3 rounded-[0.5px] bg-[#382d24]/35" />
        </span>
      </span>
    </span>
  );
};

const CoverStatusSwatch: React.FC<{ styleId: CoverStatusStyle }> = ({ styleId }) => (
  <span
    aria-hidden="true"
    className="w-12 h-9 shrink-0 rounded-[4px] relative overflow-hidden bg-[#141210] border border-[#f4f1ea]/12 flex items-center justify-center gap-2 mt-0.5"
  >
    {styleId === 'ribbon' ? (
      <>
        <span className="relative w-3.5 h-5 rounded-[1.5px] bg-gradient-to-br from-[#8c2625] to-[#4a1110] shadow">
          <span
            className="absolute left-[2px] -bottom-[4px] w-[3px] h-[7px] bg-[#e2729b]"
            style={{ clipPath: 'polygon(0 0, 100% 0, 100% 100%, 50% 72%, 0 100%)' }}
          />
        </span>
        <span className="relative w-3.5 h-5 rounded-[1.5px] border border-dashed border-[#e8ce9e]/85 bg-[#2b3d4a]/25">
          <span className="absolute left-1/2 -translate-x-1/2 bottom-[2px] w-4 h-[3px] rounded-[0.5px] bg-[#e6dcc8] -rotate-3" />
        </span>
      </>
    ) : (
      <>
        <span className="flex flex-col items-center gap-[3px]">
          <span className="w-3.5 h-[17px] rounded-[1.5px] bg-gradient-to-br from-[#8c2625] to-[#4a1110]" />
          <span className="w-4 h-[1.5px] rounded-full bg-[#e2729b]" />
        </span>
        <span className="flex flex-col items-center gap-[3px]">
          <span className="w-3.5 h-[17px] rounded-[1.5px] bg-[#2b3d4a]/55" />
          <span className="w-4 border-t-[1.5px] border-dashed border-[#d4b47c]/85" />
        </span>
      </>
    )}
  </span>
);

export const ShelfSettingsSheet: React.FC<ShelfSettingsSheetProps> = ({
  prefs,
  onUpdate,
  onReset,
  onClose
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
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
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
        className="w-full sm:max-w-[520px] max-h-[calc(100dvh-env(safe-area-inset-top,0px)-16px)] sm:max-h-[88dvh] overflow-y-auto bg-[#171614] border border-[#f4f1ea]/15 rounded-t-2xl sm:rounded-2xl p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] sm:pb-5 shadow-2xl focus:outline-none"
      >
        <div className="flex items-center justify-between pb-3 mb-4 border-b border-[#f4f1ea]/10">
          <div>
            <div className="font-mono-editorial text-[9.5px] tracking-[0.14em] uppercase text-[#8c8579]">
              LIBRARY DISPLAY
            </div>
            <h3 id="shelf-settings-title" className="font-serif-editorial italic text-[22px] text-[#f4f1ea] m-0">
              Shelf settings
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close shelf settings"
            className="w-11 h-11 sm:w-9 sm:h-9 -mr-1.5 grid place-items-center rounded-lg bg-transparent border-0 text-[#968f84] hover:text-[#f4f1ea] hover:bg-[#1e1d1b] cursor-pointer transition-colors shrink-0"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex flex-col gap-5">
          {/* 1. Bookcase Cabinet Depth */}
          <div role="group" aria-label="Bookcase cabinet backdrop">
            <div className={sectionLabel}>Bookcase Cabinet Backdrop</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {CABINET_OPTIONS.map((opt) => {
                const active = prefs.cabinetStyle === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onUpdate({ cabinetStyle: opt.id })}
                    className={`flex items-start gap-2.5 text-left rounded-lg px-2.5 py-2.5 border cursor-pointer transition-colors ${
                      active
                        ? 'bg-[#e2729b]/14 border-[#e2729b] text-[#f4f1ea]'
                        : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#c9c4ba] hover:border-[#f4f1ea]/25'
                    }`}
                  >
                    <CabinetSwatch styleId={opt.id} />
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-[#f4f1ea] leading-tight">{opt.label}</div>
                      <div className="text-[11px] text-[#968f84] mt-0.5 leading-snug">{opt.desc}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 2. Lamp-Lit Paper Shelf Props */}
          <div role="group" aria-label="Paper shelf prop lighting">
            <div className={sectionLabel}>Paper Props (Ex Libris &amp; Lending Card)</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {PROP_OPTIONS.map((opt) => {
                const active = prefs.propStyle === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onUpdate({ propStyle: opt.id })}
                    className={`flex items-start gap-2.5 text-left rounded-lg px-2.5 py-2.5 border cursor-pointer transition-colors ${
                      active
                        ? 'bg-[#e2729b]/14 border-[#e2729b] text-[#f4f1ea]'
                        : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#c9c4ba] hover:border-[#f4f1ea]/25'
                    }`}
                  >
                    <PropSwatch styleId={opt.id} />
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-[#f4f1ea] leading-tight">{opt.label}</div>
                      <div className="text-[11px] text-[#968f84] mt-0.5 leading-snug">{opt.desc}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. 3D Covers Status Cues */}
          <div role="group" aria-label="3D Covers status style">
            <div className={sectionLabel}>3D Covers Status Cues</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {COVER_STATUS_OPTIONS.map((opt) => {
                const active = prefs.coverStatusStyle === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onUpdate({ coverStatusStyle: opt.id })}
                    className={`flex items-start gap-2.5 text-left rounded-lg px-2.5 py-2.5 border cursor-pointer transition-colors ${
                      active
                        ? 'bg-[#e2729b]/14 border-[#e2729b] text-[#f4f1ea]'
                        : 'bg-[#12110f] border-[#f4f1ea]/10 text-[#c9c4ba] hover:border-[#f4f1ea]/25'
                    }`}
                  >
                    <CoverStatusSwatch styleId={opt.id} />
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-[#f4f1ea] leading-tight">{opt.label}</div>
                      <div className="text-[11px] text-[#968f84] mt-0.5 leading-snug">{opt.desc}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Quick Toggles */}
          <div className="flex items-center gap-2 flex-wrap pt-3 border-t border-[#f4f1ea]/10">
            <button
              type="button"
              onClick={() => onUpdate({ decorEnabled: !prefs.decorEnabled })}
              aria-pressed={prefs.decorEnabled}
              className={`min-h-[40px] sm:min-h-0 inline-flex items-center gap-1.5 rounded-lg px-3 py-2 border font-mono-editorial text-[11px] cursor-pointer transition-colors ${
                prefs.decorEnabled
                  ? 'bg-[#e2729b]/14 border-[#e2729b] text-[#f4f1ea]'
                  : 'bg-[#12110f] border-[#f4f1ea]/12 text-[#968f84]'
              }`}
            >
              <Plant size={13} className={prefs.decorEnabled ? 'text-[#e2729b]' : ''} />
              Shelf decor: {prefs.decorEnabled ? 'On' : 'Off'}
            </button>

            <button
              type="button"
              onClick={toggleSound}
              aria-pressed={soundOn}
              className={`min-h-[40px] sm:min-h-0 inline-flex items-center gap-1.5 rounded-lg px-3 py-2 border font-mono-editorial text-[11px] cursor-pointer transition-colors ${
                soundOn
                  ? 'bg-[#e2729b]/14 border-[#e2729b] text-[#f4f1ea]'
                  : 'bg-[#12110f] border-[#f4f1ea]/12 text-[#968f84]'
              }`}
            >
              {soundOn ? <SpeakerHigh size={13} className="text-[#e2729b]" /> : <SpeakerSlash size={13} />}
              Sounds: {soundOn ? 'On' : 'Muted'}
            </button>

            <button
              type="button"
              onClick={onReset}
              className="ml-auto min-h-[40px] sm:min-h-0 inline-flex items-center gap-1 bg-transparent border-0 font-mono-editorial text-[10.5px] text-[#968f84] hover:text-[#f4f1ea] cursor-pointer py-1.5"
            >
              <ArrowCounterClockwise size={12} /> Reset defaults
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
