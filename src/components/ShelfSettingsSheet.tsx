import { useEffect, useRef, useState } from 'react';
import { ArrowCounterClockwise, ArrowsOutCardinal, Trash, X } from '@phosphor-icons/react';
import { useDialogFocus } from '../dialog';
import { useFoley } from '../foley';
import { DEFAULT_DESIGN, DENSITIES, FINISHES, LIGHTS, MAX_STICKERS, STICKERS } from '../lib/shelfExport';
import type { Engraving, ShelfDesign, Sticker } from '../lib/shelfExport';
import { designFor } from '../shelfPrefs';
import type { ShelfPrefs } from '../shelfPrefs';
import type { Book, Shelf } from '../types';
import { FolioSelect } from './FolioSelect';
import { ShelfShare } from './ShelfShare';
import { FINISH_COLORS, LIGHT_COLORS, ShelfTier, StickerArt } from './ShelfTier';

interface ShelfSettingsSheetProps {
  prefs: ShelfPrefs;
  shelves: Shelf[];
  books: Book[];
  initialShelf?: Shelf;
  onImported: (shelf: Shelf, additions: Book[]) => void;
  onUpdate: (patch: Partial<ShelfPrefs>) => void;
  onClose: () => void;
  onOpenDirectories?: () => void;
}

const TABS = ['Finish', 'Light', 'Engrave', 'Stickers', 'Share'] as const;
const title = (text: string) => text.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
const blankEngraving: Engraving = { text: '', style: 'carved', font: 'italic', align: 'center' };

function Choice<T extends string>({ label, options, value, set }: {
  label: string; options: readonly T[]; value: T; set: (value: T) => void;
}) {
  return (
    <div className="studio-field">
      <span>{label}</span>
      <FolioSelect ariaLabel={label} value={value} size="sm" onChange={v => set(v as T)}
        options={options.map(v => ({ label: title(v), value: v }))} />
    </div>
  );
}

function Color({ label, color, base, set }: {
  label: string; color: string | null; base: string; set: (value: string | null) => void;
}) {
  return (
    <div className="flex gap-2 items-center">
      <label className="flex items-center gap-2 flex-1">
        <input type="color" value={color ?? base} onChange={e => set(e.target.value)} aria-label={label} />
        {label}
      </label>
      <span className="font-mono-editorial text-[11px]">{(color ?? base).toUpperCase()}</span>
      <button type="button" disabled={!color} className="studio-icon" aria-label={`Reset ${label}`} onClick={() => set(null)}>
        <ArrowCounterClockwise size={15} />
      </button>
    </div>
  );
}

function Range({ label, value, min, max, step, unit, set }: {
  label: string; value: number; min: number; max: number; step: number; unit: string; set: (n: number) => void;
}) {
  return (
    <label className="studio-field">
      <span className="flex justify-between">{label}<output>{value}{unit}</output></span>
      <input type="range" min={min} max={max} step={step} value={value} aria-label={label}
        onChange={e => set(e.target.valueAsNumber)} />
    </label>
  );
}

