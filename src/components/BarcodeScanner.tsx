import React, { useEffect, useRef, useState } from 'react';
import { Camera } from '@phosphor-icons/react';
import { ReaderNotLoaded, findIsbn, findIsbnInPhoto, loadBarcodeReader, photoToCanvas } from '../barcode';
import type { BarcodeReader } from '../barcode';

interface BarcodeScannerProps {
  /** Called once, with a checked 13-digit ISBN. */
  onDetected: (isbn: string) => void;
  onClose: () => void;
}

/** Pause between two looks at the camera picture. */
const SCAN_INTERVAL_MS = 250;
/** How long another barcode has to stay in view before the hint about it appears. */
const HINT_AFTER_MS = 1000;
/** How long the hint stays once that barcode is out of view. */
const HINT_LINGER_MS = 3000;
/** One failed look can be a hiccup; this many in a row means the reader does not work here. */
const MAX_FAILED_LOOKS = 5;

const AIM = 'Point the camera at the barcode on the back cover.';
const NOT_ISBN = 'That barcode is not an ISBN. Look for the one that starts 978 or 979.';
const PHOTO_PROMPT = 'Take a photo of the barcode on the back cover.';
const PHOTO_NOT_FOUND = 'No ISBN barcode was found in that photo. Try again, closer and in good light.';
const PHOTO_UNREADABLE = 'That file could not be opened as a picture. Try another photo.';
const READER_FAILED = 'The barcode reader could not start. Try again, or type the ISBN.';
const READER_NOT_LOADED = 'The barcode reader could not be loaded. Reload Folio and try again, or type the ISBN.';

/** Why the live camera cannot even be tried, or null when it can. */
function liveCameraBlocked(): string | null {
  // The types say this is always there; browsers leave it out on plain http.
  if ((navigator as Partial<Navigator>).mediaDevices) return null;
  return window.isSecureContext
    ? 'This browser has no live camera. Take a photo of the barcode instead.'
    : 'Live scanning needs HTTPS. Take a photo of the barcode instead.';
}

function cameraErrorText(err: unknown): string {
  switch (err instanceof DOMException ? err.name : '') {
    case 'NotAllowedError':
      return 'Camera access is turned off. Allow it in your browser settings, or take a photo instead.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera was found. Use a photo of the barcode instead.';
    case 'NotReadableError':
      return 'The camera is busy in another app. Close that app and try again, or take a photo instead.';
    default:
      return 'The camera could not start. Try again, or take a photo instead.';
  }
}

