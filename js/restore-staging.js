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

  function addLocalStorage(key, rawValue) {
    if (typeof key !== "string" || !key || typeof rawValue !== "string") {
      return Promise.reject(new Error("רשומת LocalStorage לא תקינה."));
    }
    return withStageLock("localStorage", function () {
      return runTransaction(["meta", "localStorage"], "readwrite", function (tx, setResult, abort) {
        const current = tx.objectStore("meta").get("session");
        current.onsuccess = function () {
          if (!current.result || current.result.status !== "building") {
            abort(new Error("אין session פעיל לכתיבה ל־staging."));
            return;
          }
          const request = tx.objectStore("localStorage").add({ key: key, rawValue: rawValue });
          request.onsuccess = function () { setResult(key); };
        };
      });
    });
  }

  function addRecord(storeName, key, value) {
    try {
      validateStoreName(storeName);
      if (key === undefined || key === null) fail("record primary key is missing");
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
          const record = { storeName: storeName, key: key, value: value };
          const request = tx.objectStore("records").add(record);
          request.onsuccess = function () { setResult({ storeName: storeName, key: key }); };
        };
      });
    });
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
    addLocalStorage: addLocalStorage,
    addRecord: addRecord,
    setMeta: setMeta,
    getMeta: getMeta,
    listLocalStorage: listLocalStorage,
    countRecords: countRecords,
    iterateRecords: iterateRecords,
    clear: clear
  });
})(window);
