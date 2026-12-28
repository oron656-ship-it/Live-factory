(function (global) {
  "use strict";

  const DB_NAME = "live-factory-restore-staging-v1";
  const DB_VERSION = 1;
  const FACTORY_STORES = Object.freeze([
    "equipment", "versions", "blobs", "sources", "licenses", "meta"
  ]);

  function fail(message) {
    throw new Error("Restore staging: " + message);
  }

  function requireAccess() {
    const coordinator = global.LiveFactoryWriteCoordinator;
    if (!coordinator || !coordinator.canBackupRestore()) {
      fail("שחזור זמין רק בלשונית העריכה ובדפדפן שתומך ב-Web Locks.");
    }
    return coordinator;
  }

  function withStageLock(key, task) {
    const coordinator = requireAccess();
    return coordinator.withOperationLock("indexedDB:" + DB_NAME + ":" + key, task);
  }

  function validateStoreName(storeName) {
    if (FACTORY_STORES.indexOf(storeName) === -1) fail("unknown equipment-library store: " + storeName);
  }

  function openDb() {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) {
        reject(new Error("IndexedDB אינו נתמך בדפדפן זה."));
        return;
      }
      let request;
      let settled = false;
      function finish(error, db) {
        if (settled) {
          if (db) { try { db.close(); } catch (_) {} }
          return;
        }
        settled = true;
        if (error) reject(error);
        else resolve(db);
      }
      try {
        request = global.indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        finish(error);
        return;
      }
      request.onupgradeneeded = function (event) {
        const db = event.target.result;
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("localStorage")) {
          db.createObjectStore("localStorage", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("records")) {
          const records = db.createObjectStore("records", { keyPath: ["storeName", "key"] });
          records.createIndex("storeName", "storeName", { unique: false });
        }
      };
      request.onsuccess = function () {
        const db = request.result;
        db.onversionchange = function () { db.close(); };
        finish(null, db);
      };
      request.onerror = function () {
        finish(request.error || new Error("פתיחת מסד השחזור הזמני נכשלה."));
      };
      request.onblocked = function () {
        finish(new Error("מסד השחזור הזמני חסום על ידי לשונית אחרת. סגור חלונות אחרים ונסה שוב."));
      };
    });
  }

  function runTransaction(storeNames, mode, work) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        let transaction;
        let output;
        let explicitError = null;
        let settled = false;
        function finish(error, value) {
          if (settled) return;
          settled = true;
          try { db.close(); } catch (_) {}
          if (error) reject(error);
          else resolve(value);
        }
        try {
          transaction = db.transaction(storeNames, mode);
        } catch (error) {
          finish(error);
          return;
        }
        transaction.oncomplete = function () { finish(null, output); };
        transaction.onerror = function () {
          finish(explicitError || transaction.error || new Error("פעולת staging נכשלה."));
        };
        transaction.onabort = function () {
          finish(explicitError || transaction.error || new Error("פעולת staging בוטלה."));
        };
        try {
          work(transaction, function (value) { output = value; }, function (error) {
            explicitError = error || new Error("Staging transaction failed.");
            try { transaction.abort(); } catch (_) { finish(explicitError); }
          });
        } catch (error) {
          explicitError = error;
          try { transaction.abort(); } catch (_) { finish(error); }
        }
      });
    });
  }

  function peekSession() {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) { reject(new Error("IndexedDB אינו נתמך בדפדפן זה.")); return; }
      let request, databaseWasAbsent = false, settled = false;
      function finish(error, value, db) {
        if (settled) { if (db) { try { db.close(); } catch (_) {} } return; }
        settled = true;
        if (db) { try { db.close(); } catch (_) {} }
        if (error) reject(error); else resolve(value);
      }
      try { request = global.indexedDB.open(DB_NAME); }
      catch (error) { finish(error); return; }
      request.onupgradeneeded = function () {
        databaseWasAbsent = true;
        try { request.transaction.abort(); } catch (_) {}
      };
      request.onerror = function () {
        if (databaseWasAbsent) finish(null, null);
        else finish(request.error || new Error("לא ניתן לבדוק את מסד staging."));
      };
      request.onblocked = function () { finish(new Error("מסד staging חסום במהלך בדיקת התאוששות.")); };
      request.onsuccess = function () {
        const db = request.result;
        if (!db.objectStoreNames.contains("meta")) { finish(null, null, db); return; }
        let transaction;
        try { transaction = db.transaction(["meta"], "readonly"); }
        catch (error) { finish(error, null, db); return; }
        transaction.oncomplete = function () { finish(null, session, db); };
        transaction.onerror = function () { finish(transaction.error || new Error("קריאת session staging נכשלה."), null, db); };
        transaction.onabort = function () { finish(transaction.error || new Error("קריאת session staging בוטלה."), null, db); };
        let session = null;
        const item = transaction.objectStore("meta").get("session");
        item.onsuccess = function () { session = item.result || null; };
      };
    });
  }

  function begin(restoreId, metadata) {
    if (typeof restoreId !== "string" || !restoreId) return Promise.reject(new Error("מזהה שחזור לא תקין."));
    return withStageLock("begin", function () {
      return runTransaction(["meta", "localStorage", "records"], "readwrite", function (tx, setResult, abort) {
        const meta = tx.objectStore("meta");
        const current = meta.get("session");
        current.onsuccess = function () {
          const previous = current.result;
          if (previous && ["building", "prepared", "applying", "verifying", "rollback_required", "recovery_required"].indexOf(previous.status) !== -1) {
            abort(new Error("קיים שחזור קודם שלא הושלם. יש להשלים התאוששות לפני יצירת staging חדש."));
            return;
          }
          meta.clear();
          tx.objectStore("localStorage").clear();
          tx.objectStore("records").clear();
          const record = {
            key: "session",
            restoreId: restoreId,
            status: "building",
            startedAt: new Date().toISOString(),
            metadata: metadata || null
          };
          const request = meta.put(record);
          request.onsuccess = function () { setResult(record); };
        };
      });
    });
  }

  function addLocalStorageBatch(entries) {
    if (!Array.isArray(entries) || entries.length > 1000 ||
        entries.some(function (entry) {
          return !Array.isArray(entry) || entry.length !== 2 ||
            typeof entry[0] !== "string" || !entry[0] ||
            typeof entry[1] !== "string" || entry[0] === "live-factory:editor-lease:v1" || entry[0] === "live-factory:maintenance:v1";
        })) {
      return Promise.reject(new Error("אצוות LocalStorage אינה תקינה."));
    }
    return withStageLock("localStorage", function () {
      return runTransaction(["meta", "localStorage"], "readwrite", function (tx, setResult, abort) {
        const current = tx.objectStore("meta").get("session");
        current.onsuccess = function () {
          if (!current.result || current.result.status !== "building") {
            abort(new Error("אין session פעיל לכתיבה ל־staging."));
            return;
          }
          const target = tx.objectStore("localStorage");
          if (!entries.length) { setResult(0); return; }
          let completed = 0;
          entries.forEach(function (entry) {
            const request = target.add({ key: entry[0], rawValue: entry[1] });
            request.onsuccess = function () {
              completed++;
              if (completed === entries.length) setResult(completed);
            };
          });
        };
      });
    });
  }

  function addLocalStorage(key, rawValue) {
    return addLocalStorageBatch([[key, rawValue]]);
  }

  function addRecordsBatch(storeName, records) {
    try {
      validateStoreName(storeName);
      if (!Array.isArray(records) || records.length > 500 ||
          records.some(function (record) {
            return !record || record.key === undefined || record.key === null ||
              !Object.prototype.hasOwnProperty.call(record, "value");
          })) fail("record batch is invalid or exceeds 500 records");
    } catch (error) {
      return Promise.reject(error);
    }
    return withStageLock("records", function () {
      return runTransaction(["meta", "records"], "readwrite", function (tx, setResult, abort) {
        const current = tx.objectStore("meta").get("session");
        current.onsuccess = function () {
          if (!current.result || current.result.status !== "building") {
            abort(new Error("אין session פעיל לכתיבה ל־staging."));
            return;
          }
          if (!records.length) { setResult(0); return; }
          const target = tx.objectStore("records");
          let completed = 0;
          records.forEach(function (record) {
            const request = target.add({
              storeName: storeName,
              key: record.key,
              value: record.value
            });
            request.onsuccess = function () {
              completed++;
              if (completed === records.length) setResult(completed);
            };
          });
        };
      });
    });
  }

  function addRecord(storeName, key, value) {
    return addRecordsBatch(storeName, [{ key: key, value: value }]);
  }

  function setMeta(record) {
    if (!record || typeof record.key !== "string" || !record.key) {
      return Promise.reject(new Error("מפתח staging לא תקין."));
    }
    return withStageLock("meta", function () {
      return runTransaction(["meta"], "readwrite", function (tx, setResult) {
        const request = tx.objectStore("meta").put(record);
        request.onsuccess = function () { setResult(record.key); };
      });
    });
  }

  function getMeta(key) {
    requireAccess();
    return runTransaction(["meta"], "readonly", function (tx, setResult) {
      const request = tx.objectStore("meta").get(key);
      request.onsuccess = function () { setResult(request.result || null); };
    });
  }

  function listLocalStorage() {
    requireAccess();
    return runTransaction(["localStorage"], "readonly", function (tx, setResult) {
      const result = [];
      const request = tx.objectStore("localStorage").openCursor();
      request.onsuccess = function () {
        const cursor = request.result;
        if (!cursor) { setResult(result); return; }
        result.push(cursor.value);
        cursor.continue();
      };
    });
  }

  function countRecords(storeName) {
    try { validateStoreName(storeName); } catch (error) { return Promise.reject(error); }
    requireAccess();
    return runTransaction(["records"], "readonly", function (tx, setResult) {
      const request = tx.objectStore("records").index("storeName").count(storeName);
      request.onsuccess = function () { setResult(request.result); };
    });
  }

  function iterateRecords(storeName, visitor) {
    try {
      validateStoreName(storeName);
      if (typeof visitor !== "function") fail("record visitor must be a function");
    } catch (error) {
      return Promise.reject(error);
    }
    requireAccess();
    return runTransaction(["records"], "readonly", function (tx, setResult, abort) {
      const result = { count: 0 };
      const request = tx.objectStore("records").index("storeName").openCursor(global.IDBKeyRange.only(storeName));
      request.onsuccess = function () {
        const cursor = request.result;
        if (!cursor) { setResult(result); return; }
        try {
          const keepGoing = visitor(cursor.value);
          if (keepGoing && typeof keepGoing.then === "function") {
            abort(new Error("Record visitor must be synchronous while an IndexedDB cursor is active."));
            return;
          }
          result.count++;
          cursor.continue();
        } catch (error) {
          abort(error);
        }
      };
    });
  }

  function writeSnapshot(restoreId, snapshot) {
    if (!snapshot || !Array.isArray(snapshot.localStorage) || !snapshot.stores) {
      return Promise.reject(new Error("Snapshot staging input is invalid."));
    }
    return withStageLock("write-snapshot", function () {
      return runTransaction(["meta", "localStorage", "records"], "readwrite", function (tx, setResult, abort) {
        const meta = tx.objectStore("meta");
        const current = meta.get("session");
        current.onsuccess = function () {
          const session = current.result;
          if (!session || session.restoreId !== restoreId || session.status !== "building") {
            abort(new Error("Staging session is not ready for snapshot data."));
            return;
          }
          const localStore = tx.objectStore("localStorage");
          const recordStore = tx.objectStore("records");
          localStore.clear();
          recordStore.clear();
          try {
            snapshot.localStorage.forEach(function (entry) {
              if (!Array.isArray(entry) || entry.length !== 2 ||
                  typeof entry[0] !== "string" || typeof entry[1] !== "string" ||
                  entry[0] === "live-factory:editor-lease:v1" || entry[0] === "live-factory:maintenance:v1") {
                throw new Error("Invalid LocalStorage entry in staging snapshot.");
              }
              localStore.add({ key: entry[0], rawValue: entry[1] });
            });
            FACTORY_STORES.forEach(function (storeName) {
              const rows = snapshot.stores[storeName];
              if (!Array.isArray(rows)) throw new Error("Missing staging store: " + storeName);
              const keyPath = storeName === "meta" ? "key" : "id";
              rows.forEach(function (value) {
                const key = value && value[keyPath];
                if (typeof key !== "string" || !key) {
                  throw new Error("Missing primary key in staging store: " + storeName);
                }
                recordStore.add({ storeName: storeName, key: key, value: value });
              });
            });
          } catch (error) {
            abort(error);
            return;
          }
          session.status = "prepared";
          session.updatedAt = new Date().toISOString();
          session.recordCounts = FACTORY_STORES.reduce(function (counts, storeName) {
            counts[storeName] = snapshot.stores[storeName].length;
            return counts;
          }, {});
          session.localStorageCount = snapshot.localStorage.length;
          const update = meta.put(session);
          update.onsuccess = function () { setResult(session); };
        };
      });
    });
  }

  function readSnapshot(restoreId) {
    requireAccess();
    return runTransaction(["meta", "localStorage", "records"], "readonly", function (tx, setResult, abort) {
      const result = {
        localStorage: [],
        storeNames: FACTORY_STORES.slice(),
        stores: FACTORY_STORES.reduce(function (out, name) { out[name] = []; return out; }, {})
      };
      const metaRequest = tx.objectStore("meta").get("session");
      metaRequest.onsuccess = function () {
        const session = metaRequest.result;
        if (!session || session.restoreId !== restoreId || session.status === "building") {
          abort(new Error("Staging snapshot is missing or incomplete."));
          return;
        }
        result.stagingSession = session;
        setResult(result);
      };
      const localRequest = tx.objectStore("localStorage").openCursor();
      localRequest.onsuccess = function () {
        const cursor = localRequest.result;
        if (!cursor) return;
        result.localStorage.push([cursor.value.key, cursor.value.rawValue]);
        cursor.continue();
      };
      const recordsRequest = tx.objectStore("records").openCursor();
      recordsRequest.onsuccess = function () {
        const cursor = recordsRequest.result;
        if (!cursor) return;
        const row = cursor.value;
        if (!result.stores[row.storeName]) {
          abort(new Error("Unknown store in staging database."));
          return;
        }
        result.stores[row.storeName].push(row.value);
        cursor.continue();
      };
    });
  }

  function setStatus(restoreId, status, patch) {
    const allowed = ["building", "prepared", "applying", "verifying", "completed",
      "rollback_required", "rolled_back", "recovery_required"];
    if (allowed.indexOf(status) === -1) return Promise.reject(new Error("Invalid staging status."));
    return withStageLock("status", function () {
      return runTransaction(["meta"], "readwrite", function (tx, setResult, abort) {
        const store = tx.objectStore("meta");
        const request = store.get("session");
        request.onsuccess = function () {
          const session = request.result;
          if (!session || session.restoreId !== restoreId) {
            abort(new Error("Staging session does not match the restore operation."));
            return;
          }
          session.status = status;
          session.updatedAt = new Date().toISOString();
          if (patch && typeof patch === "object") {
            Object.keys(patch).forEach(function (key) {
              if (key !== "key" && key !== "restoreId" && key !== "status" && key !== "updatedAt") {
                session[key] = patch[key];
              }
            });
          }
          const update = store.put(session);
          update.onsuccess = function () { setResult(session); };
        };
      });
    });
  }

  function clear() {
    return withStageLock("clear", function () {
      return runTransaction(["meta", "localStorage", "records"], "readwrite", function (tx, setResult, abort) {
        const meta = tx.objectStore("meta");
        const current = meta.get("session");
        current.onsuccess = function () {
          const previous = current.result;
          if (previous && ["building", "prepared", "applying", "verifying", "rollback_required", "recovery_required"].indexOf(previous.status) !== -1) {
            abort(new Error("לא ניתן למחוק staging של שחזור שלא הושלם."));
            return;
          }
          meta.clear();
          tx.objectStore("localStorage").clear();
          tx.objectStore("records").clear();
          setResult(true);
        };
      });
    });
  }

  global.LiveFactoryRestoreStaging = Object.freeze({
    dbName: DB_NAME,
    dbVersion: DB_VERSION,
    factoryStores: FACTORY_STORES,
    begin: begin,
    peekSession: peekSession,
    addLocalStorage: addLocalStorage,
    addLocalStorageBatch: addLocalStorageBatch,
    addRecord: addRecord,
    addRecordsBatch: addRecordsBatch,
    writeSnapshot: writeSnapshot,
    readSnapshot: readSnapshot,
    setStatus: setStatus,
    setMeta: setMeta,
    getMeta: getMeta,
    listLocalStorage: listLocalStorage,
    countRecords: countRecords,
    iterateRecords: iterateRecords,
    clear: clear
  });
})(window);
