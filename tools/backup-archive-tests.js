(function () {
  "use strict";
  const output = document.getElementById("result");
  const button = document.getElementById("run");

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  button.addEventListener("click", async function () {
    button.disabled = true;
    const lines = [];
    let passed = 0, failed = 0;
    async function test(name, fn) {
      try { await fn(); passed++; lines.push("PASS  " + name); }
      catch (error) { failed++; lines.push("FAIL  " + name + " — " + (error && error.message || error)); }
      output.textContent = lines.join("\n");
    }

    try {
      const api = window.LiveFactoryBackupArchive;
      assert(api, "archive adapter did not load");
      const zip = window.zipjs;
      assert(zip && typeof zip.ZipWriter === "function", "vendored ZIP.js did not load");

      await test("create and reopen mixed text/binary archive", async function () {
        const entries = [
          { path: "manifest.json", blob: new Blob(['{"format":"simlab"}'], { type: "application/json" }), compression: "deflate" },
          { path: "blobs/00000001.bin", blob: new Blob([new Uint8Array([0, 1, 2, 255])]), compression: "store" }
        ];
        const archive = await api.create(entries, zip);
        const opened = await api.open(archive, zip);
        assert(opened.length === 2, "entry count changed");
        assert(await opened[0].blob.text() === '{"format":"simlab"}', "manifest bytes changed");
        const bytes = new Uint8Array(await opened[1].blob.arrayBuffer());
        assert(bytes.length === 4 && bytes[3] === 255, "binary bytes changed");
      });

      await test("supports sequential extraction callbacks without retaining all Blobs", async function () {
        const archive = await api.create([
          { path: "first.txt", blob: new Blob(["first"]) },
          { path: "second.txt", blob: new Blob(["second"]) }
        ], zip);
        const seen = [];
        const metadata = await api.open(archive, zip, {
          onEntry: async function (entry) {
            seen.push({ path: entry.path, text: await entry.blob.text() });
          }
        });
        assert(seen.length === 2, "callback did not receive every entry");
        assert(seen[0].text === "first" && seen[1].text === "second", "callback order or bytes changed");
        assert(metadata.length === 2 && !("blob" in metadata[0]), "streaming mode retained extracted Blobs");
      });

      await test("rejects traversal and duplicate case-insensitive paths", async function () {
        let traversal = false;
        try { api.validatePath("../escape"); } catch (error) { traversal = true; }
        assert(traversal, "traversal path accepted");
        let duplicate = false;
        try {
          await api.create([
            { path: "manifest.json", blob: new Blob(["a"]) },
            { path: "MANIFEST.JSON", blob: new Blob(["b"]) }
          ], zip);
        } catch (error) { duplicate = /duplicate/.test(error.message); }
        assert(duplicate, "case-insensitive duplicate accepted");
      });

      await test("rejects archive size limit before extraction", async function () {
        let rejected = false;
        try {
          await api.create([{ path: "large.bin", blob: new Blob([new Uint8Array(32)]) }], zip,
            { limits: { maxEntryBytes: 16 } });
        } catch (error) { rejected = /size limit/.test(error.message); }
        assert(rejected, "entry size limit was not enforced");
      });

      await test("create and open share the archive size limit", async function () {
        assert(api.defaultLimits.maxArchiveBytes === 576 * 1024 * 1024, "archive limit mismatch");
        let rejected = false;
        try {
          await api.create([{ path: "a.bin", blob: new Blob([new Uint8Array(100)]) }], zip,
            { limits: { maxArchiveBytes: 10 } });
        } catch (error) { rejected = /size limit/.test(error.message); }
        assert(rejected, "created archive above restore limit was accepted");
      });

      await test("rejects invalid input archive", async function () {
        let rejected = false;
        try { await api.open(new Blob(["not a zip"]), zip); } catch (error) { rejected = true; }
        assert(rejected, "invalid ZIP was accepted");
      });
    } catch (error) {
      failed++;
      lines.push("FATAL  " + (error && error.stack || error));
    }

    lines.push("");
    lines.push("RESULT: " + passed + " passed, " + failed + " failed");
    output.textContent = lines.join("\n");
    button.disabled = false;
  });
})();