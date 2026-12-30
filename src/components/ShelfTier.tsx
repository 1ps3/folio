import React, { useRef } from 'react';
import {
  BookOpen, Cat, Coffee, Eyeglasses, Heart, MoonStars, Seal, Sparkle, Star
} from '@phosphor-icons/react';
import type { ShelfDesign, Sticker } from '../lib/shelfExport';
import { CLOTHS } from '../cover';
import { GAPS } from '../lib/shelfLayout';

export const FINISH_COLORS = {
  obsidian: ['#1e1d1b', '#141311', '#37342f', '#292724', '#201e1b', '#f4f1ea30'],
  walnut: ['#211e1b', '#161412', '#443a33', '#332c27', '#25211e', '#e5d8c733'],
  oak: ['#24211d', '#191714', '#51483d', '#40382f', '#302b25', '#ecdfc938'],
  slate: ['#1e2021', '#141516', '#373b3e', '#292d30', '#202325', '#e4e8e92e']
};
export const LIGHT_COLORS = {
  gallery: '#ffefd3', candlelight: '#ffb25b', daylight: '#d9edff',
  led_strip: '#ffe6c0', fairy_lights: '#ffd99b', off: '#fff1d7'
};

const icons = {
  wax_seal: Seal, crescent_moon: MoonStars, star_cluster: Sparkle,
  coffee_cup: Coffee, reading_glasses: Eyeglasses, black_cat: Cat,
  ex_libris: BookOpen, rosewood_heart: Heart
};

export function StickerArt({ kind, label }: Pick<Sticker, 'kind' | 'label'>) {
  if (kind === 'badge') return <span className="sticker-badge">{label || '✨'}</span>;
  if (kind === 'brass_candle' || kind === 'botanical_sprig') return (
    <svg viewBox="0 0 32 32" width="30" height="30" fill="none" strokeWidth="1.4" strokeLinejoin="round">
      {kind === 'brass_candle' ? (
        <g stroke="#ebca91">
          <path d="M11 21h10l-4 5 6 3H9l6-3Z" fill="#a67a39" />
          <path d="M13 21V10h6v11Z" fill="#fff2dc" />
          <path d="M16 9Q11 8 17 1Q21 8 16 9Z" fill="#f69d47" />
        </g>
      ) : (
        <g stroke="#c4ceaa" fill="#73856b">
          <path d="M6 30Q17 16 21 6" />
          <path d="M18 13Q17 4 26 2Q26 10 18 13ZM14 19Q3 13 9 7Q15 12 14 19ZM13 21Q19 12 28 14Q24 21 13 21ZM8 27Q1 24 4 17Q9 20 8 27ZM8 28Q15 22 21 26Q18 31 8 28Z" />
        </g>
      )}
    </svg>
  );
  const Icon = icons[kind];
  return (
    <span className={`sticker-art sticker-${kind}`}>
      <Icon size={28} weight={['black_cat', 'wax_seal', 'rosewood_heart'].includes(kind) ? 'fill' : 'duotone'} />
      {kind === 'wax_seal' && <Star size={13} weight="fill" />}
      {kind === 'ex_libris' && <small>EX LIBRIS</small>}
    </span>
  );
}

export interface StickerEditor {
  selected: string;
  select: (id: string) => void;
  move: (id: string, x: number, y: number) => void;
}

const clamp = (n: number) => Math.max(0, Math.min(1, n));

function PlacedSticker({ item, editor }: { item: Sticker; editor?: StickerEditor }) {
  const origin = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  const style = {
    left: `clamp(6%, ${item.x * 100}%, 94%)`,
    top: `clamp(14%, ${item.y * 100}%, 86%)`,
    '--rotation': `${item.rotation_deg}deg`,
    '--scale': item.scale
  } as React.CSSProperties;
  const art = <StickerArt {...item} />;
  if (!editor) return <span aria-hidden="true" className="placed-sticker" style={style}>{art}</span>;
  return (
    <button
      type="button" style={style} className="placed-sticker movable"
      aria-label={`Move ${item.label || item.kind.replaceAll('_', ' ')}`}
      aria-pressed={editor.selected === item.id}
      onClick={() => editor.select(item.id)}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        const el = event.currentTarget;
        const area = el.parentElement!.getBoundingClientRect();
        el.setPointerCapture(event.pointerId);
        origin.current = {
          left: event.clientX - item.x * area.width, top: event.clientY - item.y * area.height,
          width: area.width, height: area.height
        };
        editor.select(item.id);
      }}
      onPointerMove={event => {
        const start = origin.current;
        if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        editor.move(item.id, clamp((event.clientX - start.left) / start.width),
          clamp((event.clientY - start.top) / start.height));
      }}
      onLostPointerCapture={() => { origin.current = null; }}
      onKeyDown={event => {
        const dx = Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft');
        const dy = Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp');
        if (!dx && !dy) return;
        event.preventDefault();
        editor.move(item.id, clamp(item.x + dx * 0.025), clamp(item.y + dy * 0.025));
      }}
    >{art}</button>
  );
}

