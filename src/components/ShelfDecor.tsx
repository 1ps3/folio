import React from 'react';

/** Sleek brass L-bookend standing flush against the end of a book row. */
export const BrassBookend: React.FC = () => (
  <div className="shelf-bookend" aria-hidden="true">
    <div className="shelf-bookend-v" />
    <div className="shelf-bookend-h" />
  </div>
);

/** Small archival bookshop Ex Libris card leaning quietly on open shelf space. */
export const LeaningPostcard: React.FC = () => (
  <div className="shelf-postcard" aria-hidden="true">
    <div className="shelf-postcard-art" />
    <div className="shelf-postcard-cap">Ex Libris</div>
  </div>
);

/** Matte stoneware pot with a trailing olive vine draping gently over the walnut plank edge. */
export const TrailingPlant: React.FC<{ idSuffix: string }> = ({ idSuffix }) => {
  const gradId = `folio-pot-${idSuffix}`;
  return (
    <div className="shelf-plant-wrap" aria-hidden="true">
      <svg className="shelf-plant-svg" viewBox="0 0 76 102" fill="none">
        <ellipse cx="32" cy="36" rx="10" ry="6" transform="rotate(-24 32 36)" fill="#4c6449" />
        <ellipse cx="48" cy="34" rx="9" ry="5.5" transform="rotate(20 48 34)" fill="#5c7758" />
        <ellipse cx="40" cy="29" rx="8" ry="5" transform="rotate(-6 40 29)" fill="#6a8564" />
        <path d="M23 42 H57 L52 72 H28 Z" fill={`url(#${gradId})`} stroke="rgba(244,241,234,0.14)" strokeWidth="1" />
        <rect x="21" y="39" width="38" height="5" rx="2" fill="#463e36" />
        <path
          d="M47 44 C56 54, 58 68, 53 84 C51 90, 48 94, 46 98"
          stroke="#3f543d"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <ellipse cx="56" cy="59" rx="6" ry="3.8" transform="rotate(28 56 59)" fill="#587253" />
        <ellipse cx="52" cy="75" rx="6.5" ry="4" transform="rotate(-18 52 75)" fill="#637e5d" />
        <ellipse cx="54" cy="87" rx="5.5" ry="3.5" transform="rotate(24 54 87)" fill="#4e684b" />
        <ellipse cx="45" cy="95" rx="5" ry="3.2" transform="rotate(-28 45 95)" fill="#5f7a5a" />
        <defs>
          <linearGradient id={gradId} x1="23" y1="42" x2="57" y2="72" gradientUnits="userSpaceOnUse">
            <stop stopColor="#534940" />
            <stop offset="1" stopColor="#2e2823" />
          </linearGradient>
        </defs>
      </svg>
    </div>
  );
};

/** Warm flickering amber glass candle resting on a small horizontal side stack. */
export const CandleSideStack: React.FC<{ idSuffix: string }> = ({ idSuffix }) => {
  const gradId = `folio-amber-${idSuffix}`;
  return (
    <div className="shelf-candle-wrap" aria-hidden="true">
      <div className="shelf-candle-glow" />
      <svg width="26" height="32" viewBox="0 0 26 32" fill="none" style={{ marginBottom: '-1px' }}>
        <path d="M13 2 C15 6, 15.5 8.5, 13 10.5 C10.5 8.5, 11 6, 13 2 Z" fill="#ffd485" />
        <path d="M13 5 C14 7, 14 8.5, 13 9.5 C12 8.5, 12 7, 13 5 Z" fill="#fff6d6" />
        <rect
          x="4"
          y="12"
          width="18"
          height="20"
          rx="2.5"
          fill={`url(#${gradId})`}
          stroke="rgba(255,214,150,0.28)"
          strokeWidth="1"
        />
        <rect x="6" y="16" width="14" height="14" rx="1" fill="rgba(255,190,105,0.22)" />
        <defs>
          <linearGradient id={gradId} x1="4" y1="12" x2="22" y2="32" gradientUnits="userSpaceOnUse">
            <stop stopColor="#7c4b22" stopOpacity="0.88" />
            <stop offset="1" stopColor="#3a200d" stopOpacity="0.95" />
          </linearGradient>
        </defs>
      </svg>
      <div className="shelf-flat-stack">
        <div className="shelf-flat-book" style={{ width: '74px', ['--fc' as string]: '#4e3932' }} />
        <div className="shelf-flat-book" style={{ width: '90px', ['--fc' as string]: '#2b3d4a' }} />
      </div>
    </div>
  );
};
