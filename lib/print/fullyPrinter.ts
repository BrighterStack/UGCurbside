/**
 * Printing from inside Fully Kiosk Browser.
 *
 * Fully shows the page in Android's WebView, which has no Web Bluetooth, so
 * `blePrinter` can never run there. Fully offers its own Bluetooth instead, on
 * its JavaScript Interface (a PLUS feature, switched on under Fully's Advanced
 * Web Settings). That reaches only classic Bluetooth serial (SPP), not
 * Bluetooth LE, and only printers already paired in Android's Bluetooth
 * settings — but there is no picker, and the printer is found again after
 * every reload.
 */

import { PrinterError } from "./blePrinter";

/* --------------------------------------------- Fully's JavaScript Interface */

interface FullyApi {
  btGetDeviceListJson?: () => string;
  btOpenByMac: (mac: string) => void;
  btIsConnected: () => boolean;
  btClose?: () => void;
  btSendHexData: (hex: string) => boolean;
  bind: (event: string, code: string) => void;
}

interface FullyWindow {
  fully?: Partial<FullyApi>;
  __curbsidePrinterConnected?: () => void;
  __curbsidePrinterFailed?: () => void;
}

function fully(): FullyApi | null {
  if (typeof window === "undefined") return null;
  const api = (window as Window & FullyWindow).fully;
  return api?.btSendHexData && api.btOpenByMac && api.btIsConnected && api.bind ? (api as FullyApi) : null;
}

/** Whether this page runs in Fully with its Bluetooth interface switched on. */
export function inFully(): boolean {
  return fully() !== null;
}

/**
 * Why a page inside an Android WebView (which is what Fully is) cannot print,
 * as a button-sized message — or null where that is not the problem. Without
 * this, the WebView falls through to Web Bluetooth, which it does not have,
 * and staff see a misleading "no printer chosen".
 */
export function fullyProblem(): string | null {
  if (typeof window === "undefined" || inFully()) return null;
  // The interface is on, but this Fully has no Bluetooth functions on it.
  if ((window as Window & FullyWindow).fully) return "UPDATE FULLY";
  // Android marks WebView pages with "; wv)" in the user agent.
  if (/; wv\)/.test(navigator.userAgent)) return "TURN ON FULLY JS";
  return null;
}

/* ---------------------------------------------------------- the printer --- */

const STORAGE_KEY = "curbside.fullyPrinter";
const CONNECT_TIMEOUT_MS = 10_000;
/** Names label printers give themselves: CLABEL "CT221D-…", Xprinter "XP-…". */
const PRINTER_NAME = /^(CT|XP|HPRT|IDPRT)|print|label/i;

interface PairedDevice {
  mac: string;
  name: string;
}

/**
 * The devices paired with this tablet. Fully's list is read loosely: its exact
 * shape is not documented beyond "known devices".
 */
function pairedDevices(api: FullyApi): PairedDevice[] {
  let list: unknown;
  try {
    list = JSON.parse(api.btGetDeviceListJson?.() ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: Record<string, unknown> | null) => {
    const mac = [entry?.mac, entry?.address, entry?.macAddress].find((v) => typeof v === "string");
    if (typeof mac !== "string") return [];
    return [{ mac, name: typeof entry?.name === "string" ? entry.name : "" }];
  });
}

function rememberedMac(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function remember(mac: string | null): void {
  try {
    if (mac) window.localStorage.setItem(STORAGE_KEY, mac);
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Found again from the paired list next time.
  }
}

/** The printer to use: the one that worked last, else the paired one that looks like a printer. */
function choosePrinter(api: FullyApi): PairedDevice {
  const devices = pairedDevices(api);
  const saved = rememberedMac();
  const chosen =
    devices.find((device) => device.mac === saved) ??
    devices.find((device) => PRINTER_NAME.test(device.name)) ??
    (devices.length === 1 ? devices[0] : undefined);
  if (!chosen) throw new PrinterError("No paired printer in Android's Bluetooth settings", "PAIR IN ANDROID");
  return chosen;
}

/* -------------------------------------------------------------- connect --- */

/** Fully reports a connection through named events, not a promise. */
let pending: { resolve: () => void; reject: (error: Error) => void } | null = null;
let bound = false;

function bindEvents(api: FullyApi): void {
  if (bound) return;
  const w = window as Window & FullyWindow;
  w.__curbsidePrinterConnected = () => pending?.resolve();
  w.__curbsidePrinterFailed = () => pending?.reject(new PrinterError("Printer refused the connection", "PRINTER OFF?"));
  api.bind("onBtConnectSuccess", "window.__curbsidePrinterConnected && window.__curbsidePrinterConnected();");
  api.bind("onBtConnectFailure", "window.__curbsidePrinterFailed && window.__curbsidePrinterFailed();");
  bound = true;
}

async function connect(api: FullyApi): Promise<void> {
  if (api.btIsConnected()) return;

  const printer = choosePrinter(api);
  bindEvents(api);
  await new Promise<void>((resolve, reject) => {
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      pending = null;
      finish();
    };
    const timer = setTimeout(
      () => settle(() => reject(new PrinterError("Printer did not answer", "PRINTER OFF?"))),
      CONNECT_TIMEOUT_MS,
    );
    pending = {
      resolve: () => settle(resolve),
      reject: (error) => settle(() => reject(error)),
    };
    api.btOpenByMac(printer.mac);
  });
  remember(printer.mac);
}

/* ----------------------------------------------------------------- public */

export const fullyPrinter = {
  /** Whether a printer has worked from this tablet before. */
  isPaired(): boolean {
    return rememberedMac() !== null;
  },

  /** Drop the connection and the saved printer, so the paired list is read afresh. */
  forget(): void {
    fully()?.btClose?.();
    remember(null);
  },

  /** Send one job, connecting to the paired printer as needed. */
  async print(bytes: Uint8Array): Promise<void> {
    const api = fully();
    if (!api) throw new PrinterError("Fully's JavaScript Interface is off", "NO BLUETOOTH");

    await connect(api);
    // Hex is the one form Fully takes that crosses into Android untouched.
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (!api.btSendHexData(hex)) throw new PrinterError("Printer did not take the label", "PRINT FAILED");
  },
};