function StickerDrawer({ design, change }: { design: ShelfDesign; change: (patch: Partial<ShelfDesign>) => void }) {
  const { stickers } = design;
  const [selected, select] = useState(stickers[0]?.id ?? '');
  const [moving, setMoving] = useState(false);
  const active = stickers.find(s => s.id === selected);
  const update = (id: string, patch: Partial<Sticker>) =>
    change({ stickers: stickers.map(s => s.id === id ? { ...s, ...patch } : s) });
  const add = (kind: Sticker['kind']) => {
    if (stickers.length >= MAX_STICKERS) return;
    const id = `st-${Date.now().toString(36)}`;
    change({ stickers: [...stickers, {
      id, kind, x: 0.18 + (stickers.length % 5) * 0.16, y: 0.35 + (Math.floor(stickers.length / 5) % 3) * 0.16,
      scale: 1, rotation_deg: 0, target: 'wall'
    }] });
    select(id);
  };
  return (
    <div className="studio-stack">
      <div className="sticky top-0 z-30 bg-[#171614] pb-3">
        <ShelfTier design={design} variant="preview" editor={moving ? {
          selected, select, move: (id, x, y) => update(id, { x, y })
        } : undefined} />
        <div className="flex justify-between items-center gap-2 mt-5">
          <button type="button" className="studio-button" disabled={!stickers.length} aria-pressed={moving}
            onClick={() => setMoving(!moving)}>
            <ArrowsOutCardinal size={15} /> {moving ? 'Done moving' : 'Move Stickers'}
          </button>
          <span>{stickers.length} / {MAX_STICKERS}</span>
        </div>
      </div>
      {moving && <p>Drag in the preview or use the arrow keys. Choose Wall or Fascia below.</p>}
      {!moving && <div className="grid grid-cols-6 gap-1.5">
        {STICKERS.map(kind => (
          <button key={kind} type="button" className="studio-stamp" disabled={stickers.length >= MAX_STICKERS}
            title={title(kind)} aria-label={`Add ${title(kind)}`} onClick={() => add(kind)}>
            <StickerArt kind={kind} label="Aa" />
          </button>
        ))}
      </div>}
      {active && <>
        <div className="flex items-center gap-2">
          <FolioSelect value={selected} ariaLabel="Selected sticker" onChange={select} className="flex-1 min-w-0"
            options={stickers.map((s, i) => ({ value: s.id, label: `${i + 1} · ${s.label || title(s.kind)}` }))} />
          <button type="button" className="studio-icon" aria-label="Delete sticker" onClick={() => {
            const remaining = stickers.filter(s => s.id !== selected);
            change({ stickers: remaining });
            select(remaining[0]?.id ?? '');
            if (!remaining.length) setMoving(false);
          }}><Trash size={17} /></button>
        </div>
        {active.kind === 'badge' && <input className="studio-text" aria-label="Badge text or emoji" placeholder="Text or emoji"
          value={active.label ?? ''} onChange={e => update(selected, { label: Array.from(e.target.value).slice(0, 24).join('') })} />}
        <Choice label="Placement" value={active.target} options={['wall', 'fascia']} set={target => update(selected, { target })} />
        <div className="grid grid-cols-2 gap-4">
          <Range label="Rotation" unit="°" min={-30} max={30} step={1} value={active.rotation_deg}
            set={rotation_deg => update(selected, { rotation_deg })} />
          <Range label="Scale" unit="×" min={0.6} max={1.6} step={0.05} value={active.scale}
            set={scale => update(selected, { scale })} />
        </div>
      </>}
    </div>
  );
}

