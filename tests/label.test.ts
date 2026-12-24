import assert from "node:assert/strict";
import { test } from "node:test";
import { buildLabelJob, tidy } from "../lib/print/label";

test("a label job is TSPL: size, one bitmap where 0 bits print, one copy", () => {
  // 10 dots wide, 2 high; only the first dot of the first row and the last dot of the second are black.
  const ink = new Uint8Array(20);
  ink[0] = 1;
  ink[19] = 1;
  const job = buildLabelJob({ width: 10, height: 2, ink });
  const text = new TextDecoder("latin1").decode(job);
  assert.ok(text.startsWith("SIZE 50 mm,30 mm\r\nGAP 2 mm,0 mm\r\nDIRECTION 1\r\nCLS\r\nBITMAP 0,0,2,2,0,"));
  assert.ok(text.endsWith("\r\nPRINT 1,1\r\n"));
  const start = text.indexOf("BITMAP 0,0,2,2,0,") + "BITMAP 0,0,2,2,0,".length;
  assert.deepEqual([...job.slice(start, start + 4)], [0x7f, 0xff, 0xff, 0xbf]);
});

test("label text is plain: no invisible marks from the tablet's time format", () => {
  assert.equal(tidy("2:32\u202fPM\u200e"), "2:32 PM");
  assert.equal(tidy("  Blue   Honda  "), "Blue Honda");
});
