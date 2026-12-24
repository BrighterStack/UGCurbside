/**
 * The pickup label, as TSPL: the language CLABEL, Xprinter, TSC and most other desktop label
 * printers understand. The label is drawn as a picture (see `drawPickupLabel.ts`) and sent as one
 * BITMAP, because the printer's own fonts are blocky. Nothing here touches Bluetooth or a canvas,
 * so the job can be tested without either. Same approach, and the same printer, as the kitchen
 * timer tablet's date sticker.
 */

/** The roll in the printer: 50 x 30 mm die-cut labels. */
export const LABEL_WIDTH_MM = 50;
export const LABEL_HEIGHT_MM = 30;

/** 203 dpi, which every printer in this class uses. */
export const DOTS_PER_MM = 8;
/** Gap between die-cut labels. 2 mm is the standard roll. */
const GAP_MM = 2;

/** A one-bit picture: `ink[y * width + x]` is 1 where the label prints black. */
export interface MonoImage {
  width: number;
  height: number;
  ink: Uint8Array;
}

export interface PickupLabel {
  restaurant: string;
  orderNumber: string;
  /** The guest's car, color first. May be empty. */
  car: string;
  /** e.g. "2:32 PM". */
  time: string;
  /** The order has a drink: printed large, so it is not left behind. */
  drinks?: boolean;
}

/**
 * Plain text only, with the odd spaces some locales put before AM/PM made ordinary. Android's time
 * formatting can carry invisible marks that a canvas font draws as a stray bar.
 */
export function tidy(text: string): string {
  return text.replace(/\s+/g, " ").replace(/[^ -~\u00a1-\u024f]/g, "").trim();
}

function ascii(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * The complete TSPL job for one label showing `image`, as the bytes to send.
 * In a TSPL bitmap a 0 bit prints and a 1 bit leaves the label white; the leftmost dot of each
 * byte is its top bit.
 */
export function buildLabelJob(image: MonoImage): Uint8Array {
  const parts = [ascii(`SIZE ${LABEL_WIDTH_MM} mm,${LABEL_HEIGHT_MM} mm\r\nGAP ${GAP_MM} mm,0 mm\r\nDIRECTION 1\r\nCLS\r\n`)];

  // The whole label goes as one bitmap, white included: cropped to the inked area, this printer
  // drew a stray bar just past the crop's right edge.
  const widthBytes = Math.ceil(image.width / 8);
  const bits = new Uint8Array(widthBytes * image.height).fill(0xff);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      if (image.ink[y * image.width + x]) bits[y * widthBytes + (x >> 3)] &= ~(0x80 >> (x & 7));
    }
  }
  parts.push(ascii(`BITMAP 0,0,${widthBytes},${image.height},0,`), bits, ascii("\r\nPRINT 1,1\r\n"));

  const job = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    job.set(part, offset);
    offset += part.length;
  }
  return job;
}
