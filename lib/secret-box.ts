// Encrypts the API keys saved on the settings page (AES-256-GCM), so the database and its
// backups never hold them in the clear. The key is SETTINGS_KEY: 64 hex characters, set on
// the web service (which saves keys) and the worker (which reads the Toast keys).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function key(): Buffer {
  const hex = process.env.SETTINGS_KEY ?? "";
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("SETTINGS_KEY must be 64 hex characters");
  return Buffer.from(hex, "hex");
}

export const canSeal = () => /^[0-9a-f]{64}$/i.test(process.env.SETTINGS_KEY ?? "");

export function seal(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

/** Throws if the text was not sealed with this key, or was changed. */
export function open(sealed: string): string {
  if (!sealed.startsWith("v1.")) throw new Error("not a sealed value");
  const raw = Buffer.from(sealed.slice(3), "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}
