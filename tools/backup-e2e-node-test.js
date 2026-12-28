// Isolated Node E2E for backup archive/serializer/integrity/validation.
// Run: node tools/backup-e2e-node-test.js
"use strict";
const fs = require("fs"), path = require("path"), assert = require("assert");
global.window = globalThis;
global.document = { baseURI: "file:///tmp/" };
global.localStorage = { length: 0, key: () => null, getItem: () => null, setItem() {}, removeItem() {} };
const zip = require(path.join(__dirname, "..", "vendor", "zip-native.min.js"));
for (const f of ["backup-archive.js", "backup-serializer.js", "backup-integrity.js", "backup-restore.js"]) {
  eval(fs.readFileSync(path.join(__dirname, "..", "js", f), "utf8"));
}
global.LiveFactoryWriteCoordinator = { canBackupRestore: () => true };
for (const n of ["LiveFactoryBackupStore","LiveFactoryBackupManager","LiveFactoryBackupSnapshot","LiveFactoryRestoreStaging"]) global[n] = {};
(async () => {
  const A = global.LiveFactoryBackupArchive;
  assert.strictEqual(A.defaultLimits.maxEntryBytes, 128 * 1024 * 1024);
  const blob = await A.create([
    { path: "manifest.json", blob: new Blob(['{"v":1}']) },
    { path: "blobs/a.bin", blob: new Blob([new Uint8Array([1,2,3,4])]) }
  ], zip);
  const opened = await A.open(blob, zip);
  assert.strictEqual(opened.length, 2);
  assert.strictEqual(await opened[0].blob.text(), '{"v":1}');
  // corrupted archive rejected
  const bytes = new Uint8Array(await blob.arrayBuffer()); bytes[40] ^= 0xff;
  await assert.rejects(() => A.open(new Blob([bytes]), zip));
  // oversized entry rejected at creation (consistent with restore limit)
  await assert.rejects(() => A.create([{ path: "big.bin", blob: new Blob(["x"]) }], zip,
    { limits: { maxEntryBytes: 0 } }).catch(e => { throw e; }), /invalid limit/);
  // serializer + integrity roundtrip with binary
  const S = global.LiveFactoryBackupSerializer, I = global.LiveFactoryBackupIntegrity;
  const snap = { localStorage: [["live-factory-stage0-layout-v1", '{"items":[]}']],
    storeNames: ["equipment","versions","blobs","sources","licenses","meta"],
    stores: { equipment: [{ id: "eq-1" }], versions: [], blobs: [{ id: "b1", data: new Blob(["hi"]) }],
      sources: [], licenses: [], meta: [{ key: "k" }] } };
  const enc = S.encode(snap, {});
  assert.ok(enc.payload && enc.binaries.length >= 1);
  const hash = await I.hashBlob(blob);
  assert.ok(await I.verifyBlob(blob, hash));
  assert.ok(!(await I.verifyBlob(new Blob(["other"]), hash)));
  // restore validation
  const R = global.LiveFactoryBackupRestore;
  assert.strictEqual(R.validateSnapshot(snap).totalRecords, 3);
  assert.throws(() => R.validateSnapshot({ ...snap, stores: { ...snap.stores, meta: [{ key: "k" }, { key: "k" }] } }));
  console.log("E2E PASS: archive roundtrip, corruption rejected, serializer, integrity, validation");
})().catch(e => { console.error("E2E FAIL", e); process.exit(1); });
