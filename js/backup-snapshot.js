(function (global) {
  "use strict";

  var LIBRARY_DB = "live-factory-equipment-library";
  var LIBRARY_STORES = ["equipment", "versions", "blobs", "sources", "licenses", "meta"];
  var FALLBACK_LEASE_KEY = "live-factory:editor-lease:v1";
  var MAINTENANCE_KEY = "live-factory:maintenance:v1";
  var LOCAL_STORAGE_PREFIXES = ["live-factory-", "lf-"];
  var MAX_RECORDS = 200000;
  var MAX_BINARY_BYTES = 512 * 1024 * 1024;

  function fail(message) {
    throw new Error("Backup snapshot: " + message);
  }

  function requireCoordinator() {
    var coordinator = global.LiveFactoryWriteCoordinator;
    if (!coordinator || !coordinator.canBackupRestore()) {
      fail("גיבוי זמין רק בלשונית העריכה ובדפדפן התומך ב-Web Locks.");
    }
    return coordinator;
  }

  function readLocalStorageRaw() {
    var entries = [];
    for (var i = 0; i < localStorage.length; i++) {
      var key = localStorage.key(i);
      if (key === null || key === FALLBACK_LEASE_KEY || key === MAINTENANCE_KEY ||
          !LOCAL_STORAGE_PREFIXES.some(function (prefix) { return key.indexOf(prefix) === 0; })) continue;
      var value = localStorage.getItem(key);
      if (value === null) fail("LocalStorage changed during snapshot.");
      entries.push([key, value]);
    }
    entries.sort(function (a, b) { return a[0].localeCompare(b[0]); });
    return entries;
  }

  function sameLocalStorage(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) return false;
    }
    return true;
  }

  function readLibraryStores() {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) {
        reject(new Error("IndexedDB אינו נתמך בדפדפן זה."));
        return;
      }
      var request;
      var settledOpen = false;
      var databaseWasAbsent = false;
      function finishOpen(error, db) {
        if (settledOpen) {
          if (db) { try { db.close(); } catch (_) {} }
          return;
        }
        settledOpen = true;
        if (error) reject(error);
        else openReadTransaction(db);
      }
      function resolveEmptyLibrary() {
        if (settledOpen) return;
        settledOpen = true;
        var empty = {};
        LIBRARY_STORES.forEach(function (name) { empty[name] = []; });
        resolve({ stores: empty, totalRecords: 0 });
      }
      try { request = global.indexedDB.open(LIBRARY_DB); }
      catch (error) { finishOpen(error); return; }
      request.onupgradeneeded = function () {
        databaseWasAbsent = true;
        try { request.transaction.abort(); } catch (_) {}
      };
      request.onerror = function () {
        if (databaseWasAbsent) resolveEmptyLibrary();
        else finishOpen(request.error || new Error("פתיחת ספריית הציוד נכשלה."));
      };
      request.onblocked = function () { finishOpen(new Error("מסד ספריית הציוד חסום על ידי חלון אחר.")); };
      request.onsuccess = function () { finishOpen(null, request.result); };
      function openReadTransaction(db) {
        db.onversionchange = function () { db.close(); };
        var names = Array.from(db.objectStoreNames);
        if (!names.length) {
          db.close();
          reject(new Error("מסד ספריית הציוד קיים אך אינו מכיל Stores. הגיבוי נעצר כדי למנוע snapshot חלקי."));
          return;
        }
        var missingStores = LIBRARY_STORES.filter(function (name) { return names.indexOf(name) === -1; });
        var unexpectedStores = names.filter(function (name) { return LIBRARY_STORES.indexOf(name) === -1; });
        if (missingStores.length || unexpectedStores.length) {
          db.close();
          reject(new Error("מבנה ספריית הציוד אינו תואם: חסרים [" + missingStores.join(", ") +
            "], נוספים [" + unexpectedStores.join(", ") + "]. הגיבוי נעצר כדי למנוע השמטת נתונים."));
          return;
        }

        var result = {};
        var transaction;
        var settled = false;
        function finish(error, value) {
          if (settled) return;
          settled = true;
          try { db.close(); } catch (_) {}
          if (error) reject(error);
          else resolve(value === undefined ? result : value);
        }
        try { transaction = db.transaction(LIBRARY_STORES, "readonly"); }
        catch (error) { finish(error); return; }
        var totalRecords = 0;
        transaction.oncomplete = function () { finish(null, { stores: result, totalRecords: totalRecords }); };
        transaction.onerror = function () { finish(transaction.error || new Error("קריאת נתוני הספרייה נכשלה.")); };
        transaction.onabort = function () { finish(transaction.error || new Error("קריאת נתוני הספרייה בוטלה.")); };

        LIBRARY_STORES.forEach(function (name) {
          result[name] = [];
          var request;
          try { request = transaction.objectStore(name).openCursor(); }
          catch (error) { try { transaction.abort(); } catch (_) {} finish(error); return; }
          request.onsuccess = function () {
            var cursor = request.result;
            if (!cursor) return;
            totalRecords++;
            if (totalRecords > MAX_RECORDS) {
              var error = new Error("מספר הרשומות חורג ממגבלת 200,000.");
              try { transaction.abort(); } catch (_) {}
              finish(error);
              return;
            }
            result[name].push(cursor.value);
            cursor.continue();
          };
          request.onerror = function () {
            var error = request.error || new Error("קריאת store נכשלה: " + name);
            try { transaction.abort(); } catch (_) {}
            finish(error);
          };
        });
      };
    });
  }

  async function captureOnce() {
    var localBefore = readLocalStorageRaw();
    var library = await readLibraryStores();
    var localAfter = readLocalStorageRaw();
    if (!sameLocalStorage(localBefore, localAfter)) return null;
    return {
      capturedAt: new Date().toISOString(),
      localStorage: localAfter,
      stores: library.stores,
      totalRecords: library.totalRecords,
      storeNames: LIBRARY_STORES.slice()
    };
  }

  function measureBinary(value, state, depth) {
    if (depth > 256 || value === null || value === undefined) return;
    if (typeof value !== "object" || state.seen.has(value)) return;
    state.seen.add(value);
    if (typeof Blob !== "undefined" && value instanceof Blob) {
      state.bytes += value.size;
    } else if (value instanceof ArrayBuffer) {
      state.bytes += value.byteLength;
    } else if (ArrayBuffer.isView(value)) {
      measureBinary(value.buffer, state, depth + 1);
      return;
    } else if (value instanceof Map) {
      value.forEach(function (v, k) {
        measureBinary(k, state, depth + 1);
        measureBinary(v, state, depth + 1);
      });
    } else if (value instanceof Set) {
      value.forEach(function (v) { measureBinary(v, state, depth + 1); });
    } else {
      Object.keys(value).forEach(function (key) {
        measureBinary(value[key], state, depth + 1);
      });
    }
    if (state.bytes > MAX_BINARY_BYTES) fail("הנתונים הבינאריים חורגים ממגבלת 512MB.");
  }

  async function capture() {
    var coordinator = requireCoordinator();
    await coordinator.flushWrites();
    coordinator.assertNoWriteErrors();
    return coordinator.withOperationLock("backup:snapshot", async function () {
      coordinator.assertNoWriteErrors();
      var snapshot = await captureOnce();
      if (!snapshot) snapshot = await captureOnce();
      if (!snapshot) fail("נתוני LocalStorage השתנו במהלך הצילום גם לאחר ניסיון חוזר אחד.");
      var state = { seen: new Set(), bytes: 0, records: snapshot.totalRecords || 0 };
      if (state.records > MAX_RECORDS) fail("מספר הרשומות חורג ממגבלת 200,000.");
      measureBinary(snapshot, state, 0);
      snapshot.recordCounts = Object.keys(snapshot.stores).reduce(function (counts, name) {
        counts[name] = snapshot.stores[name].length;
        return counts;
      }, {});
      snapshot.localStorageCount = snapshot.localStorage.length;
      snapshot.binaryBytes = state.bytes;
      return snapshot;
    });
  }

  global.LiveFactoryBackupSnapshot = Object.freeze({
    libraryDb: LIBRARY_DB,
    libraryStores: LIBRARY_STORES,
    capture: capture
  });
})(window);
