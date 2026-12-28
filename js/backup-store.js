(function (global) {
  "use strict";

  const DB_NAME = "live-factory-backup-v1";
  const DB_VERSION = 1;
  const BACKUP_STORES = Object.freeze(["backups", "meta", "recovery"]);
  const RECOVERY_STATUSES = new Set([
    "prepared", "applying", "verifying", "completed",
    "rollback_required", "rolled_back", "recovery_required"
  ]);

  function fail(message) {
    throw new Error("Backup store: " + message);
  }

  function requireAccess() {
    const coordinator = global.LiveFactoryWriteCoordinator;
    if (!coordinator || !coordinator.canBackupRestore()) {
      fail("גיבוי ושחזור זמינים רק בלשונית העריכה ובדפדפן שתומך ב-Web Locks.");
    }
    return coordinator;
  }

  function withBackupLock(key, task) {
    const coordinator = requireAccess();
    return coordinator.withOperationLock("indexedDB:" + DB_NAME + ":" + key, task);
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
        if (!db.objectStoreNames.contains("backups")) {
          const backups = db.createObjectStore("backups", { keyPath: "id" });
          backups.createIndex("createdAt", "createdAt", { unique: false });
          backups.createIndex("status", "status", { unique: false });
          backups.createIndex("type", "type", { unique: false });
        }
        if (!db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("recovery")) {
          const recovery = db.createObjectStore("recovery", { keyPath: "restoreId" });
          recovery.createIndex("status", "status", { unique: false });
          recovery.createIndex("updatedAt", "updatedAt", { unique: false });
        }
      };
      request.onsuccess = function () {
        const db = request.result;
        db.onversionchange = function () { db.close(); };
        finish(null, db);
      };
      request.onerror = function () {
        finish(request.error || new Error("פתיחת מסד הגיבויים נכשלה."));
      };
      request.onblocked = function () {
        finish(new Error("מסד הגיבויים חסום על ידי לשונית אחרת. סגור חלונות אחרים ונסה שוב."));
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
          finish(explicitError || transaction.error || new Error("פעולת מסד הגיבויים נכשלה."));
        };
        transaction.onabort = function () {
          finish(explicitError || transaction.error || new Error("פעולת מסד הגיבויים בוטלה."));
        };

        try {
          work(transaction, function (value) { output = value; }, function (error) {
            explicitError = error || new Error("Backup transaction failed.");
            try { transaction.abort(); } catch (_) { finish(explicitError); }
          });
        } catch (error) {
          explicitError = error;
          try { transaction.abort(); } catch (_) { finish(error); }
        }
      });
    });
  }

  function copyBackupMetadata(record) {
    return {
      id: record.id,
      type: record.type,
      status: record.status,
      createdAt: record.createdAt,
      appVersion: record.appVersion,
      format: record.format,
      formatVersion: record.formatVersion,
      size: record.size,
      recordCounts: record.recordCounts,
      integrity: record.integrity,
      source: record.source || "local"
    };
  }

  function validateBackupRecord(record) {
    if (!record || typeof record.id !== "string" || !record.id ||
        record.status !== "building" ||
        !["regular", "protection"].includes(record.type) ||
        !(record.archive instanceof Blob) || !Number.isSafeInteger(record.size) ||
        record.size <= 0 || record.archive.size !== record.size) {
      fail("רשומת גיבוי לא תקינה.");
    }
  }

  function addBackup(record) {
    validateBackupRecord(record);
    return withBackupLock("backups", function () {
      return runTransaction(["backups"], "readwrite", function (tx, setResult) {
        const request = tx.objectStore("backups").add(record);
        request.onsuccess = function () { setResult(record.id); };
      });
    });
  }

  function getBackup(id) {
    requireAccess();
    if (typeof id !== "string" || !id) return Promise.reject(new Error("מזהה גיבוי לא תקין."));
    return runTransaction(["backups"], "readonly", function (tx, setResult) {
      const request = tx.objectStore("backups").get(id);
      request.onsuccess = function () { setResult(request.result || null); };
    });
  }

  function listBackups() {
    requireAccess();
    return runTransaction(["backups"], "readonly", function (tx, setResult) {
      const result = [];
      const request = tx.objectStore("backups").openCursor();
      request.onsuccess = function () {
        const cursor = request.result;
        if (!cursor) {
          result.sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
          setResult(result);
          return;
        }
        result.push(copyBackupMetadata(cursor.value));
        cursor.continue();
      };
    });
  }

  function markBackupValid(id, integrity) {
    return withBackupLock("backups", function () {
      return runTransaction(["backups"], "readwrite", function (tx, setResult, abort) {
        const store = tx.objectStore("backups");
        const request = store.get(id);
        request.onsuccess = function () {
          const record = request.result;
          if (!record || record.status !== "building") {
            abort(new Error("לא ניתן לאשר גיבוי שאינו במצב בנייה."));
            return;
          }
          record.status = "valid";
          record.integrity = integrity;
          record.validatedAt = new Date().toISOString();
          const put = store.put(record);
          put.onsuccess = function () { setResult(copyBackupMetadata(record)); };
        };
      });
    });
  }

  function deleteBackup(id, options) {
    options = options || {};
    return withBackupLock("backups", function () {
      return runTransaction(["backups"], "readwrite", function (tx, setResult, abort) {
        const store = tx.objectStore("backups");
        const request = store.get(id);
        request.onsuccess = function () {
          const record = request.result;
          if (!record) { setResult(false); return; }
          if (record.type === "protection" && options.allowProtection !== true) {
            abort(new Error("גיבוי הגנה אינו נמחק כחלק ממחיקת גיבויים רגילה."));
            return;
          }
          if (record.status === "building" && options.allowBuilding !== true) {
            abort(new Error("לא ניתן למחוק גיבוי זמני ללא אישור ניקוי מפורש."));
            return;
          }
          const remove = store.delete(id);
          remove.onsuccess = function () { setResult(true); };
        };
      });
    });
  }

  function listRecovery() {
    if (!global.indexedDB) return Promise.resolve([]);
    return runTransaction(["recovery"], "readonly", function (tx, setResult) {
      const result = [];
      const request = tx.objectStore("recovery").openCursor();
      request.onsuccess = function () {
        const cursor = request.result;
        if (!cursor) { setResult(result); return; }
        result.push(cursor.value);
        cursor.continue();
      };
    });
  }

  function getRecovery(restoreId) {
    return runTransaction(["recovery"], "readonly", function (tx, setResult) {
      const request = tx.objectStore("recovery").get(restoreId);
      request.onsuccess = function () { setResult(request.result || null); };
    });
  }

  function putRecovery(record) {
    if (!record || typeof record.restoreId !== "string" || !record.restoreId ||
        !RECOVERY_STATUSES.has(record.status) || !record.startedAt || !record.updatedAt) {
      return Promise.reject(new Error("רשומת התאוששות לא תקינה."));
    }
    return withBackupLock("recovery", function () {
      return runTransaction(["recovery"], "readwrite", function (tx, setResult) {
        const request = tx.objectStore("recovery").put(record);
        request.onsuccess = function () { setResult(record.restoreId); };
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

  function peekRecovery() {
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
        if (databaseWasAbsent) finish(null, []);
        else finish(request.error || new Error("לא ניתן לבדוק יומן התאוששות."));
      };
      request.onblocked = function () { finish(new Error("מסד הגיבויים חסום במהלך בדיקת התאוששות.")); };
      request.onsuccess = function () {
        const db = request.result;
        if (!db.objectStoreNames.contains("recovery")) { finish(null, [], db); return; }
        let transaction, rows = [];
        try { transaction = db.transaction(["recovery"], "readonly"); }
        catch (error) { finish(error, null, db); return; }
        transaction.oncomplete = function () { finish(null, rows, db); };
        transaction.onerror = function () { finish(transaction.error || new Error("קריאת יומן התאוששות נכשלה."), null, db); };
        transaction.onabort = function () { finish(transaction.error || new Error("קריאת יומן התאוששות בוטלה."), null, db); };
        const cursor = transaction.objectStore("recovery").openCursor();
        cursor.onsuccess = function () {
          const item = cursor.result;
          if (!item) return;
          rows.push(item.value);
          item.continue();
        };
      };
    });
  }

  function setMeta(record) {
    if (!record || typeof record.key !== "string" || !record.key) {
      return Promise.reject(new Error("מפתח metadata לא תקין."));
    }
    return withBackupLock("meta", function () {
      return runTransaction(["meta"], "readwrite", function (tx, setResult) {
        const request = tx.objectStore("meta").put(record);
        request.onsuccess = function () { setResult(record.key); };
      });
    });
  }

  global.LiveFactoryBackupStore = Object.freeze({
    dbName: DB_NAME,
    dbVersion: DB_VERSION,
    stores: BACKUP_STORES,
    requireAccess: requireAccess,
    addBackup: addBackup,
    getBackup: getBackup,
    listBackups: listBackups,
    markBackupValid: markBackupValid,
    deleteBackup: deleteBackup,
    listRecovery: listRecovery,
    peekRecovery: peekRecovery,
    getRecovery: getRecovery,
    putRecovery: putRecovery,
    getMeta: getMeta,
    setMeta: setMeta
  });
})(window);