export function ShelfSettingsSheet({
  prefs, shelves, books, initialShelf, onImported, onUpdate, onClose, onOpenDirectories
}: ShelfSettingsSheetProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState(initialShelf?.id ?? '');
  const [tab, setTab] = useState<typeof TABS[number]>('Finish');
  const [busy, setBusy] = useState(false);
  const { enabled: soundOn, toggle: toggleSound } = useFoley();
  const shelf = shelves.find(s => s.id === target);
  const design = designFor(prefs, target);
  const colors = FINISH_COLORS[design.finish];
  const engraving = design.engraving ?? blankEngraving;
  const change = (patch: Partial<ShelfDesign>) => {
    const next = { ...design, ...patch };
    onUpdate(target ? { designs: { ...prefs.designs, [target]: next } } : { library: next });
  };
  const engrave = (patch: Partial<Engraving>) => change({ engraving: { ...engraving, ...patch } });
  const reset = () => {
    if (!target) return onUpdate({ library: DEFAULT_DESIGN });
    const designs = { ...prefs.designs };
    delete designs[target];
    onUpdate({ designs });
  };

  useDialogFocus(dialogRef);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || busy) return;
      if (dialogRef.current?.inert || dialogRef.current?.closest('[inert]')) return;
      if (document.querySelector('[data-folio-select-listbox]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  return (
    <div className="studio-veil" onMouseDown={e => {
      if (e.target === e.currentTarget && !busy) onClose();
    }}>
      <div ref={dialogRef} className="shelf-studio" role="dialog" aria-modal="true" aria-labelledby="studio-title" tabIndex={-1}>
        <div className="flex items-center justify-between gap-3">
          <h2 id="studio-title" className="font-serif-editorial text-[24px] italic text-[#f4f1ea]">Shelf Studio</h2>
          <button type="button" className="studio-icon" aria-label="Close Shelf Studio" disabled={busy} onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <FolioSelect value={target} ariaLabel="Design for" disabled={busy} onChange={setTarget} size="sm"
          options={[{ value: '', label: 'Library default' }, ...shelves.map(s => ({
            value: s.id, label: s.name, dot: s.color, subtitle: prefs.designs[s.id] ? 'Custom design' : 'Library default'
          }))]} />
        <div className="studio-tabs" role="group" aria-label="Studio tools">
          {TABS.map(t => <button type="button" key={t} disabled={busy} aria-pressed={tab === t} onClick={() => setTab(t)}>{t}</button>)}
        </div>
        <div className="studio-scroll" key={tab === 'Share' ? tab : tab + target}>
          {tab !== 'Stickers' && tab !== 'Share' && <ShelfTier variant="preview" design={design} />}
          {tab === 'Finish' && <>
            <div className="grid grid-cols-4 gap-2">
              {FINISHES.map(finish => (
                <button type="button" key={finish} className="studio-finish" aria-pressed={design.finish === finish}
                  onClick={() => change({ finish, shelf_color: null, wall_color: null })}>
                  <ShelfTier variant="swatch" design={{ ...DEFAULT_DESIGN, finish, lighting: design.lighting,
                    light_intensity: design.light_intensity, light_color: design.light_color }} />
                  {title(finish)}
                </button>
              ))}
            </div>
            <Color label="Shelf fascia color" color={design.shelf_color} base={colors[3]} set={shelf_color => change({ shelf_color })} />
            <Color label="Back-wall tint" color={design.wall_color} base={colors[0]} set={wall_color => change({ wall_color })} />
            <Choice label="Density" options={DENSITIES} value={design.density} set={density => change({ density })} />
            <div className="flex flex-wrap gap-4">
              <label className="studio-check"><input type="checkbox" checked={design.decor}
                onChange={() => change({ decor: !design.decor })} />Decor</label>
              <label className="studio-check"><input type="checkbox" checked={design.leaning}
                onChange={() => change({ leaning: !design.leaning })} />Lean books</label>
            </div>
            <button className="studio-button" type="button" onClick={reset}>
              <ArrowCounterClockwise size={14} />{target ? 'Use library default' : 'Reset default design'}
            </button>
            <div className="studio-heading">Library preferences</div>
            <div className="grid grid-cols-2 gap-3">
              <Choice label="Paper props" value={prefs.propStyle} options={['warm', 'aged', 'stamped', 'original']}
                set={propStyle => onUpdate({ propStyle })} />
              <Choice label="Cover status" value={prefs.coverStatusStyle} options={['ribbon', 'baseline']}
                set={coverStatusStyle => onUpdate({ coverStatusStyle })} />
            </div>
            <label className="studio-check"><input type="checkbox" checked={soundOn} onChange={toggleSound} />Shelf sounds</label>
            {onOpenDirectories && <button type="button" className="studio-button" onClick={() => {
              onClose();
              onOpenDirectories();
            }}>Server, Kindle &amp; Directories →</button>}
          </>}
          {tab === 'Light' && <>
            <Choice label="Lighting" value={design.lighting} options={LIGHTS} set={lighting => change({ lighting })} />
            <Color label="Custom light color" base={LIGHT_COLORS[design.lighting]} color={design.light_color}
              set={light_color => change({ light_color })} />
            <Range label="Intensity" min={0} max={100} step={1} unit="%" value={Math.round(design.light_intensity * 100)}
              set={n => change({ light_intensity: n / 100 })} />
          </>}
          {tab === 'Engrave' && <>
            <label className="studio-field">
              <span className="flex justify-between">Engraving <span>{Array.from(engraving.text).length} / 80</span></span>
              <input type="text" className="studio-text" value={engraving.text} placeholder="Late nights & rainy weekends"
                onChange={e => engrave({ text: Array.from(e.target.value).slice(0, 80).join('') })} />
            </label>
            <Choice label="Style" value={engraving.style} options={['carved', 'brass_foil', 'plaque']} set={style => engrave({ style })} />
            <div className="grid grid-cols-2 gap-3">
              <Choice label="Font" value={engraving.font} options={['italic', 'mono', 'serif']} set={font => engrave({ font })} />
              <Choice label="Alignment" value={engraving.align} options={['left', 'center', 'right']} set={align => engrave({ align })} />
            </div>
            <button type="button" className="studio-button" onClick={() => change({ engraving: null })}>Remove engraving</button>
          </>}
          {tab === 'Stickers' && <StickerDrawer design={design} change={change} />}
          {tab === 'Share' && <ShelfShare shelf={shelf} design={design} books={books} prefs={prefs} onUpdate={onUpdate}
            onApply={change} onImported={(created, added) => {
              setTarget(created.id);
              onImported(created, added);
            }} busy={busy} onBusy={setBusy} />}
        </div>
      </div>
    </div>
  );
}
