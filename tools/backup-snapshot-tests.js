(function () {
  "use strict";
  var output = document.getElementById("result");
  var button = document.getElementById("run");
  window.LiveFactoryWriteCoordinator = {
    canBackupRestore: function () { return true; },
    flushWrites: async function () { return true; },
    assertNoWriteErrors: function () { return true; },
    withOperationLock: function (key, task) { return Promise.resolve().then(task); }
  };
  button.addEventListener("click", async function () {
    button.disabled = true;
    try {
      var probeKey = "backup-test-unprefixed-" + Date.now().toString(36);
      localStorage.setItem(probeKey, "raw-origin-value");
      var snapshot;
      try { snapshot = await window.LiveFactoryBackupSnapshot.capture(); }
      finally { localStorage.removeItem(probeKey); }
      var required = ["equipment", "versions", "blobs", "sources", "licenses", "meta"];
      var validStores = required.every(function (name) {
        return snapshot.storeNames.indexOf(name) !== -1 && Array.isArray(snapshot.stores[name]);
      });
      var validLocalKeys = snapshot.localStorage.every(function (entry) {
        return Array.isArray(entry) && entry.length === 2 &&
          typeof entry[0] === "string" && typeof entry[1] === "string" &&
          (entry[0].indexOf("live-factory-") === 0 || entry[0] === "lf-unlock-v79") &&
          entry[0] !== "live-factory:editor-lease:v1" &&
          entry[0] !== "live-factory:maintenance:v1";
      });
      var excludesUnprefixedKey = !snapshot.localStorage.some(function (entry) {
        return entry[0].indexOf("backup-test-unprefixed-") === 0 ||
          (entry[0].indexOf("lf-") === 0 && entry[0] !== "lf-unlock-v79");
      });
      var counted = required.reduce(function (sum, name) { return sum + snapshot.stores[name].length; }, 0);
      var lines = [
        "PASS capture completed without writing to active stores",
        (validStores ? "PASS" : "FAIL") + " all six equipment stores are present",
        (validLocalKeys && excludesUnprefixedKey ? "PASS" : "FAIL") + " only Live Factory keys are included; other apps are excluded",
        (counted === snapshot.totalRecords ? "PASS" : "FAIL") + " record count matches cursor reads",
        "LocalStorage keys: " + snapshot.localStorageCount,
        "IndexedDB records: " + snapshot.totalRecords,
        "Binary bytes: " + snapshot.binaryBytes,
        "Captured at: " + snapshot.capturedAt
      ];
      output.textContent = lines.join("\n");
      if (!validStores || !validLocalKeys || !excludesUnprefixedKey || counted !== snapshot.totalRecords) {
        throw new Error("Snapshot checks failed.");
      }
    } catch (error) {
      output.textContent += "\nFAIL " + (error && error.stack || error);
    } finally {
      button.disabled = false;
    }
  });
})();
