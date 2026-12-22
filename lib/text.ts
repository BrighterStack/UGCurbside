// Cleaning for the short free-text fields shown on the guest page and the tablet.

/**
 * A car description: letters, digits and ordinary punctuation only. Control characters,
 * text-direction overrides and stacked accents are removed, and long digit runs (phone
 * numbers typed into the wrong box) are dropped.
 */
export function cleanCar(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\p{C}\p{M}\p{Zl}\p{Zp}]/gu, "")
    .replace(/\d{7,}/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

/** A parking spot: letters, digits, spaces and dashes. */
export function cleanSpot(value: string): string {
  return value.replace(/[^A-Za-z0-9 -]/g, "").replace(/\s+/g, " ").trim().slice(0, 12);
}