function shelfVariables(design: ShelfDesign) {
  const [wallTop, wallBottom, high, middle, low, lip] = FINISH_COLORS[design.finish];
  const stain = design.shelf_color;
  const tint = design.wall_color;
  return {
    '--niche-top': tint ?? wallTop,
    '--niche-base': tint ? `color-mix(in srgb, ${tint} 65%, black)` : wallBottom,
    '--ledge-high': stain ? `color-mix(in srgb, ${stain} 92%, #f4f1ea)` : high,
    '--ledge-mid': stain ?? middle,
    '--ledge-low': stain ? `color-mix(in srgb, ${stain} 76%, black)` : low,
    '--lip': lip,
    '--light': design.light_color ?? LIGHT_COLORS[design.lighting],
    '--power': design.light_intensity,
    '--gap': `${GAPS[design.density]}px`
  } as React.CSSProperties;
}

function FairyLights() {
  const id = React.useId();
  return (
    <svg width="100%" height="38">
      <defs>
        <pattern id={id} width="200" height="38" patternUnits="userSpaceOnUse">
          <path d="M0 3 Q100 39 200 3" stroke="var(--light)" strokeWidth=".6" opacity=".4" fill="none" />
          {[10, 40, 70, 100, 130, 160, 190].map(x => (
            <circle key={x} cx={x} cy={4 + 72 * (x / 200) * (1 - x / 200)} r={x % 20 ? 1.6 : 2.2} fill="var(--light)" />
          ))}
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}

interface ShelfTierProps {
  design: ShelfDesign;
  children?: React.ReactNode;
  variant?: 'rack' | 'empty' | 'preview' | 'swatch';
  first?: boolean;
  editor?: StickerEditor;
}

/** One construction for the library wall, empty scene, and studio samples. */
export function ShelfTier({ design, children, variant = 'rack', first = true, editor }: ShelfTierProps) {
  const engraving = first && design.engraving;
  const stickers = (target: Sticker['target']) => first && design.stickers.length > 0 && (
    <div className="sticker-layer">
      {design.stickers.filter(s => s.target === target).map(s => <PlacedSticker key={s.id} item={s} editor={editor} />)}
    </div>
  );
  return (
    <div className={`gallery-tier tier-${variant} density-${design.density}`}
      style={shelfVariables(design)} data-shelf-tier={variant === 'rack' ? '' : undefined}>
      <div className="gallery-recess">
        {design.lighting !== 'off' && (
          <div className={`shelf-light light-${design.lighting}`} aria-hidden="true">
            {design.lighting === 'fairy_lights' && <FairyLights />}
          </div>
        )}
        {(variant === 'preview' || variant === 'swatch') && (
          <div aria-hidden="true" className="sample-bindings">
            {[3, 1, 5, 6, 2].map((color, index) => (
              <i key={color} style={{
                backgroundColor: CLOTHS[color].cloth[0], height: `${[86, 92, 79, 90, 83][index]}%`,
                transform: design.leaning && index === 4 ? 'rotate(-2deg)' : undefined
              }} />
            ))}
          </div>
        )}
        {children}
        {stickers('wall')}
      </div>
      <div className="gallery-ledge">
        {engraving && engraving.text && (
          <div className={`ledge-inscription align-${engraving.align}`}>
            <span title={engraving.text} className={`engrave-${engraving.style} type-${engraving.font}`}>
              {engraving.text}
            </span>
          </div>
        )}
        {stickers('fascia')}
      </div>
    </div>
  );
}
