(function () {
  "use strict";
  var api = window.LiveFactoryBackupIntegrity;
  var output = document.getElementById("result");
  var button = document.getElementById("run");
  function assert(condition, message) { if (!condition) throw new Error(message); }
  async function run() {
    button.disabled = true;
    var lines = [], passed = 0, failed = 0;
    async function test(name, fn) {
      try { await fn(); lines.push("PASS " + name); passed++; }
      catch (error) { lines.push("FAIL " + name + ": " + (error.message || error)); failed++; }
    }
    await test("chunked SHA-256 round trip", async function () {
      var blob = new Blob(["alpha", "beta", "gamma"]);
      var record = await api.hashBlob(blob, { chunkSize: 65536 });
      assert(record.algorithm === api.algorithm, "wrong algorithm");
      assert(await api.verifyBlob(blob, record), "valid blob did not verify");
    });
    await test("detects changed bytes", async function () {
      var record = await api.hashBlob(new Blob(["original"]), { chunkSize: 65536 });
      assert(!(await api.verifyBlob(new Blob(["tampered"]), record)), "tampering was not detected");
    });
    await test("detects changed size", async function () {
      var record = await api.hashBlob(new Blob(["1234"]), { chunkSize: 65536 });
      assert(!(await api.verifyBlob(new Blob(["12345"]), record)), "size mismatch was accepted");
    });
    await test("handles empty blobs", async function () {
      var blob = new Blob([]);
      var record = await api.hashBlob(blob, { chunkSize: 65536 });
      assert(record.chunkHashes.length === 0, "empty blob should have no chunks");
      assert(await api.verifyBlob(blob, record), "empty blob did not verify");
    });
    await test("rejects malformed integrity records", async function () {
      var rejected = false;
      try { await api.verifyBlob(new Blob(["x"]), { algorithm: "SHA-1", size: 1, chunkSize: 65536, chunkHashes: [], root: "bad" }); }
      catch (_) { rejected = true; }
      assert(rejected, "malformed record was accepted");
    });
    lines.push("");
    lines.push("RESULT: " + passed + " passed, " + failed + " failed");
    output.textContent = lines.join("\n");
    button.disabled = false;
  }
  button.addEventListener("click", function () {
    run().catch(function (error) {
      output.textContent += "\nFATAL: " + (error && error.stack || error);
      button.disabled = false;
    });
  });
})();
