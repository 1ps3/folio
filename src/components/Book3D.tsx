import React, { useState } from 'react';

export interface Book3DProps {
  title: string;
  coverUrl?: string;
  spineColor?: string;
  spineDark?: string;
  pages?: number;
  size?: 'hero' | 'md' | 'sm' | 'xs' | 'shelf';
  pose?: 'hero' | 'angled' | 'turned' | 'spine' | 'resting';
  pulled?: boolean;
  /** Subtle organic lean in degrees (negative leans left, positive leans right). */
  tilt?: number;
  /** Optional Y-axis rotation in degrees for angled covers (default 22). */
  yaw?: number;
  interactive?: boolean;
  onClick?: () => void;
  /** Spine pose only: extra attributes and a ref for the slot's own button (the shelf's drag handling). */
  slotProps?: React.ComponentPropsWithRef<'button'> & { [data: `data-${string}`]: string };
  /** Spine pose only: extra inline style for the slot's own button. */
  slotStyle?: React.CSSProperties;
  /** Exact measurements in pixels, in place of the ones that belong to a size. */
  dims?: { bw: number; bh: number; bd: number };
  /** The cover lies open on its hinge, with `lining` on its inside and `page` as the first page. */
  open?: boolean;
  lining?: React.ReactNode;
  page?: React.ReactNode;
}

export function getBook3DDimensions(size: Book3DProps['size'], pages = 320) {
  const thicknessScale = Math.max(0.78, Math.min(1.38, pages / 420));
  switch (size) {
    case 'hero':
      return { bw: 184, bh: 274, bd: Math.round(28 * thicknessScale), fs: 11 };
    case 'md':
      return { bw: 162, bh: 242, bd: Math.round(26 * thicknessScale), fs: 10.5 };
    case 'sm':
      return { bw: 112, bh: 168, bd: Math.round(22 * thicknessScale), fs: 8.5 };
    case 'xs':
      return { bw: 86, bh: 129, bd: Math.round(17 * thicknessScale), fs: 7.2 };
    case 'shelf': {
      // Realistic physical book height & spine width from page count, using the EXACT same 3D Book!
      const bh = Math.round(166 + Math.min(34, (pages / 1200) * 34));
      const bw = Math.round(bh * 0.66);
      const bd = Math.round(Math.max(24, Math.min(42, 22 + (pages / 1200) * 20)));
      return { bw, bh, bd, fs: 10.5 };
    }
    default:
      return { bw: 112, bh: 168, bd: 22, fs: 8.5 };
  }
}

export const Book3D: React.FC<Book3DProps> = ({
  title,
  coverUrl,
  spineColor = '#7d1d1c',
  spineDark = '#430d0c',
  pages = 320,
  size = 'sm',
  pose = 'angled',
  pulled = false,
  tilt = 0,
  yaw,
  interactive = true,
  onClick,
  slotProps,
  slotStyle,
  dims,
  open = false,
  lining,
  page
}) => {
  const { bw, bh, bd, fs } = dims ? { ...dims, fs: dims.bh / 20 } : getBook3DDimensions(size, pages);
  const compact = size === 'sm' || size === 'xs';

  // A cover that fails to load is replaced by the plain cloth binding below,
  // the same one a book without cover art gets.
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const showCover = Boolean(coverUrl) && failedCover !== coverUrl;

  const tiltLift =
    pose === 'spine' && tilt ? Number(((bd / 2) * Math.sin((Math.abs(tilt) * Math.PI) / 180)).toFixed(2)) : 0;

  const cssVars = {
    '--bw': `${bw}px`,
    '--bh': `${bh}px`,
    '--bd': `${bd}px`,
    '--spine-col': spineColor,
    '--spine-dark': spineDark,
    '--spine-fs': `${fs}px`,
    ...(pose === 'spine' && tilt ? { '--tilt': `${tilt}deg`, '--tilt-lift': `${tiltLift}px` } : {}),
    ...(pose === 'angled' && tilt ? { '--book-tilt': `${tilt}deg` } : {}),
    ...(pose === 'angled' && yaw !== undefined ? { '--book-yaw': `${yaw}deg` } : {})
  } as React.CSSProperties;

  const bookInner = (
    <div
      className={[
        'book3d',
        compact ? 'compact' : '',
        pose === 'turned' ? 'pose-turned' : '',
        pose === 'angled' ? 'pose-angled' : '',
        pose === 'spine' ? 'pose-spine' : '',
        pose === 'resting' ? 'pose-resting' : '',
        open ? 'open' : ''
      ]
        .filter(Boolean)
        .join(' ')}
      style={cssVars}
    >
      <div className="book3d-back" />
      <div className="book3d-top" />
      <div className="book3d-spine">
        <span
          className="book3d-spine-text"
          // Chinese, Japanese and Korean titles are read upright.
          style={/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(title) ? { textOrientation: 'mixed' } : undefined}
        >
          {title}
        </span>
      </div>
      {page && <div className="book3d-page">{page}</div>}
      {lining && <div className="book3d-lining">{lining}</div>}
      <div className="book3d-front">
        {showCover ? (
          <img
            src={coverUrl}
            alt={title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setFailedCover(coverUrl ?? null)}
          />
        ) : (
          <div
            className="w-full h-full flex flex-col justify-between p-3"
            style={{
              background: `linear-gradient(155deg, ${spineColor}, ${spineDark})`
            }}
          >
            <span className="w-6 h-px bg-[#f4f1ea]/30" />
            <span
              className="font-serif-editorial italic text-[14px] leading-tight text-[#f4f1ea]/90"
              style={dims && { fontSize: dims.bh / 12 }}
            >
              {title}
            </span>
          </div>
        )}
      </div>
    </div>
  );

  // Spine-out bookcase slot renders the EXACT same 3D book component rotated spine-forward!
  if (pose === 'spine') {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`book3d-shelf-slot ${pulled ? 'pulled' : ''}`}
        style={slotStyle ? { ...cssVars, ...slotStyle } : cssVars}
        aria-label={title}
        aria-pressed={pulled}
        title={title}
        {...slotProps}
      >
        {bookInner}
      </button>
    );
  }

  return (
    <div
      className={`book3d-scene ${interactive ? 'interactive' : ''} ${onClick ? 'cursor-pointer' : ''}`}
      onClick={onClick}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onClick();
              }
            }
          : undefined
      }
    >
      {bookInner}
      <div className="book3d-shadow" style={cssVars} />
    </div>
  );
};
