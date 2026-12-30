import React, { useState } from 'react';
import { binding, CLOTHS, isStandInJacket } from '../cover';

export interface Book3DProps {
  title: string;
  author?: string;
  bookId?: string;
  display?: 'spine' | 'face';
  narrow?: boolean;
  coverUrl?: string;
  spineColor?: string;
  spineDark?: string;
  pages?: number;
  size?: 'hero' | 'md' | 'sm' | 'xs' | 'shelf';
  pose?: 'hero' | 'angled' | 'turned' | 'spine' | 'resting';
  pulled?: boolean;
  /** Subtle organic lean in degrees (negative leans left, positive leans right). */
  tilt?: number;
  /** Optional subtle 3D cover yaw in degrees for angled cover grids and strips. */
  yaw?: number;
  interactive?: boolean;
  onClick?: () => void;
  /** Spine pose only: extra attributes and a ref for the slot's own button (the shelf's drag handling). */
  slotProps?: React.ComponentPropsWithRef<'button'> & { [data: `data-${string}`]: string };
  /** Spine pose only: extra inline style for the slot's own button. */
  slotStyle?: React.CSSProperties;
  /** Spine pose only: optional bottom silk ribbon bookmark (for Currently Reading books). */
  ribbonTone?: 'rose' | 'gold' | null;
  /** Spine pose only: renders a faint dashed ghost spine + due-date slip when lent out. */
  lentTo?: string;
  lentAt?: string;
  /** Spine pose only: subtle roulette highlight during "Pull one for me". */
  rouletteLit?: boolean;
  /** Exact measurements in pixels, in place of the ones that belong to a size. */
  dims?: { bw: number; bh: number; bd: number };
  /** The cover lies open on its hinge, with `lining` on its inside and `page` as the first page. */
  open?: boolean;
  lining?: React.ReactNode;
  page?: React.ReactNode;
  /** Accessible label for interactive wrappers (spine slot or clickable non-spine book). */
  ariaLabel?: string;
  /** True when adjacent visible text already names the book, so cover art stays decorative (`alt=""`). */
  decorative?: boolean;
}

export function getBook3DDimensions(size: Book3DProps['size'], pages = 320, narrow = false) {
  const thicknessScale = Math.max(0.78, Math.min(1.38, pages / 420));
  switch (size) {
    case 'hero':
      return { bw: 184, bh: 276, bd: Math.round(28 * thicknessScale), fs: 11 };
    case 'md':
      return { bw: 162, bh: 243, bd: Math.round(26 * thicknessScale), fs: 10.5 };
    case 'sm':
      return { bw: 112, bh: 168, bd: Math.round(22 * thicknessScale), fs: 8.5 };
    case 'xs':
      return { bw: 86, bh: 129, bd: Math.round(17 * thicknessScale), fs: 7.2 };
    case 'shelf': {
      const p = Math.max(0, Math.min(1, (pages - 80) / 1120));
      const scale = narrow ? 0.88 : 1;
      const bh = Math.round((172 + 24 * p) * scale);
      const bw = Math.round(bh * 2 / 3);
      const bd = Math.round((24 + 20 * p) * scale);
      return { bw, bh, bd, fs: narrow ? 10 : 11 };
    }
    default:
      return { bw: 112, bh: 168, bd: 22, fs: 8.5 };
  }
}

