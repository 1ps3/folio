import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, BookOpen, X } from '@phosphor-icons/react';
import { api } from '../api';
import { useDialogFocus } from '../dialog';
import { canLookInside, isFetchable, languageName } from '../editions';
import { playBookOpen } from '../foley';
import { errorText, sizeLabel } from '../format';
import { prefersReducedMotion } from '../motion';
import type { BookPeek as Look, SearchResult, WantedBook } from '../types';
import { Book3D } from './Book3D';
import { PAPER, TextBlock, languageTag } from './BookText';
import { ResultActions } from './ResultActions';
import type { Desk } from './ResultActions';

/** A copy of a book. One saved on the TBR list has lost what the search said about it. */
export type Version = WantedBook & Partial<SearchResult>;

interface BookPeekProps {
  /** The best copy first. */
  versions: Version[];
  /** The element around the book on the page that is being picked up. */
  origin: HTMLElement | null;
  desk: Desk;
  onClose: () => void;
  /** Suspends Escape handling while a higher modal (Command Palette, Timer, or Reader) is open. */
  suspended?: boolean;
}

/** How long the book takes to travel back (.peek-book in index.css). */
const TRAVEL_MS = 360;

// ── Where the book is ──

interface Spot {
  x: number;
  y: number;
  scale: number;
}

function readSafeAreaInsets(): { top: number; bottom: number } {
  if (typeof document === 'undefined' || !document.body) return { top: 0, bottom: 0 };
  const probe = document.createElement('div');
  probe.style.cssText =
    'position:fixed;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px);';
  document.body.appendChild(probe);
  const cs = window.getComputedStyle(probe);
  const top = Number.parseFloat(cs.paddingTop) || 0;
  const bottom = Number.parseFloat(cs.paddingBottom) || 0;
  probe.remove();
  return { top, bottom };
}

/** The book is laid out as large as it lies open, and is scaled down everywhere else. */
function measure() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const phone = vw < 768;
  const safe = readSafeAreaInsets();
  const insetTop = safe.top;
  const insetBottom = safe.bottom;
  const top = Math.max(58, Math.round(insetTop + 54));
  const bottom = Math.max(phone ? 104 : 108, Math.round(insetBottom + 80));
  const room = Math.max(200, vh - top - bottom);
  const widest = phone ? Math.min(vw - 32, 460) : Math.min(430, (vw - 112) / 2);
  const h = Math.round(Math.min(room, widest * 1.5));
  const w = Math.round(Math.max(h / 1.5, Math.min(widest, 260)));

  const heldHeight = phone ? Math.max(110, Math.min(206, vh * 0.23)) : Math.min(340, room);
  const scale = heldHeight / h;
  const total = Math.min(880, vw - 80);
  const column = 250;
  const open: Spot = {
    x: Math.round(phone ? (vw - w) / 2 : vw / 2),
    y: Math.round(top + (room - h) / 2),
    scale: 1
  };
  const held: Spot = {
    x: phone ? (vw - w * scale) / 2 : (vw - total) / 2 + (column - w * scale) / 2,
    y: phone ? top : (vh - heldHeight) / 2 - 8,
    scale
  };
  const details = phone
    ? { left: 0, right: 0, top: top + heldHeight + 14, bottom: 0 }
    : { left: (vw - total) / 2 + column + 44, width: total - column - 44, top: 24, bottom: 24 };
  return { w, h, phone, open, held, details };
}

/** Where the book stands on the page; null when it is no longer there or not on screen. */
function spotOf(origin: HTMLElement | null, width: number): Spot | null {
  const book = origin?.querySelector<HTMLElement>('.book3d');
  const scene = book?.parentElement;
  if (!book || !scene || !book.isConnected) return null;
  // The scene stands still, while the book in it is tilted and may be lifted by the pointer.
  const box = scene.getBoundingClientRect();
  if (box.bottom < 0 || box.top > window.innerHeight) return null;
  return { x: box.left + book.offsetLeft, y: box.top + book.offsetTop, scale: book.offsetWidth / width };
}

const about = (version: Version) =>
  [version.format, languageName(version.language ?? ''), version.year].filter(Boolean).join(' · ');

