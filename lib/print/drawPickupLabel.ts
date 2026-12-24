/**
 * Draws the pickup label: the restaurant reversed out of a black banner, the order number as big
 * as the label allows, then the car and the time it went out.
 *
 * Drawn on a canvas in the tablet's own fonts rather than the printer's. Every line shrinks to
 * fit, so a long car description is never clipped.
 */

import { DOTS_PER_MM, LABEL_HEIGHT_MM, LABEL_WIDTH_MM, type MonoImage, type PickupLabel, tidy } from "./label";

const FONT = `"sans-serif-condensed", "Roboto Condensed", "Arial Narrow", sans-serif`;

/** Kept clear on every side: the printer does not land each label exactly. */
const MARGIN = 12;
const BANNER_SHARE = 0.2;
const NUMBER_SHARE = 0.36;
const CAR_SHARE = 0.15;
const GAP_SHARE = 0.05;

/** The largest size, up to `size`, at which `text` fits across `width`. */
function fit(ctx: CanvasRenderingContext2D, text: string, width: number, size: number): string {
  let fitted = Math.round(size);
  for (; fitted > 10; fitted -= 2) {
    ctx.font = `700 ${fitted}px ${FONT}`;
    if (ctx.measureText(text).width <= width) break;
  }
  ctx.font = `700 ${fitted}px ${FONT}`;
  return ctx.font;
}

const ascent = (ctx: CanvasRenderingContext2D, text: string) => ctx.measureText(text).actualBoundingBoxAscent;

export function drawPickupLabel(label: PickupLabel): MonoImage {
  const width = LABEL_WIDTH_MM * DOTS_PER_MM;
  const height = LABEL_HEIGHT_MM * DOTS_PER_MM;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("This browser cannot draw a label.");

  const inner = width - MARGIN * 2;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.textBaseline = "alphabetic";

  // Banner: the restaurant on the left, the time on the right.
  const bannerHeight = Math.round(height * BANNER_SHARE);
  ctx.fillStyle = "#000";
  ctx.beginPath();
  ctx.roundRect(MARGIN, MARGIN, inner, bannerHeight, 8);
  ctx.fill();
  ctx.fillStyle = "#fff";
  const time = tidy(label.time).toUpperCase();
  fit(ctx, time, inner * 0.4, bannerHeight * 0.6);
  const timeWidth = ctx.measureText(time).width;
  ctx.textAlign = "right";
  ctx.fillText(time, width - MARGIN - 12, MARGIN + (bannerHeight + ascent(ctx, time)) / 2);
  const restaurant = `${tidy(label.restaurant).toUpperCase()} CURBSIDE`;
  fit(ctx, restaurant, inner - timeWidth - 40, bannerHeight * 0.6);
  ctx.textAlign = "left";
  ctx.fillText(restaurant, MARGIN + 12, MARGIN + (bannerHeight + ascent(ctx, restaurant)) / 2);

  // Order number over the car, centred in what the banner leaves.
  ctx.fillStyle = "#000";
  ctx.textAlign = "center";
  const number = `#${tidy(label.orderNumber)}`;
  // With a drink, the bottom strip of the label is a black bar saying so.
  const drinksHeight = label.drinks ? Math.round(height * 0.2) : 0;
  const car = tidy(label.car).toUpperCase();
  const numberFont = fit(ctx, number, inner, height * NUMBER_SHARE);
  const numberRise = ascent(ctx, number);
  const carFont = car ? fit(ctx, car, inner, height * CAR_SHARE) : "";
  const carRise = car ? ascent(ctx, car) : 0;
  const gap = car ? height * GAP_SHARE : 0;

  const top = MARGIN + bannerHeight;
  const room = height - MARGIN - top - drinksHeight;
  const numberBaseline = top + (room - (numberRise + gap + carRise)) / 2 + numberRise;
  ctx.font = numberFont;
  ctx.fillText(number, width / 2, numberBaseline);
  if (car) {
    ctx.font = carFont;
    ctx.fillText(car, width / 2, numberBaseline + gap + carRise);
  }

  if (label.drinks) {
    const y = height - MARGIN - drinksHeight + 4;
    ctx.fillStyle = "#000";
    ctx.beginPath();
    ctx.roundRect(MARGIN, y, inner, drinksHeight - 4, 8);
    ctx.fill();
    ctx.fillStyle = "#fff";
    fit(ctx, "+ DRINKS", inner - 24, (drinksHeight - 4) * 0.7);
    ctx.fillText("+ DRINKS", width / 2, y + (drinksHeight - 4 + ascent(ctx, "+ DRINKS")) / 2);
  }

  // Anything darker than mid-grey prints.
  const { data } = ctx.getImageData(0, 0, width, height);
  const ink = new Uint8Array(width * height);
  for (let i = 0; i < ink.length; i++) {
    const p = i * 4;
    ink[i] = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114 < 128 ? 1 : 0;
  }
  return { width, height, ink };
}