export const Book3D: React.FC<Book3DProps> = ({
  title,
  coverUrl,
  author,
  bookId,
  narrow = false,
  display = 'spine',
  spineColor = CLOTHS[0].cloth[0],
  spineDark = CLOTHS[0].cloth[1],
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
  ribbonTone = null,
  lentTo = '',
  lentAt = '',
  rouletteLit = false,
  dims,
  open = false,
  lining,
  page,
  ariaLabel,
  decorative = false
}) => {
  const [cloth, shade] = binding(spineColor, spineDark);
  const { bw, bh, bd, fs } = dims ? { ...dims, fs: dims.bh / 20 } : getBook3DDimensions(size, pages, narrow);
  const compact = size === 'sm' || size === 'xs';

  // A cover that fails to load is replaced by the plain cloth binding below,
  // the same one a book without cover art gets.
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const stock = bookId && isStandInJacket(bookId, title, coverUrl);
  const showCover = Boolean(coverUrl) && !stock && failedCover !== coverUrl;

  const tiltLift =
    pose === 'spine' && tilt ? Number(((bd / 2) * Math.sin((Math.abs(tilt) * Math.PI) / 180)).toFixed(2)) : 0;

  const cssVars = {
    '--bw': `${bw}px`,
    '--bh': `${bh}px`,
    '--bd': `${bd}px`,
    '--spine-col': cloth,
    '--spine-dark': shade,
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
      <div className="book3d-fore-edge" />
      <div className="book3d-spine">
        <span
          className="book3d-spine-text"
          aria-hidden={pose !== 'spine' ? 'true' : undefined}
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
            alt={decorative || pose === 'spine' || Boolean(onClick && ariaLabel) ? '' : title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setFailedCover(coverUrl ?? null)}
          />
        ) : (
          <div
            className="book3d-cloth"
            aria-hidden={decorative || pose === 'spine' || Boolean(onClick) ? 'true' : undefined}
          >
            <span className="cloth-title">{title}</span>
            {author && <span className="cloth-author">{author}</span>}
            <i aria-hidden="true" />
          </div>
        )}
      </div>
    </div>
  );

  // Spine-out bookcase slot renders the EXACT same 3D book component rotated spine-forward!
  if (pose === 'spine') {
    const isLent = Boolean(lentTo.trim());
    const formattedLentDate = (() => {
      if (!lentAt) return '';
      const m = lentAt.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (!m) return lentAt.slice(0, 10);
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const mo = months[Number(m[2]) - 1];
      return mo ? `${Number(m[3])} ${mo}` : lentAt;
    })();
    const slotClass = [
      'book3d-shelf-slot',
      display === 'face' && !isLent ? 'face-out' : '',
      pulled ? 'pulled' : '',
      isLent ? 'lent' : '',
      rouletteLit ? 'roulette-lit' : ''
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <button
        type="button"
        onClick={onClick}
        className={slotClass}
        style={slotStyle ? { ...cssVars, ...slotStyle } : cssVars}
        aria-label={ariaLabel ?? (isLent ? `${title} (lent to ${lentTo})` : title)}
        aria-pressed={pulled}
        title={isLent ? `${title} — lent to ${lentTo}${formattedLentDate ? ` (${formattedLentDate})` : ''}` : title}
        {...slotProps}
      >
        {isLent ? (
          <div className="shelf-ghost-spine">
            <span
              className="shelf-ghost-title"
              style={/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(title) ? { textOrientation: 'mixed' } : undefined}
            >
              {title}
            </span>
            <div className="shelf-due-slip">
              <div className="shelf-due-slip-tag">LENT OUT</div>
              <div className="shelf-due-slip-who">{lentTo}</div>
              {formattedLentDate && <div>{formattedLentDate}</div>}
            </div>
          </div>
        ) : (
          <>
            {bookInner}
            {ribbonTone && <span className="shelf-ribbon-hang" aria-hidden="true" />}
          </>
        )}
      </button>
    );
  }

  if (onClick) {
    return (
      <button
        type="button"
        className={`book3d-scene ${interactive ? 'interactive' : ''} cursor-pointer`}
        onClick={onClick}
        aria-label={ariaLabel ?? title}
      >
        {bookInner}
        <div className="book3d-shadow" style={cssVars} />
      </button>
    );
  }

  return (
    <div className={`book3d-scene ${interactive ? 'interactive' : ''}`}>
      {bookInner}
      <div className="book3d-shadow" style={cssVars} />
    </div>
  );
};
