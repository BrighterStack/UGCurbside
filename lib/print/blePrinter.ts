/**
 * A Bluetooth Low Energy label printer, driven straight from the browser.
 *
 * Web Bluetooth is Chrome-on-Android only (no Safari), and it is deliberately
 * per-tablet: the browser remembers which printer this tablet was allowed to
 * talk to, so pairing happens once on the tablet itself, not in admin.
 *
 * Cheap label printers do not agree on a GATT service for "send me bytes".
 * Rather than hard-code one, the client asks for every service it has ever
 * seen a printer use, then takes the first characteristic that accepts writes
 * and remembers it. Writes go out in 20-byte pieces because that is the one
 * size every firmware in this class handles.
 *
 * Nothing here is ever awaited by "Taking it out". A printer that is off, out of range
 * or confused only ever costs staff a short message in the corner of the board.
 */

/* ------------------------------------------------- minimal Web Bluetooth -- */
/* TypeScript ships no Web Bluetooth types; this is the slice we use.          */

interface BtCharacteristic {
  uuid: string;
  properties: { write: boolean; writeWithoutResponse: boolean };
  writeValueWithResponse?: (value: BufferSource) => Promise<void>;
  writeValueWithoutResponse?: (value: BufferSource) => Promise<void>;
  writeValue: (value: BufferSource) => Promise<void>;
}

interface BtService {
  uuid: string;
  getCharacteristics: () => Promise<BtCharacteristic[]>;
  getCharacteristic: (uuid: string) => Promise<BtCharacteristic>;
}

interface BtServer {
  connected: boolean;
  connect: () => Promise<BtServer>;
  disconnect: () => void;
  getPrimaryServices: () => Promise<BtService[]>;
  getPrimaryService: (uuid: string) => Promise<BtService>;
}

interface BtDevice {
  id: string;
  name?: string;
  gatt?: BtServer;
  addEventListener: (type: "gattserverdisconnected", listener: () => void) => void;
}

interface Bluetooth {
  requestDevice: (options: {
    acceptAllDevices?: boolean;
    optionalServices?: string[];
  }) => Promise<BtDevice>;
  getDevices?: () => Promise<BtDevice[]>;
  getAvailability?: () => Promise<boolean>;
}

function bluetooth(): Bluetooth | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { bluetooth?: Bluetooth }).bluetooth ?? null;
}

export function bluetoothSupported(): boolean {
  return bluetooth() !== null;
}

/* ------------------------------------------------------------ services --- */

/**
 * Services seen on BLE label and receipt printers. Chrome only lets a page
 * see services it asked for up front, so the list errs on the long side.
 */
export const PRINTER_SERVICE_UUIDS = [
  "0000ff00-0000-1000-8000-00805f9b34fb", // Xprinter, Phomemo, most "FF02" printers
  "0000ffe0-0000-1000-8000-00805f9b34fb", // HM-10 style serial
  "0000ffe5-0000-1000-8000-00805f9b34fb",
  "0000ff80-0000-1000-8000-00805f9b34fb",
  "0000ae30-0000-1000-8000-00805f9b34fb", // "cat" printers
  "0000abf0-0000-1000-8000-00805f9b34fb",
  "000018f0-0000-1000-8000-00805f9b34fb", // generic ESC/POS BLE
  "49535343-fe7d-4ae5-8fa9-9fafd205e455", // Microchip transparent UART (HPRT, iDPRT)
  "6e400001-b5a3-f393-e0a9-e50e24dcca9e", // Nordic UART
  "e7810ba5-63b2-4c41-b2c1-0e2dcd5a2d9f",
];

const STORAGE_KEY = "curbside.labelPrinter";
const CHUNK_BYTES = 20;
const CONNECT_TIMEOUT_MS = 8000;
const CONNECT_ATTEMPTS = 3;
const WRITE_TIMEOUT_MS = 5000;

interface RememberedPrinter {
  deviceId: string;
  name: string;
  serviceUuid?: string;
  characteristicUuid?: string;
}

export function readRememberedPrinter(): RememberedPrinter | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RememberedPrinter>;
    return typeof parsed.deviceId === "string"
      ? { deviceId: parsed.deviceId, name: parsed.name ?? "PRINTER", ...parsed }
      : null;
  } catch {
    return null;
  }
}

function remember(printer: RememberedPrinter | null): void {
  try {
    if (printer) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(printer));
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // The pairing is simply asked for again next time.
  }
}

