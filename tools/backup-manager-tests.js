(function () {
  "use strict";
  var output = document.getElementById("result");
  var button = document.getElementById("run");

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  button.addEventListener("click", async function () {
    button.disabled = true;
    var original = {};
    [
      "LiveFactoryWriteCoordinator", "LiveFactoryBackupSnapshot",
      "LiveFactoryBackupSerializer", "LiveFactoryBackupIntegrity",
      "LiveFactoryBackupArchive", "LiveFactoryBackupStore", "zipjs"
    ].forEach(function (key) { original[key] = window[key]; });

    var records = [];
    var recoveryRows = [];
    var archiveEntries = new WeakMap();
    var failValidation = false;
    var failDelete = false;
    function reset() { records = []; recoveryRows = []; failValidation = false; failDelete = false; }
    var snapshot = {
      localStorage: [["live-factory-test", "raw-value"]],
      storeNames: ["equipment", "versions", "blobs", "sources", "licenses", "meta"],
      stores: { equipment: [{ id: "eq-1" }], versions: [], blobs: [], sources: [], licenses: [], meta: [] }
    };
    window.LiveFactoryWriteCoordinator = {
      canBackupRestore: function () { return true; },
      flushWrites: async function () { return true; },
      assertNoWriteErrors: function () { return true; },
      withWriteLock: async function (key, task) { return task(); }
    };
    window.LiveFactoryBackupSnapshot = {
      libraryStores: snapshot.storeNames,
      capture: async function () { return snapshot; }
    };
    window.LiveFactoryBackupSerializer = {
      encode: function () { return { payload: { format: "test-payload" }, binaries: [] }; },
      decode: async function () { return snapshot; }
    };
    window.LiveFactoryBackupIntegrity = {
      algorithm: "SHA-256-CHUNKED-v1",
      hashBlob: async function (blob) { return { algorithm: this.algorithm, size: blob.size, root: "size-" + blob.size }; },
      verifyBlob: async function (blob, record) { return blob.size === record.size && record.root === "size-" + blob.size; }
    };
    window.LiveFactoryBackupArchive = {
      create: async function (entries) {
        var blob = new Blob([new Uint8Array(32)], { type: "application/zip" });
        archiveEntries.set(blob, entries);
        return blob;
      },
      open: async function (blob, zip, options) {
        if (failValidation) throw new Error("simulated archive validation failure");
        var entries = archiveEntries.get(blob) || [];
        for (var i = 0; i < entries.length; i++) {
          await options.onEntry({ path: entries[i].path, blob: entries[i].blob });
        }
        return entries.map(function (entry) { return { path: entry.path, size: entry.blob.size }; });
      }
    };
    window.zipjs = {};
    window.LiveFactoryBackupStore = {
      addBackup: async function (record) { records.push(record); },
      getBackup: async function (id) { return records.find(function (record) { return record.id === id; }) || null; },
      markBackupValid: async function (id, integrity) {
        var record = records.find(function (item) { return item.id === id; });
        if (!record || record.status !== "building") throw new Error("missing building record");
        record.status = "valid";
        record.integrity = integrity;
        return { id: id, status: "valid", type: record.type };
      },
      listBackups: async function () {
        return records.map(function (record) {
          return { id: record.id, type: record.type, status: record.status, createdAt: record.createdAt };
        });
      },
      listRecovery: async function () { return recoveryRows.slice(); },
      deleteBackup: async function (id, options) {
        if (failDelete) throw new Error("simulated delete failure");
        records = records.filter(function (record) { return record.id !== id; });
      }
    };

    var lines = [], passed = 0, failed = 0;
    async function test(name, fn) {
      try { await fn(); passed++; lines.push("PASS " + name); }
      catch (error) { failed++; lines.push("FAIL " + name + " — " + (error.message || error)); }
      output.textContent = lines.join("\n");
    }

    try {
      await test("creates a validated full backup", async function () {
        reset();
        var result = await window.LiveFactoryBackupManager.createBackup();
        assert(result.backup.status === "valid", "backup not marked valid");
        assert(records.length === 1 && records[0].archive instanceof Blob, "archive not stored");
      });
      await test("retains the newest three regular full backups", async function () {
        reset();
        for (var i = 0; i < 3; i++) {
          records.push({ id: "old-" + i, type: "regular", status: "valid",
            createdAt: "2026-01-0" + (i + 1), archive: new Blob(["old"]) });
        }
        await window.LiveFactoryBackupManager.createBackup();
        var regular = records.filter(function (record) { return record.type === "regular" && record.status === "valid"; });
        assert(regular.length === 3, "retention did not keep exactly three regular backups");
      });
      await test("protection backup is not counted in regular retention", async function () {
        reset();
        records.push({ id: "protect-1", type: "protection", status: "valid",
          createdAt: "2026-01-01", archive: new Blob(["protect"]) });
        for (var i = 0; i < 3; i++) {
          records.push({ id: "old-" + i, type: "regular", status: "valid",
            createdAt: "2026-01-0" + (i + 1), archive: new Blob(["old"]) });
        }
        await window.LiveFactoryBackupManager.createBackup();
        assert(records.some(function (record) { return record.id === "protect-1"; }), "protection backup was deleted");
      });
      await test("retains three newest protection backups and pins active recovery backups", async function () {
        reset();
        for (var i = 1; i <= 4; i++) {
          records.push({ id: "protect-old-" + i, type: "protection", status: "valid",
            createdAt: "2026-01-0" + i, archive: new Blob(["protect"]) });
        }
        recoveryRows.push({ restoreId: "restore-pending", status: "applying",
          protectionBackupId: "protect-old-1" });
        var result = await window.LiveFactoryBackupManager.createBackup({ type: "protection" });
        assert(result.backup.type === "protection", "new protection backup was not created");
        var protections = records.filter(function (record) { return record.type === "protection" && record.status === "valid"; });
        assert(protections.length === 4, "expected newest three plus one pinned active-recovery backup");
        assert(records.some(function (record) { return record.id === "protect-old-1"; }), "active recovery protection backup was deleted");
        assert(!records.some(function (record) { return record.id === "protect-old-2"; }), "obsolete unpinned protection backup was retained");
      });
      await test("failed validation removes only the temporary building backup", async function () {
        reset();
        records.push({ id: "last-good", type: "regular", status: "valid",
          createdAt: "2026-01-01", archive: new Blob(["good"]) });
        failValidation = true;
        var rejected = false;
        try { await window.LiveFactoryBackupManager.createBackup(); } catch (_) { rejected = true; }
        assert(rejected, "validation failure was ignored");
        assert(records.length === 1 && records[0].id === "last-good", "last good backup was changed");
      });
      await test("foreign LocalStorage key in archive is rejected", async function () {
        reset();
        var saved = snapshot.localStorage;
        snapshot.localStorage = [["evil-key", "x"]];
        var rejected = false;
        try { await window.LiveFactoryBackupManager.createBackup(); } catch (_) { rejected = true; }
        snapshot.localStorage = saved;
        assert(rejected, "foreign LocalStorage key was accepted");
      });
      await test("retention cleanup failure preserves the newly validated backup", async function () {
        reset();
        for (var i = 0; i < 3; i++) {
          records.push({ id: "old-" + i, type: "regular", status: "valid",
            createdAt: "2026-01-0" + (i + 1), archive: new Blob(["old"]) });
        }
        failDelete = true;
        var result = await window.LiveFactoryBackupManager.createBackup();
        assert(result.backup.status === "valid", "new backup not valid");
        assert(records.some(function (record) { return record.id === result.backup.id; }), "new backup was removed");
        assert(result.warnings.length === 1, "cleanup warning missing");
      });
    } finally {
      Object.keys(original).forEach(function (key) {
        if (original[key] === undefined) delete window[key];
        else window[key] = original[key];
      });
      button.disabled = false;
    }
    lines.push("");
    lines.push("RESULT: " + passed + " passed, " + failed + " failed");
    output.textContent = lines.join("\n");
  });
})();
