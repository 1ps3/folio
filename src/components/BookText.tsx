import React from 'react';
import type { PreviewChapter } from '../types';

/** The colours of a paper page. BookText reads them from these variables; the reader has dark and sepia sets as well. */
export const PAPER = {
  '--r-page': '#f3efe8', '--r-ink': '#171614', '--r-text': '#2b2824', '--r-muted': '#6f6a62', '--r-accent': '#a8385f',
  '--r-brass': '#7a5b28', '--r-brass-deep': '#5d4520',
  '--r-rule': 'rgba(23, 22, 20, 0.16)', '--r-chip': '#e8e2d7', '--r-chip-hover': '#ddd5c7', colorScheme: 'light'
} as React.CSSProperties;

export const SEPIA = {
  '--r-page': '#ece2cf', '--r-ink': '#1d1711', '--r-text': '#332a20', '--r-muted': '#695c4d', '--r-accent': '#a8385f',
  '--r-brass': '#6e5122', '--r-brass-deep': '#533d1a',
  '--r-rule': 'rgba(45, 34, 22, 0.16)', '--r-chip': '#e1d5be', '--r-chip-hover': '#d6c7ac', colorScheme: 'light'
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
export function TextBlock({
  block,
  index,
  indented = false,
  justify = false
}: {
  block: PreviewChapter['blocks'][number];
  index: number;
  indented?: boolean;
  justify?: boolean;
}) {
  switch (block.type) {
    case 'heading':
      return (
        <h4 data-block={index} className="font-serif-editorial italic font-normal text-[1.36em] leading-snug text-[var(--r-ink)] text-center mt-10 first:mt-0 mb-5 whitespace-pre-wrap break-after-avoid">
          {inked(block, true)}
        </h4>
      );
    case 'quote':
      return (
        <blockquote
          data-block={index}
          className={`book-prose my-5 ml-1 pl-4 border-l-2 border-[var(--r-rule)] italic whitespace-pre-wrap opacity-90${
            justify ? ' text-justify' : ''
          }`}
        >
          {inked(block, true)}
        </blockquote>
      );
    case 'break':
      return <hr data-block={index} className="w-12 mx-auto my-8 border-0 border-t border-[var(--r-rule)]" />;
    default:
      return (
        <p
          data-block={index}
          className={`book-prose m-0 whitespace-pre-wrap ${
            indented ? 'mb-[0.32em] indent-[1.65em]' : 'mb-[0.9em]'
          }${justify ? ' text-justify' : ''}`}
        >
          {inked(block)}
        </p>
      );
  }
}
