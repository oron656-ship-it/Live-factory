(function (global) {
  "use strict";

  var LIBRARY_DB = "live-factory-equipment-library";
  var LIBRARY_STORES = ["equipment", "versions", "blobs", "sources", "licenses", "meta"];
  var FALLBACK_LEASE_KEY = "live-factory:editor-lease:v1";
  var PREFIXES = ["live-factory-", "lf-"];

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
      if (!key || key === FALLBACK_LEASE_KEY) continue;
      if (!PREFIXES.some(function (prefix) { return key.indexOf(prefix) === 0; })) continue;
      entries.push([key, localStorage.getItem(key)]);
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
      try { request = global.indexedDB.open(LIBRARY_DB); }
      catch (error) { reject(error); return; }
      request.onerror = function () { reject(request.error || new Error("פתיחת ספריית הציוד נכשלה.")); };
      request.onblocked = function () { reject(new Error("מסד ספריית הציוד חסום על ידי חלון אחר.")); };
      request.onsuccess = function () {
        var db = request.result;
        db.onversionchange = function () { db.close(); };
        var names = Array.from(db.objectStoreNames);
        if (!names.length) {
          db.close();
          resolve(Object.fromEntries(LIBRARY_STORES.map(function (name) { return [name, []]; })));
          return;
        }
        if (LIBRARY_STORES.some(function (name) { return names.indexOf(name) === -1; })) {
          db.close();
          reject(new Error("מבנה ספריית הציוד אינו שלם; הגיבוי נעצר כדי למנוע גיבוי חלקי."));
          return;
        }

        var result = {};
        var transaction;
        var settled = false;
        function finish(error) {
          if (settled) return;
          settled = true;
          try { db.close(); } catch (_) {}
          if (error) reject(error);
          else resolve(result);
        }
        try { transaction = db.transaction(LIBRARY_STORES, "readonly"); }
        catch (error) { finish(error); return; }
        transaction.oncomplete = function () { finish(null); };
        transaction.onerror = function () { finish(transaction.error || new Error("קריאת נתוני הספרייה נכשלה.")); };
        transaction.onabort = function () { finish(transaction.error || new Error("קריאת נתוני הספרייה בוטלה.")); };

        LIBRARY_STORES.forEach(function (name) {
          var request;
          try { request = transaction.objectStore(name).getAll(); }
          catch (error) { try { transaction.abort(); } catch (_) {} finish(error); return; }
          request.onsuccess = function () { result[name] = request.result || []; };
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
    var stores = await readLibraryStores();
    var localAfter = readLocalStorageRaw();
    if (!sameLocalStorage(localBefore, localAfter)) return null;
    return {
      capturedAt: new Date().toISOString(),
      localStorage: localAfter,
      stores: stores,
      storeNames: LIBRARY_STORES.slice()
    };
  }

  async function capture() {
    var coordinator = requireCoordinator();
    await coordinator.flushWrites();
    coordinator.assertNoWriteErrors();
    return coordinator.withWriteLock("backup:snapshot", async function () {
      coordinator.assertNoWriteErrors();
      var snapshot = await captureOnce();
      if (!snapshot) snapshot = await captureOnce();
      if (!snapshot) fail("נתוני LocalStorage השתנו במהלך הצילום גם לאחר ניסיון חוזר אחד.");
      return snapshot;
    });
  }

  global.LiveFactoryBackupSnapshot = Object.freeze({
    libraryDb: LIBRARY_DB,
    libraryStores: LIBRARY_STORES,
    capture: capture
  });
})(window);