export class PrinterError extends Error {
  constructor(
    message: string,
    /** Short enough for the corner of the board. */
    public readonly label: string,
  ) {
    super(message);
    this.name = "PrinterError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PrinterError(`${label} timed out`, label)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/* -------------------------------------------------------------- client --- */

class BlePrinter {
  private device: BtDevice | null = null;
  private characteristic: BtCharacteristic | null = null;

  /** Whether this tablet has a printer it has been allowed to talk to. */
  isPaired(): boolean {
    return readRememberedPrinter() !== null;
  }

  pairedName(): string | null {
    return readRememberedPrinter()?.name ?? null;
  }

  /** Drop the saved printer so the next print shows the picker again. */
  forget(): void {
    this.device?.gatt?.disconnect();
    this.device = null;
    this.characteristic = null;
    remember(null);
  }

  /**
   * Show Chrome's device picker. Must be called from a tap.
   * Replaces whatever printer was remembered before.
   */
  async pair(): Promise<string> {
    const bt = bluetooth();
    if (!bt) throw new PrinterError("Web Bluetooth is not available", "NO BLUETOOTH");

    const device = await bt.requestDevice({
      acceptAllDevices: true,
      optionalServices: PRINTER_SERVICE_UUIDS,
    });
    this.adopt(device);
    remember({ deviceId: device.id, name: device.name || "PRINTER" });

    // Connect straight away so a wrong pick fails here, not during service.
    await this.ensureCharacteristic();
    return device.name || "PRINTER";
  }

  /**
   * Send one job. Pairs first if nothing is remembered, which is why the
   * first ever tap on the button opens the picker.
   */
  async print(bytes: Uint8Array): Promise<void> {
    const characteristic = await this.ensureCharacteristic();
    const write = characteristic.properties.writeWithoutResponse
      ? (characteristic.writeValueWithoutResponse ?? characteristic.writeValue).bind(characteristic)
      : (characteristic.writeValueWithResponse ?? characteristic.writeValue).bind(characteristic);

    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      const chunk = bytes.slice(offset, offset + CHUNK_BYTES);
      await withTimeout(write(chunk), WRITE_TIMEOUT_MS, "PRINTER STALLED");
    }
  }

  /* ------------------------------------------------------------ internals */

  private adopt(device: BtDevice): void {
    this.device = device;
    this.characteristic = null;
    device.addEventListener("gattserverdisconnected", () => {
      if (this.device === device) this.characteristic = null;
    });
  }

  private async resolveDevice(): Promise<BtDevice> {
    if (this.device) return this.device;

    const bt = bluetooth();
    if (!bt) throw new PrinterError("Web Bluetooth is not available", "NO BLUETOOTH");

    const saved = readRememberedPrinter();
    if (saved && bt.getDevices) {
      // Chrome hands back devices this origin was previously allowed to use,
      // so a reload (or a fresh day) does not need the picker again.
      const devices = await bt.getDevices().catch(() => [] as BtDevice[]);
      const match = devices.find((candidate) => candidate.id === saved.deviceId);
      if (match) {
        this.adopt(match);
        return match;
      }
    }

    // Nothing remembered, or Chrome forgot it: ask. Needs a user gesture.
    const device = await bt.requestDevice({
      acceptAllDevices: true,
      optionalServices: PRINTER_SERVICE_UUIDS,
    });
    this.adopt(device);
    remember({ deviceId: device.id, name: device.name || "PRINTER" });
    return device;
  }

  private async ensureCharacteristic(): Promise<BtCharacteristic> {
    const device = await this.resolveDevice();
    if (!device.gatt) throw new PrinterError("Device has no GATT server", "NOT A PRINTER");

    if (this.characteristic && device.gatt.connected) return this.characteristic;

    const server = device.gatt.connected ? device.gatt : await connectWithRetry(device.gatt);

    const saved = readRememberedPrinter();
    let characteristic: BtCharacteristic | null = null;

    if (saved?.serviceUuid && saved.characteristicUuid) {
      characteristic = await server
        .getPrimaryService(saved.serviceUuid)
        .then((service) => service.getCharacteristic(saved.characteristicUuid!))
        .catch(() => null);
    }

    if (!characteristic) {
      const found = await discoverWritable(server);
      if (!found) {
        server.disconnect();
        throw new PrinterError("No writable characteristic found", "NOT A PRINTER");
      }
      characteristic = found.characteristic;
      remember({
        deviceId: device.id,
        name: device.name || saved?.name || "PRINTER",
        serviceUuid: found.serviceUuid,
        characteristicUuid: characteristic.uuid,
      });
    }

    this.characteristic = characteristic;
    return characteristic;
  }
}

/**
 * Android's first connection to a Bluetooth LE device often fails for no reason and works on the
 * next try, so a printer is only called off after three.
 */
async function connectWithRetry(gatt: BtServer): Promise<BtServer> {
  let last: unknown;
  for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
    try {
      return await withTimeout(gatt.connect(), CONNECT_TIMEOUT_MS, "PRINTER OFF?");
    } catch (error) {
      last = error;
      try { gatt.disconnect(); } catch { /* not connected */ }
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
  }
  throw last;
}

/**
 * First characteristic, across every service Chrome let us see, that accepts
 * writes. Printers in this class expose exactly one, and it is the data sink.
 */
async function discoverWritable(
  server: BtServer,
): Promise<{ characteristic: BtCharacteristic; serviceUuid: string } | null> {
  const services = await server.getPrimaryServices().catch(() => [] as BtService[]);
  for (const service of services) {
    const characteristics = await service.getCharacteristics().catch(() => [] as BtCharacteristic[]);
    const writable = characteristics.find(
      (c) => c.properties.writeWithoutResponse || c.properties.write,
    );
    if (writable) return { characteristic: writable, serviceUuid: service.uuid };
  }
  return null;
}

export const blePrinter = new BlePrinter();

/** A button-sized message for whatever went wrong. */
export function describePrinterError(error: unknown): string {
  if (error instanceof PrinterError) return error.label;
  const name = (error as { name?: string } | null)?.name;
  if (name === "NotFoundError") return "NO PRINTER CHOSEN";
  if (name === "SecurityError") return "BLUETOOTH BLOCKED";
  if (name === "NetworkError") return "PRINTER OFF?";
  return "PRINT FAILED";
}
