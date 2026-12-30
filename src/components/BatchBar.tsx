import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PaperPlaneTilt, Trash } from '@phosphor-icons/react';
import { useArmedConfirm } from '../motion';
import type { Book, Shelf } from '../types';
import { FolioSelect, type FolioSelectOption } from './FolioSelect';

type Steps = (at: number) => void;

interface BatchBarProps {
  /** The books chosen so far. */
  books: Book[];
  /** How many books could be chosen. */
  shown: number;
  shelves: Shelf[];
  offline?: boolean;
  /** Chooses everything on show, or nothing when everything already is. */
  onAll: () => void;
  onSend: (books: Book[], onStep: Steps) => Promise<string[]>;
  onMove: (books: Book[], shelfId: string, onStep: Steps) => Promise<string[]>;
  onRemove: (books: Book[], onStep: Steps) => Promise<string[]>;
  /** Called with the ids of the books it did not work for. */
  onFinished: (left: string[]) => void;
}

const button =
  'touch-target inline-flex items-center justify-center gap-1.5 min-h-11 md:min-h-10 h-11 md:h-10 px-2.5 sm:px-3 min-w-0 rounded-lg border text-[12.5px] whitespace-nowrap cursor-pointer disabled:opacity-40 disabled:cursor-default transition-colors';

/** What can be done to several chosen books at once. It floats above the phone's bottom bar. */
export const BatchBar: React.FC<BatchBarProps> = ({
  books,
  shown,
  shelves,
  offline = false,
  onAll,
  onSend,
  onMove,
  onRemove,
  onFinished
}) => {
  const [doing, setDoing] = useState('');
  const {
    armed: confirming,
    arm: armConfirm,
    disarm: disarmConfirm,
    containerRef: removeRef
  } = useArmedConfirm<HTMLButtonElement>(4500);
  const busyRef = useRef(false);
  const none = books.length === 0;
  const busy = doing !== '';

  // The question was about the books chosen then.
  const chosenIds = books.map((b) => b.id).join(' ');
  useEffect(() => {
    disarmConfirm();
  }, [chosenIds, offline, disarmConfirm]);

  const shelfOptions = useMemo<FolioSelectOption[]>(
    () =>
      shelves.map((s) => ({
        value: s.id,
        label: s.name,
        dot: s.color || undefined
      })),
    [shelves]
  );

  const run = async (verb: string, act: (onStep: Steps) => Promise<string[]>) => {
    if (busyRef.current || busy || offline) return;
    busyRef.current = true;
    disarmConfirm();
    setDoing(`${verb}…`);
    let left: string[] | null = null;
    try {
      left = await act((at) => setDoing(books.length > 1 ? `${verb} ${at} of ${books.length}…` : `${verb}…`));
    } finally {
      busyRef.current = false;
      setDoing('');
    }
    if (left !== null) onFinished(left);
  };

  return (
    <>
      {/* Room for the bar, so that it never covers the last row for good. */}
      <div className="h-32 md:h-24" aria-hidden="true" />
      <div
        role="toolbar"
        aria-label="Selected books"
        className="batch-bar fixed z-[39] inset-x-3.5 bottom-[calc(74px+env(safe-area-inset-bottom,0px))] md:left-[calc(204px+2rem)] md:right-8 md:bottom-6 md:max-w-[860px] md:mx-auto flex items-center gap-2 flex-wrap bg-[#1e1d1b]/95 backdrop-blur-md border border-[#f4f1ea]/15 rounded-2xl shadow-2xl p-2"
      >
        <span aria-live="polite" className="text-[13px] text-[#f4f1ea] font-medium px-2.5 mr-auto">
          {doing ||
            (offline
              ? none
                ? 'Offline · actions paused'
                : `${books.length} selected · offline`
              : none
                ? 'Tap the books you want'
                : `${books.length} selected`)}
        </span>
        <button
          type="button"
          onClick={onAll}
          disabled={busy || shown === 0}
          className={`${button} bg-transparent hover:bg-[#f4f1ea]/[0.06] border-transparent text-[#c9c4ba] hover:text-[#f4f1ea]`}
        >
          {books.length === shown && !none ? 'Select none' : `Select all ${shown}`}
        </button>
        {/* On a phone the three actions share the second row, wrapping cleanly below 400px. */}
        <div className="flex items-center gap-2 basis-full sm:basis-auto min-w-0 flex-wrap sm:flex-nowrap">
          <button
            type="button"
            onClick={() => run('Sending', (onStep) => onSend(books, onStep))}
            disabled={none || busy || offline}
            title={offline ? 'Connect to the server to send to Kindle' : undefined}
            className={`${button} flex-1 sm:flex-none bg-[#a8385f] hover:bg-[#b63b66] border-transparent text-[#f4f1ea] font-medium`}
          >
            <PaperPlaneTilt size={14} className="shrink-0" /> To Kindle
          </button>
          <FolioSelect
            variant="compact"
            value=""
            onChange={(shelfId) => {
              if (shelfId) run('Moving', (onStep) => onMove(books, shelfId, onStep));
            }}
            disabled={none || busy || offline}
            placeholder="Move to shelf…"
            ariaLabel="Move the selected books to a shelf"
            className="flex-1 sm:flex-none"
            triggerClassName="w-full sm:w-[150px] min-h-11 md:min-h-10 md:h-10! px-2.5! text-[12.5px]!"
            menuMinWidth={200}
            options={shelfOptions}
          />
          <button
            ref={removeRef}
            type="button"
            onClick={() => (confirming ? run('Removing', (onStep) => onRemove(books, onStep)) : armConfirm())}
            disabled={none || busy || offline}
            title={
              offline
                ? 'Connect to the server to remove books'
                : 'Remove the selected books and their stored files from Folio'
            }
            className={`${button} flex-1 sm:flex-none bg-transparent hover:bg-[#f4f1ea]/[0.05] ${
              confirming ? 'border-[#f87171] text-[#f87171]' : 'border-[#f4f1ea]/15 text-[#c9c4ba]'
            }`}
          >
            <Trash size={14} className="shrink-0" /> {confirming ? 'Remove?' : 'Remove'}
          </button>
        </div>
      </div>
    </>
  );
};
