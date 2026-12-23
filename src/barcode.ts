import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';

/** The part of the browser's BarcodeDetector that Folio uses; the bundled reader has the same shape. */
export interface BarcodeReader {
  detect(source: HTMLVideoElement | HTMLCanvasElement): Promise<{ rawValue: string }[]>;
}

interface NativeBarcodeDetector {
  new (options: { formats: string[] }): BarcodeReader;
  getSupportedFormats(): Promise<string[]>;
}

/**
 * Books carry an EAN-13. The other two are what shops and publishers print beside it: they are read
 * only so the scanner can say "that is not the ISBN" instead of seeming to see nothing.
 */
const FORMATS = ['ean_13', 'upc_a', 'code_128'] as const;

/** Longest side, in pixels, of the picture that is searched for a barcode. */
const MAX_PHOTO_SIDE = 1800;

/** The ISBN a barcode holds, or null when it is some other product code or a misread. */
export function isbnFromBarcode(rawValue: string): string | null {
  if (!/^97[89]\d{10}$/.test(rawValue)) return null;
  // EAN-13 check digit: weights 1, 3, 1, 3, … over all 13 digits add up to a multiple of 10.
  const sum = [...rawValue].reduce((total, digit, i) => total + Number(digit) * (i % 2 ? 3 : 1), 0);
  return sum % 10 === 0 ? rawValue : null;
}

/** The first ISBN among the barcodes that were read. */
export function findIsbn(codes: { rawValue: string }[]): string | null {
  return codes.map((code) => isbnFromBarcode(code.rawValue)).find(Boolean) ?? null;
}

/**
 * The bundled reader's files did not arrive. Either the server is out of reach, or it has been
 * upgraded since this page was opened and no longer holds the files of the older build. Trying
 * again asks for the same files, so only loading the page again helps.
 */
export class ReaderNotLoaded extends Error {}

let readerPromise: Promise<BarcodeReader> | null = null;

/** Gets the barcode reader ready, once per page. A failed attempt is forgotten so it can be retried. */
export function loadBarcodeReader(): Promise<BarcodeReader> {
  readerPromise ??= createReader().catch((err) => {
    readerPromise = null;
    throw err;
  });
  return readerPromise;
}

async function createReader(): Promise<BarcodeReader> {
  const Native = (globalThis as { BarcodeDetector?: NativeBarcodeDetector }).BarcodeDetector;
  if (Native) {
    // Some browsers have the class but no reader behind it, so ask what it can really read.
    const supported = await Native.getSupportedFormats().catch(() => [] as string[]);
    if (supported.includes('ean_13')) {
      return new Native({ formats: FORMATS.filter((format) => supported.includes(format)) });
    }
  }
  try {
    const { BarcodeDetector, prepareZXingModule } = await import('barcode-detector/ponyfill');
    // Left alone, the package downloads its WebAssembly file from a public CDN. Folio serves its own copy.
    await prepareZXingModule({
      overrides: {
        locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? wasmUrl : prefix + path)
      },
      fireImmediately: true
    });
    return new BarcodeDetector({ formats: [...FORMATS] });
  } catch (err) {
    throw new ReaderNotLoaded('The barcode reader could not be loaded', { cause: err });
  }
}

/**
 * Draws a photo onto a canvas small enough to search quickly. Going through an <img> turns the photo
 * the right way up (EXIF orientation). Rejects when the file is not a picture the browser can open.
 */
export async function photoToCanvas(file: File): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No canvas available');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Searches a photo. The reader copes with a tilt of about 20° from level or upright; unlike with the
 * live camera nobody can straighten a photo afterwards, so it is turned and searched again if needed.
 */
export async function findIsbnInPhoto(reader: BarcodeReader, photo: HTMLCanvasElement): Promise<string | null> {
  for (const degrees of [0, 30, 60]) {
    const isbn = findIsbn(await reader.detect(degrees ? turned(photo, degrees) : photo));
    if (isbn) return isbn;
  }
  return null;
}

function turned(photo: HTMLCanvasElement, degrees: number): HTMLCanvasElement {
  const angle = (degrees * Math.PI) / 180;
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(photo.width * Math.cos(angle) + photo.height * Math.sin(angle));
  canvas.height = Math.ceil(photo.width * Math.sin(angle) + photo.height * Math.cos(angle));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No canvas available');
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(angle);
  ctx.drawImage(photo, -photo.width / 2, -photo.height / 2);
  return canvas;
}
