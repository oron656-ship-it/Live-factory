const FFLATE_URL = "https://cdn.jsdelivr.net/npm/fflate@0.8.4/esm/browser.js";
const ZIPJS_URL = "https://cdn.jsdelivr.net/npm/@zip.js/zip.js@2.29.0/+esm";

function makePayload(size, compressible) {
  const data = new Uint8Array(size);
  if (compressible) {
    const pattern = new TextEncoder().encode("LIVE-FACTORY|SIMLAB|FACTORY-DATA|");
    for (let i = 0; i < data.length; i += pattern.length) {
      data.set(pattern.subarray(0, Math.min(pattern.length, data.length - i)), i);
    }
  } else {
    // Deterministic pseudo-random bytes; avoids Math.random() variability.
    let state = 0x6d2b79f5;
    for (let i = 0; i < data.length; i++) {
      state = Math.imul(state ^ (state >>> 15), state | 1);
      state ^= state + Math.imul(state ^ (state >>> 7), state | 61);
      data[i] = (state ^ (state >>> 14)) & 0xff;
    }
  }
  return data;
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  const step = 1024 * 1024;
  for (let offset = 0; offset < a.length; offset += step) {
    const end = Math.min(a.length, offset + step);
    for (let i = offset; i < end; i++) if (a[i] !== b[i]) return false;
  }
  return true;
}

function formatMs(value) {
  return value < 1000 ? value.toFixed(1) + " ms" : (value / 1000).toFixed(2) + " s";
}

async function measureFflate(fflate, data, level) {
  const started = performance.now();
  const archive = fflate.zipSync({ "payload.bin": data }, { level });
  const writeMs = performance.now() - started;
  const readStarted = performance.now();
  const extracted = fflate.unzipSync(archive)["payload.bin"];
  const readMs = performance.now() - readStarted;
  const valid = equalBytes(data, extracted);
  return { archiveBytes: archive.byteLength, writeMs, readMs, valid };
}

async function measureZipJs(zip, data, level) {
  const writer = new zip.ZipWriter(new zip.BlobWriter("application/zip"));
  const started = performance.now();
  await writer.add("payload.bin", new zip.Uint8ArrayReader(data), { level });
  const archive = await writer.close();
  const writeMs = performance.now() - started;
  const readStarted = performance.now();
  const reader = new zip.ZipReader(new zip.BlobReader(archive));
  const entries = await reader.getEntries();
  if (entries.length !== 1 || entries[0].filename !== "payload.bin") {
    throw new Error("Unexpected ZIP entry structure");
  }
  const extracted = await entries[0].getData(new zip.Uint8ArrayWriter());
  await reader.close();
  const readMs = performance.now() - readStarted;
  const valid = equalBytes(data, extracted);
  return { archiveBytes: archive.size, writeMs, readMs, valid };
}

export async function runZipEvaluation(megabytes, onProgress = () => {}) {
  if (![5, 10, 25, 50].includes(megabytes)) {
    throw new RangeError("Supported test sizes are 5, 10, 25, and 50 MB.");
  }
  if (megabytes >= 50 && !confirm("50MB tests may use several hundred MB of memory. Continue only on a device with sufficient free memory.")) {
    throw new DOMException("Test cancelled by user.", "AbortError");
  }
  if (!("crypto" in globalThis) || !crypto.subtle) {
    throw new Error("Web Crypto is unavailable; use a secure HTTPS context.");
  }

  onProgress("Loading pinned test-only libraries…");
  const [fflate, zip] = await Promise.all([
    import(FFLATE_URL),
    import(ZIPJS_URL)
  ]);

  const results = [];
  for (const kind of ["compressible", "binary-like"]) {
    onProgress("Preparing " + kind + " payload (" + megabytes + " MB)…");
    let payload = makePayload(megabytes * 1024 * 1024, kind === "compressible");

    for (const level of [0, 6]) {
      onProgress("fflate, " + kind + ", level " + level + "…");
      const f = await measureFflate(fflate, payload, level);
      results.push({
        library: "fflate 0.8.4",
        kind,
        level,
        archiveMB: (f.archiveBytes / 1048576).toFixed(2),
        write: formatMs(f.writeMs),
        read: formatMs(f.readMs),
        verified: f.valid
      });
      if (!f.valid) throw new Error("fflate round-trip verification failed");
      await new Promise(resolve => setTimeout(resolve, 50));

      onProgress("zip.js, " + kind + ", level " + level + "…");
      const z = await measureZipJs(zip, payload, level);
      results.push({
        library: "zip.js 2.31.0",
        kind,
        level,
        archiveMB: (z.archiveBytes / 1048576).toFixed(2),
        write: formatMs(z.writeMs),
        read: formatMs(z.readMs),
        verified: z.valid
      });
      if (!z.valid) throw new Error("zip.js round-trip verification failed");
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    payload = null;
  }

  const header = [
    "LIVE-FACTORY ZIP evaluation",
    "Date: " + new Date().toISOString(),
    "User agent: " + navigator.userAgent,
    "Payload size: " + megabytes + " MB per data profile",
    "Note: timings are device-specific; repeat each run at least three times.",
    "",
    "Library | Data | Level | Archive MB | Write | Read | Verified"
  ];
  const rows = results.map(r =>
    [r.library, r.kind, r.level, r.archiveMB, r.write, r.read, r.verified].join(" | ")
  );
  return header.concat(rows).join("\n");
}
