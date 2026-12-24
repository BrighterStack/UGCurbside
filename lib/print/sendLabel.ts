/**
 * Send a finished TSPL job to this tablet's label printer, whichever way the
 * tablet reaches it: Fully Kiosk's Bluetooth Classic bridge, or Chrome's Web
 * Bluetooth.
 */
import { blePrinter, bluetoothSupported, describePrinterError, PrinterError } from "./blePrinter";
import { fullyPrinter, fullyProblem, inFully } from "./fullyPrinter";

export function printerReady(): boolean {
  return inFully() ? fullyPrinter.isPaired() : blePrinter.isPaired();
}

/** Resolves when sent; rejects with a short, button-sized message. */
export async function sendLabel(job: Uint8Array): Promise<void> {
  try {
    const problem = fullyProblem();
    if (problem) throw new PrinterError(problem, problem);
    if (!inFully() && !bluetoothSupported()) throw new PrinterError("Web Bluetooth unavailable", "NO BLUETOOTH HERE");
    await (inFully() ? fullyPrinter : blePrinter).print(job);
  } catch (error) {
    throw new Error(describePrinterError(error));
  }
}