// ── The pages ──

const Pages: React.FC<{ version: Version; look: Look | null; problem: string }> = ({ version, look, problem }) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [hasMoreBelow, setHasMoreBelow] = useState(false);

  const updateScrollFade = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const canScroll = el.scrollHeight > el.clientHeight + 2;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
    setHasMoreBelow(canScroll && !atBottom);
  }, []);

  useEffect(() => {
    updateScrollFade();
    const raf = window.requestAnimationFrame(updateScrollFade);
    const el = scrollRef.current;
    const inner = contentRef.current;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateScrollFade) : null;
    if (el) ro?.observe(el);
    if (inner) ro?.observe(inner);
    window.addEventListener('resize', updateScrollFade);
    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', updateScrollFade);
    };
  }, [updateScrollFade, look, problem]);

  return (
    <div style={PAPER} className="relative h-full">
      <div
        ref={scrollRef}
        onScroll={updateScrollFade}
        className="h-full overflow-y-auto overscroll-contain no-scrollbar"
      >
        <div ref={contentRef} className="px-6 sm:px-8 pt-5 pb-8">
          <div className="flex justify-between gap-3 pb-2 mb-6 border-b border-dashed border-[var(--r-rule)] font-mono-editorial tabular-nums text-[10.5px] text-[var(--r-muted)]">
            <span className="truncate">{version.sourceName}</span>
            {look && look.size > 0 && <span className="shrink-0">{sizeLabel(look.size)}</span>}
          </div>
          {problem ? (
            <p
              role="alert"
              className="m-0 py-10 text-center font-serif-editorial italic text-[15px] leading-relaxed text-[var(--r-muted)]"
            >
              {problem}
            </p>
          ) : !look ? (
            <div role="status" aria-label="Turning to the first page" className="flex flex-col gap-3 pt-2 motion-safe:animate-pulse">
              <div className="h-4 w-1/3 mx-auto mb-4 rounded bg-[var(--r-rule)]" />
              {[100, 96, 99, 92, 97, 64, 98, 95, 40].map((width, i) => (
                <div key={i} className="h-2.5 rounded bg-[var(--r-rule)]" style={{ width: `${width}%` }} />
              ))}
            </div>
          ) : look.blocks.length === 0 ? (
            <p className="m-0 py-10 text-center font-serif-editorial italic text-[15px] text-[var(--r-muted)]">
              The first pages of this copy hold no text.
            </p>
          ) : (
            <article
              lang={languageTag(look.language)}
              className="book-prose font-serif-editorial text-[15.5px] leading-[1.6] text-[var(--r-text)] break-words"
            >
              {look.blocks.map((block, i) => (
                <TextBlock key={i} block={block} index={i} />
              ))}
              <p className="mt-8 mb-0 pt-4 border-t border-dashed border-[var(--r-rule)] text-center font-mono-editorial text-[10.5px] text-[var(--r-muted)]">
                The preview ends here
              </p>
            </article>
          )}
        </div>
      </div>
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-0 bottom-0 h-10 transition-opacity duration-200 ${
          hasMoreBelow ? 'opacity-100' : 'opacity-0'
        }`}
        style={{
          background: 'linear-gradient(to bottom, rgba(243, 239, 232, 0), rgba(243, 239, 232, 0.94) 82%, #f3efe8)'
        }}
      />
    </div>
  );
};

/** The inside of the cover, with a bookplate. Only a wide screen has room for it. */
const Lining: React.FC<{ version: Version; look: Look | null }> = ({ version, look }) => {
  const language = (look?.language || version.language || '').split('-')[0].toLowerCase();
  const rows = [
    ['From', version.sourceName],
    ['Language', languageName(language)],
    ['Publisher', look?.publisher ?? ''],
    ['Size', look && look.size > 0 ? sizeLabel(look.size) : '']
  ].filter(([, value]) => value);
  return (
    <div className="h-full grid place-items-center p-8">
      <div className="w-full max-w-[250px] bg-[#f3efe8] text-[#171614] px-5 py-5 text-center shadow-lg outline outline-1 -outline-offset-[7px] outline-[#171614]/20">
        <div className="font-mono-editorial text-[10px] tracking-[0.14em] uppercase text-[#a8385f]">Ex libris</div>
        <div className="font-serif-editorial italic text-[19px] leading-tight mt-2 line-clamp-4">{version.title}</div>
        <div className="text-[11.5px] text-[#6f6a62] mt-1 line-clamp-2">{version.author}</div>
        <dl className="m-0 mt-4 pt-3 border-t border-dashed border-[#171614]/20 flex flex-col gap-1 font-mono-editorial tabular-nums text-[10.5px]">
          {rows.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-3">
              <dt className="text-[#6f6a62] shrink-0">{label}</dt>
              <dd className="m-0 truncate">{value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
};

// ── The popup ──

/**
 * A book picked up from the search results. It leaves its place on the page and
 * comes to hand, with what it is about and the copies there are of it. Choosing
 * a copy opens the cover onto that copy's first pages; nothing is fetched for
 * keeps until someone asks for it.
 */
export const BookPeek: React.FC<BookPeekProps> = ({
  versions,
  origin,
  desk,
  onClose,
  suspended = false
}) => {
  const [stage, setStage] = useState<'page' | 'held' | 'open' | 'back'>('page');
  const [chosen, setChosen] = useState<Version>(versions[0]);
  const [looks, setLooks] = useState<Record<string, Look>>({});
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [found, setFound] = useState('');
  const [place, setPlace] = useState(measure);
  const [home, setHome] = useState<Spot | null>(() => spotOf(origin, measure().w));
  const dialogRef = useRef<HTMLDivElement>(null);
  const best = versions[0];
  const open = stage === 'open';

  useDialogFocus(dialogRef);

  // The book cannot be in two places: while it is held, its place on the page is empty.
  useLayoutEffect(() => {
    if (!origin) return;
    origin.style.visibility = 'hidden';
    return () => {
      origin.style.visibility = '';
    };
  }, [origin]);

  // Drawn once in its old place, then sent on its way.
  useEffect(() => {
    if (prefersReducedMotion()) {
      setStage((now) => (now === 'page' ? 'held' : now));
      return;
    }
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setStage((now) => (now === 'page' ? 'held' : now)));
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    const onResize = () => setPlace(measure());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const leaving = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(leaving.current);
      leaving.current = undefined;
    },
    []
  );
  const putBack = useCallback(() => {
    if (leaving.current !== undefined) return;
    // The page may have scrolled or changed underneath.
    setHome(spotOf(origin, measure().w));
    setStage('back');
    leaving.current = window.setTimeout(onClose, prefersReducedMotion() ? 0 : TRAVEL_MS);
  }, [origin, onClose]);

  // Keys are taken before the page underneath sees them, unless a higher modal is active.
  const keyStateRef = useRef({ open, putBack, suspended });
  keyStateRef.current = { open, putBack, suspended };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (keyStateRef.current.suspended || e.key !== 'Escape') return;
      e.stopPropagation();
      if (keyStateRef.current.open) setStage('held');
      else keyStateRef.current.putBack();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  // ── What it is about ──

  const summary =
    versions.find((version) => version.summary)?.summary ||
    found ||
    Object.values(looks).find((look) => look.description)?.description ||
    '';
  const work = versions.find((version) => version.sourceKind === 'openlibrary')?.id.replace(/^[^:]*:/, '');
  const describe = Boolean(work) && !versions.some((version) => version.summary);
  useEffect(() => {
    if (!describe || !work || desk.offline) return;
    let gone = false;
    api.about(work).then(
      (text) => {
        if (!gone) setFound(text);
      },
      () => {
        // Without an answer the book simply has no description.
      }
    );
    return () => {
      gone = true;
    };
  }, [describe, work, desk.offline]);

  const lookInside = (version: Version) => {
    if (desk.offline) return;
    playBookOpen();
    setChosen(version);
    setStage('open');
    const key = version.downloadUrl;
    if (looks[key]) return;
    setProblems((prev) => ({ ...prev, [key]: '' }));
    api.peek(version).then(
      (look) => setLooks((prev) => ({ ...prev, [key]: look })),
      (err) => setProblems((prev) => ({ ...prev, [key]: errorText(err, 'This copy could not be opened.') }))
    );
  };

  const { w, h, phone } = place;
  const spot = open ? place.open : stage === 'held' ? place.held : (home ?? place.held);
  const away = stage === 'page' || stage === 'back';
  const look = looks[chosen.downloadUrl] ?? null;
  const copies = versions.filter(isFetchable).length;
  const bookStyle = {
    width: w,
    height: h,
    transform: `translate(${spot.x}px, ${spot.y}px) scale(${spot.scale})`,
    '--peek-depth': `${w * 10}px`
  } as React.CSSProperties;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={best.title}
      tabIndex={-1}
      // Clipped rather than hidden: hidden overflow can still be scrolled, by moving the keyboard to a button for one.
      className="fixed inset-0 z-50 overflow-clip focus:outline-none"
    >
      <div
        onMouseDown={() => (open ? setStage('held') : putBack())}
        className={`peek-fade absolute inset-0 bg-black/75 backdrop-blur-sm ${away ? 'opacity-0' : ''}`}
      >
        <div className="absolute inset-0 md:inset-4 md:rounded-[32px] bg-[#0f0e0d]/96 md:border md:border-[#f4f1ea]/12 md:shadow-2xl" />
      </div>

      {/* What the book is, and the copies there are of it */}
      <div
        style={place.details}
        inert={stage !== 'held'}
        className={`peek-fade absolute flex pointer-events-none ${phone ? 'items-start' : 'items-center'} ${
          stage === 'held' ? '' : 'opacity-0 translate-y-3'
        }`}
      >
        <div className="pointer-events-auto w-full max-h-full overflow-y-auto overscroll-contain no-scrollbar px-5 md:px-0 pb-[calc(2rem+env(safe-area-inset-bottom,0px))] md:py-16 text-center md:text-left">
          <h2 className="font-serif-editorial italic font-normal text-[25px] md:text-[32px] leading-[1.12] text-[#f4f1ea] m-0">
            {best.title}
          </h2>
          <div className="text-[13px] text-[#968f84] mt-1.5">
            {[best.author, versions.find((version) => version.year)?.year].filter(Boolean).join(' · ')}
          </div>
          {summary && (
            <p className="text-[13.5px] leading-[1.6] text-[#c9c4ba] m-0 mt-3.5 text-left line-clamp-6 md:line-clamp-8">
              {summary}
            </p>
          )}

          <div className="mt-5 text-left">
            <div className="font-mono-editorial text-[10.5px] tracking-[0.12em] uppercase text-[#968f84] pb-2">
              {copies > 1
                ? `${copies} copies · preview or fetch any copy`
                : copies === 1
                  ? 'Preview or fetch this copy'
                  : 'No file found'}
            </div>
            <ul className="list-none m-0 p-0 border-t border-[#f4f1ea]/10">
              {versions.map((version, i) => {
                const text = (
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[14px] font-medium text-[#f4f1ea]">{version.sourceName}</span>
                      {i === 0 && copies > 1 && (
                        <span className="font-mono-editorial text-[10px] text-[#86efac] whitespace-nowrap">Best copy</span>
                      )}
                    </div>
                    <div className="font-mono-editorial text-[11px] text-[#968f84] mt-0.5">{about(version)}</div>
                    {version.note && <div className="text-[12px] text-[#968f84] mt-0.5">{version.note}</div>}
                  </div>
                );
                const previewable = canLookInside(version);
                const fetchable = isFetchable(version);
                return (
                  <li key={version.id} className="border-b border-[#f4f1ea]/10">
                    <div className="flex items-center justify-between gap-x-3 gap-y-2 flex-wrap py-3">
                      {text}
                      {(previewable || fetchable || versions.length > 1) && (
                        <div className="shrink-0 flex items-center gap-2 flex-wrap">
                          {previewable && (
                            <button
                              type="button"
                              disabled={Boolean(desk.offline)}
                              onClick={() => lookInside(version)}
                              aria-label={`Look inside ${version.sourceName} copy`}
                              title={
                                desk.offline
                                  ? 'Preview requires a connection to your Folio server'
                                  : `Look inside ${version.sourceName} copy`
                              }
                              className="touch-target inline-flex items-center gap-1.5 min-h-11 md:min-h-8 px-3 md:px-2.5 py-1.5 rounded-md bg-[#e2729b]/10 hover:bg-[#e2729b]/18 border border-[#e2729b]/35 hover:border-[#e2729b] font-mono-editorial text-[11px] text-[#e99ab5] hover:text-[#f4f1ea] whitespace-nowrap cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                            >
                              <BookOpen size={15} aria-hidden="true" /> Look inside
                            </button>
                          )}
                          <ResultActions
                            item={version}
                            desk={desk}
                            look="compact"
                            align="start"
                            fetchAriaLabel={
                              fetchable
                                ? `Fetch ${version.sourceName} copy`
                                : `Add ${version.sourceName} record to shelf`
                            }
                          />
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>

          <div className="mt-5 flex justify-center md:justify-start">
            <ResultActions
              item={best}
              desk={desk}
              look="buttons"
              align={phone ? 'center' : 'start'}
              getLabel={copies > 1 ? 'Get the best copy' : undefined}
            />
          </div>
        </div>
      </div>

      <div className={`peek-book ${open ? 'opened' : ''} ${stage === 'back' && !home ? 'opacity-0' : ''}`} style={bookStyle}>
        <Book3D
          title={best.title}
          author={best.author}
          coverUrl={api.searchCoverSrc(best.coverUrl || versions.find((version) => version.coverUrl)?.coverUrl || '')}
          spineColor={best.spineColor || undefined}
          spineDark={best.spineDark || undefined}
          dims={{ bw: w, bh: h, bd: Math.round((h / 168) * 20) }}
          pose="angled"
          interactive={false}
          open={open}
          lining={<Lining version={chosen} look={look} />}
          page={<Pages key={chosen.id} version={chosen} look={look} problem={problems[chosen.downloadUrl] ?? ''} />}
        />
      </div>

      {/* Below the open book — concentric floating control pill (22px inner pills + 8px padding = 30px outer radius) */}
      <div
        inert={!open}
        className={`peek-fade absolute inset-x-0 bottom-0 flex justify-center px-3.5 pt-2 pb-[calc(0.875rem+env(safe-area-inset-bottom,0px))] md:px-7 md:pb-7 pointer-events-none ${
          open ? '' : 'opacity-0 translate-y-3'
        }`}
      >
        <div className="pointer-events-auto w-full md:w-auto max-w-[540px] flex items-center justify-between md:justify-center gap-2.5 md:gap-4 p-2 rounded-[30px] bg-[#1a1917]/92 backdrop-blur-md border border-[#f4f1ea]/12 shadow-2xl">
          <button
            type="button"
            onClick={() => setStage('held')}
            className="h-11 inline-flex items-center gap-2 rounded-full bg-transparent hover:bg-[#f4f1ea]/[0.07] border border-transparent hover:border-[#f4f1ea]/10 px-3.5 text-[13px] text-[#c9c4ba] hover:text-[#f4f1ea] whitespace-nowrap cursor-pointer transition-colors"
          >
            <ArrowLeft size={15} />
            <span className="max-[359px]:sr-only">{versions.length > 1 ? 'Other copies' : 'Close the book'}</span>
          </button>
          <ResultActions key={chosen.id} item={chosen} desk={desk} look="buttons" />
        </div>
      </div>

      {/* Concentric circular close button: 20px radius + 12px corner inset = 32px modal corner radius on desktop */}
      <button
        type="button"
        onClick={putBack}
        aria-label="Put the book back"
        className={`touch-target-sq peek-fade absolute top-[calc(0.875rem+env(safe-area-inset-top,0px))] right-[max(0.875rem,env(safe-area-inset-right,0px))] md:top-7 md:right-7 w-11 h-11 md:w-10 md:h-10 grid place-items-center rounded-full bg-[#1e1d1b]/85 hover:bg-[#262421] backdrop-blur-md border border-[#f4f1ea]/12 text-[#c9c4ba] hover:text-[#f4f1ea] shadow-lg cursor-pointer transition-colors ${
          away ? 'opacity-0' : ''
        }`}
      >
        <X size={18} />
      </button>
    </div>
  );
};
