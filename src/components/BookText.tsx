import React from 'react';
import type { PreviewChapter } from '../types';

/** The colours of a paper page. BookText reads them from these variables; the reader has a dark set as well. */
export const PAPER = {
  '--r-page': '#f3efe8', '--r-ink': '#171614', '--r-text': '#2b2824', '--r-muted': '#6f6a62', '--r-accent': '#a8385f',
  '--r-rule': 'rgba(23, 22, 20, 0.18)', '--r-chip': '#e8e2d7', '--r-chip-hover': '#ddd5c7', colorScheme: 'light'
} as React.CSSProperties;


/** The language a book declares, when it looks like a real language tag. It sets hyphenation and the reading voice. */
export const languageTag = (value: string) => (/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(value) ? value : undefined);

/** The text with its italics. Inside text that is italic already they stand upright, as in print. */
function inked({ text, italic }: PreviewChapter['blocks'][number], alreadyItalic = false): React.ReactNode {
  if (!italic) return text;
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const [from, to] of italic) {
    parts.push(text.slice(at, from), <em key={from} className={alreadyItalic ? 'not-italic' : 'italic'}>{text.slice(from, to)}</em>);
    at = to;
  }
  return [...parts, text.slice(at)];
}

/** One paragraph, heading, quotation or pause of a book. */
export function TextBlock({ block, index }: { block: PreviewChapter['blocks'][number]; index: number }) {
  switch (block.type) {
    case 'heading':
      return (
        <h4 data-block={index} className="font-serif-editorial italic font-normal text-[1.33em] leading-snug text-[var(--r-ink)] text-center mt-9 first:mt-0 mb-5 whitespace-pre-wrap">
          {inked(block, true)}
        </h4>
      );
    case 'quote':
      return (
        <blockquote data-block={index} className="my-4 ml-1 pl-4 border-l border-[var(--r-rule)] italic whitespace-pre-wrap">
          {inked(block, true)}
        </blockquote>
      );
    case 'break':
      return <hr data-block={index} className="w-12 mx-auto my-7 border-0 border-t border-[var(--r-rule)]" />;
    default:
      return <p data-block={index} className="m-0 mb-[0.85em] whitespace-pre-wrap">{inked(block)}</p>;
  }
}