export const BarcodeScanner: React.FC<BarcodeScannerProps> = ({ onDetected, onClose }) => {
  const [blocked] = useState(liveCameraBlocked);
  const [mode, setMode] = useState<'live' | 'photo'>(blocked ? 'photo' : 'live');
  const [message, setMessage] = useState(blocked ?? 'Starting scanner…');
  const [pageVisible, setPageVisible] = useState(!document.hidden);
  const [playing, setPlaying] = useState(false);
  const [readingPhoto, setReadingPhoto] = useState(false);
  // An app on a home screen has no reload button of its own, so the scanner offers one.
  const [needsReload, setNeedsReload] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

  // The camera loop outlives single renders, so it reaches the current callback through a ref.
  // Clearing the ref on unmount also drops the result of a photo still being read.
  const onDetectedRef = useRef<((isbn: string) => void) | null>(onDetected);
  useEffect(() => {
    onDetectedRef.current = onDetected;
    return () => {
      onDetectedRef.current = null;
    };
  }, [onDetected]);

  useEffect(() => {
    // Fetch the reader while the person is still aiming. If this fails, the real use reports it.
    loadBarcodeReader().catch(() => {});
    const onVisibilityChange = () => setPageVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  /** What to say when the reader could not be had, and whether loading the page again would help. */
  const readerProblem = (err: unknown) => {
    if (!(err instanceof ReaderNotLoaded)) return READER_FAILED;
    setNeedsReload(true);
    return READER_NOT_LOADED;
  };

  // Everything that turns the camera off (success, closing, switching to a photo, hiding the page)
  // goes through this effect's cleanup, so no path can leave it running.
  const live = mode === 'live' && pageVisible;
  useEffect(() => {
    if (!live) return;
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: number | undefined;
    const video = videoRef.current;

    const stop = () => {
      stopped = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      if (video) video.srcObject = null;
      setPlaying(false);
    };

    const fail = (text: string) => {
      if (stopped) return;
      stop();
      setMode('photo');
      setMessage(text);
    };

    const scan = (reader: BarcodeReader) => {
      let otherSince = 0;
      let otherLast = 0;
      let failedLooks = 0;
      const look = async () => {
        if (stopped || !video) return;
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
          try {
            const codes = await reader.detect(video);
            if (stopped) return;
            failedLooks = 0;
            const isbn = findIsbn(codes);
            if (isbn) {
              stop();
              onDetectedRef.current?.(isbn);
              return;
            }
            const now = Date.now();
            if (codes.length > 0) {
              otherSince ||= now;
              otherLast = now;
              if (now - otherSince >= HINT_AFTER_MS) setMessage(NOT_ISBN);
            } else if (otherSince && now - otherLast >= HINT_LINGER_MS) {
              otherSince = 0;
              setMessage(AIM);
            }
          } catch {
            failedLooks += 1;
            if (failedLooks >= MAX_FAILED_LOOKS) return fail(READER_FAILED);
          }
        }
        if (!stopped) timer = window.setTimeout(look, SCAN_INTERVAL_MS);
      };
      look();
    };

    const start = async () => {
      setMessage('Starting scanner…');
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          // Phones hand out 640×480 unless asked, which is too coarse for a barcode held at focusing distance.
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false
        });
      } catch (err) {
        return fail(cameraErrorText(err));
      }
      // The scanner may have been closed while the browser was asking for permission.
      if (stopped || !video) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      // Fires when the camera is unplugged or taken away, not when we stop it ourselves.
      stream.getVideoTracks()[0]?.addEventListener('ended', () => fail('The camera stopped. Try again, or take a photo instead.'));
      video.srcObject = stream;
      // autoPlay normally does this; asking again helps where it is ignored, and a refusal changes nothing.
      video.play().catch(() => {});
      let reader: BarcodeReader;
      try {
        reader = await loadBarcodeReader();
      } catch (err) {
        if (!stopped) fail(readerProblem(err));
        return;
      }
      if (stopped) return;
      setMessage(AIM);
      scan(reader);
    };

    start();
    return stop;
  }, [live]);

  const readPhoto = async (file: File) => {
    setReadingPhoto(true);
    setMessage('Reading photo…');
    let outcome = PHOTO_NOT_FOUND;
    try {
      const canvas = await photoToCanvas(file).catch(() => null);
      if (!canvas) {
        outcome = PHOTO_UNREADABLE;
      } else {
        const isbn = await findIsbnInPhoto(await loadBarcodeReader(), canvas);
        if (isbn) {
          onDetectedRef.current?.(isbn);
          return;
        }
      }
    } catch (err) {
      outcome = readerProblem(err);
    }
    setReadingPhoto(false);
    setMessage(outcome);
  };

  const switchToPhoto = () => {
    setMode('photo');
    setMessage(PHOTO_PROMPT);
    // Has to happen inside the tap itself, or the browser refuses to open the camera or file picker.
    photoInputRef.current?.click();
  };

  const takesPhotos = window.matchMedia('(pointer: coarse)').matches;
  const quietButton =
    'min-h-10 bg-transparent border-0 p-0 font-mono-editorial text-[10px] uppercase tracking-[0.08em] text-[#8f887d] hover:text-[#f4f1ea] disabled:opacity-50 cursor-pointer';
  const corner = 'absolute w-5 h-5 border-[#e2729b]';

  return (
    <div role="group" aria-label="Barcode scanner">
      <div className="relative aspect-[3/2] rounded-lg overflow-hidden border border-[#f4f1ea]/15 bg-[#12110f]">
        {mode === 'live' ? (
          <>
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              onPlaying={() => setPlaying(true)}
              aria-label="Camera view"
              className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-300 motion-reduce:transition-none ${
                playing ? 'opacity-100' : 'opacity-0'
              }`}
            />
            <div aria-hidden="true" className="absolute inset-x-[12%] inset-y-[22%] pointer-events-none">
              <span className={`${corner} top-0 left-0 border-t border-l`} />
              <span className={`${corner} top-0 right-0 border-t border-r`} />
              <span className={`${corner} bottom-0 left-0 border-b border-l`} />
              <span className={`${corner} bottom-0 right-0 border-b border-r`} />
              {playing && (
                <span className="absolute inset-x-3 top-1/2 h-px bg-[#e2729b]/70 motion-safe:animate-pulse" />
              )}
            </div>
          </>
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3">
            <Camera size={28} weight="light" className="text-[#6f6a62]" />
            <button
              type="button"
              onClick={() => photoInputRef.current?.click()}
              disabled={readingPhoto}
              className="min-h-10 bg-[#262421] hover:bg-[#312e2a] disabled:opacity-60 text-[#f4f1ea] text-[13px] px-4 rounded-lg border border-[#f4f1ea]/10 cursor-pointer"
            >
              {takesPhotos ? 'Take a photo' : 'Choose a photo'}
            </button>
          </div>
        )}
      </div>

      {/* Two lines are reserved so a longer message does not push the form down. */}
      <p
        aria-live="polite"
        className="mt-2 mb-0 min-h-[30px] font-mono-editorial text-[10px] leading-[15px] uppercase tracking-[0.08em] text-[#c9c4ba]"
      >
        {message}
      </p>

      <div className="flex justify-between gap-4">
        {needsReload ? (
          <button type="button" onClick={() => window.location.reload()} className={quietButton}>
            Reload Folio
          </button>
        ) : mode === 'live' ? (
          <button type="button" onClick={switchToPhoto} className={quietButton}>
            Use a photo instead
          </button>
        ) : (
          !blocked && (
            <button type="button" onClick={() => setMode('live')} disabled={readingPhoto} className={quietButton}>
              Use the live camera
            </button>
          )
        )}
        <button type="button" onClick={onClose} className={`${quietButton} ml-auto`}>
          Close scanner
        </button>
      </div>

      <input
        ref={photoInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        aria-label="Photo of the barcode"
        onChange={(e) => {
          const photo = e.target.files?.[0];
          // Cleared so that choosing the same file again still counts as a change.
          e.target.value = '';
          if (photo) readPhoto(photo);
        }}
        className="hidden"
      />
    </div>
  );
};
