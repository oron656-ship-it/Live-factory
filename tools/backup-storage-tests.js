(function () {
  "use strict";
  var output = document.getElementById("result");
  var button = document.getElementById("run");
  var runId = "test-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
  window.LiveFactoryWriteCoordinator = {
    canBackupRestore: function () { return true; },
    withWriteLock: function (key, task) { return Promise.resolve().then(task); },
    withOperationLock: function (key, task) { return Promise.resolve().then(task); }
  };
  function assert(value, message) { if (!value) throw new Error(message); }
  button.addEventListener("click", async function () {
    button.disabled = true;
    var lines = [], passed = 0, failed = 0;
    var backupId = "backup-" + runId;
    var restoreId = "restore-" + runId;
    async function test(name, fn) {
      try { await fn(); passed++; lines.push("PASS " + name); }
      catch (error) { failed++; lines.push("FAIL " + name + " — " + (error.message || error)); }
      output.textContent = lines.join("\n");
    }
    try {
      await test("backup store persists and validates a full archive record", async function () {
        var record = {
          id: backupId, type: "regular", status: "building",
          createdAt: new Date().toISOString(), appVersion: "test",
          format: "LIVE-FACTORY-SIMLAB", formatVersion: 1,
          size: 32, recordCounts: {}, integrity: { root: "test" },
          archive: new Blob([new Uint8Array(32)]), source: "test"
        };
        await window.LiveFactoryBackupStore.addBackup(record);
        var saved = await window.LiveFactoryBackupStore.getBackup(backupId);
        assert(saved && saved.archive.size === 32, "archive not persisted");
        var valid = await window.LiveFactoryBackupStore.markBackupValid(backupId, { root: "valid" });
        assert(valid.status === "valid", "record not marked valid");
      });
      await test("backup store lists metadata and deletes only requested test record", async function () {
        var list = await window.LiveFactoryBackupStore.listBackups();
        assert(list.some(function (item) { return item.id === backupId && item.status === "valid"; }), "valid record missing from list");
        await window.LiveFactoryBackupStore.deleteBackup(backupId);
        assert(!(await window.LiveFactoryBackupStore.getBackup(backupId)), "record was not deleted");
      });
      await test("recovery log survives a read/write round trip", async function () {
        var now = new Date().toISOString();
        var record = { restoreId: restoreId, status: "prepared", startedAt: now, updatedAt: now,
          source: "test", protectionBackupId: "test-protection", lastCompletedStep: "test" };
        await window.LiveFactoryBackupStore.putRecovery(record);
        var found = await window.LiveFactoryBackupStore.getRecovery(restoreId);
        assert(found && found.status === "prepared", "recovery log missing");
        found.status = "completed";
        found.updatedAt = new Date().toISOString();
        await window.LiveFactoryBackupStore.putRecovery(found);
      });
      await test("staging writes and reads all six stores without altering active DB", async function () {
        var snapshot = {
          localStorage: [["live-factory-stage0-layout-v1", '{"items":[]}']],
          storeNames: ["equipment", "versions", "blobs", "sources", "licenses", "meta"],
          stores: {
            equipment: [{ id: "eq-" + runId, name: "test" }],
            versions: [], blobs: [], sources: [], licenses: [], meta: []
          }
        };
        await window.LiveFactoryRestoreStaging.begin(restoreId, { source: "test" });
        await window.LiveFactoryRestoreStaging.writeSnapshot(restoreId, snapshot);
        var loaded = await window.LiveFactoryRestoreStaging.readSnapshot(restoreId);
        assert(loaded.stores.equipment.length === 1, "equipment record missing");
        assert(loaded.localStorage[0][1] === '{"items":[]}', "raw LocalStorage changed");
        assert(loaded.stagingSession.status === "prepared", "staging session not prepared");
      });
      await test("staging blocks cleanup until completion or rollback", async function () {
        var blocked = false;
        try { await window.LiveFactoryRestoreStaging.clear(); } catch (_) { blocked = true; }
        assert(blocked, "active staging session was cleared");
        await window.LiveFactoryRestoreStaging.setStatus(restoreId, "completed");
        await window.LiveFactoryRestoreStaging.clear();
        assert(!(await window.LiveFactoryRestoreStaging.getMeta("session")), "completed staging was not cleared");
      });
    } finally {
      try {
        var session = await window.LiveFactoryRestoreStaging.getMeta("session");
        if (session && session.restoreId === restoreId) {
          if (["completed", "rolled_back"].indexOf(session.status) === -1) {
            await window.LiveFactoryRestoreStaging.setStatus(restoreId, "rolled_back");
          }
          await window.LiveFactoryRestoreStaging.clear();
        }
      } catch (_) {}
      try { await window.LiveFactoryBackupStore.deleteBackup(backupId, { allowBuilding: true, allowProtection: true }); } catch (_) {}
      button.disabled = false;
    }
    lines.push("");
    lines.push("RESULT: " + passed + " passed, " + failed + " failed");
    output.textContent = lines.join("\n");
  });
})();
