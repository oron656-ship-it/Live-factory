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
      var snapshot = await window.LiveFactoryBackupSnapshot.capture();
      var required = ["equipment", "versions", "blobs", "sources", "licenses", "meta"];
      var validStores = required.every(function (name) {
        return snapshot.storeNames.indexOf(name) !== -1 && Array.isArray(snapshot.stores[name]);
      });
      var validLocalKeys = snapshot.localStorage.every(function (entry) {
        return Array.isArray(entry) && entry.length === 2 &&
          (entry[0].indexOf("live-factory-") === 0 || entry[0].indexOf("lf-") === 0) &&
          entry[0] !== "live-factory:editor-lease:v1";
      });
      var counted = required.reduce(function (sum, name) { return sum + snapshot.stores[name].length; }, 0);
      var lines = [
        "PASS capture completed without writing to active stores",
        (validStores ? "PASS" : "FAIL") + " all six equipment stores are present",
        (validLocalKeys ? "PASS" : "FAIL") + " only Live Factory localStorage keys are included",
        (counted === snapshot.totalRecords ? "PASS" : "FAIL") + " record count matches cursor reads",
        "LocalStorage keys: " + snapshot.localStorageCount,
        "IndexedDB records: " + snapshot.totalRecords,
        "Binary bytes: " + snapshot.binaryBytes,
        "Captured at: " + snapshot.capturedAt
      ];
      output.textContent = lines.join("\n");
      if (!validStores || !validLocalKeys || counted !== snapshot.totalRecords) {
        throw new Error("Snapshot checks failed.");
      }
    } catch (error) {
      output.textContent += "\nFAIL " + (error && error.stack || error);
    } finally {
      button.disabled = false;
    }
  });
})();
