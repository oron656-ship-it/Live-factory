(function (global) {
  "use strict";

  var ACTIVE_DB = "live-factory-equipment-library";
   var STORES = ["equipment", "versions", "blobs", "sources", "licenses", "meta"];
  var busy = false;
  var startupRecoveryPromise = null;

  function fail(message) { throw new Error("Backup restore: " + message); }
  function modules() {
    var c = global.LiveFactoryWriteCoordinator;
    var store = global.LiveFactoryBackupStore;
    var manager = global.LiveFactoryBackupManager;
    var snapshot = global.LiveFactoryBackupSnapshot;
    var staging = global.LiveFactoryRestoreStaging;
    var serializer = global.LiveFactoryBackupSerializer;
    var integrity = global.LiveFactoryBackupIntegrity;
    if (!c || !store || !manager || !snapshot || !staging || !serializer || !integrity || !c.canBackupRestore()) {
      fail("שחזור זמין רק כאשר כל מודולי הגיבוי נטענו ובדפדפן התומך ב-Web Locks.");
    }
    return {
      coordinator: c, store: store, manager: manager, snapshot: snapshot,
      staging: staging, serializer: serializer, integrity: integrity
    };
  }
  function newId() {
    return "restore-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }
  function makeError(message) { return new Error(message); }

  function isFactoryLocalStorageKey(key) {
    return typeof key === "string" &&
      (key.indexOf("live-factory-") === 0 || key === "lf-unlock-v79");
  }

  function validateSnapshot(data) {
    if (!data || !Array.isArray(data.localStorage) || !Array.isArray(data.storeNames) ||
        !data.stores || data.storeNames.length !== STORES.length ||
        STORES.some(function (name) { return data.storeNames.indexOf(name) === -1; })) {
      fail("מבנה הגיבוי אינו מכיל את כל ששת Stores של הספרייה.");
    }
    var lsKeys = new Set();
    data.localStorage.forEach(function (entry) {
      if (!Array.isArray(entry) || entry.length !== 2 ||
          typeof entry[0] !== "string" || typeof entry[1] !== "string" ||
          !isFactoryLocalStorageKey(entry[0]) || lsKeys.has(entry[0]) ||
          entry[0] === "live-factory:editor-lease:v1" ||
          entry[0] === "live-factory:maintenance:v1") {
        fail("רשומת LocalStorage חסרה, כפולה או אינה שייכת לנתוני Live Factory.");
      }
      lsKeys.add(entry[0]);
      if (entry[0] === "live-factory-stage0-layout-v1" ||
          entry[0] === "live-factory-stage0-state-v1") {
        try { JSON.parse(entry[1]); }
        catch (_) { fail("נתוני המפעל ב־LocalStorage אינם JSON תקין: " + entry[0]); }
      }
    });

    var keyPaths = {
      equipment: "id", versions: "id", blobs: "id",
      sources: "id", licenses: "id", meta: "key"
    };
    var ids = {};
    var recordsById = {};
    var total = 0;
    STORES.forEach(function (name) {
      var rows = data.stores[name];
      if (!Array.isArray(rows)) fail("חסר Store: " + name);
      total += rows.length;
      if (total > 200000) fail("מספר הרשומות חורג ממגבלת 200,000.");
      ids[name] = new Set();
      recordsById[name] = new Map();
      rows.forEach(function (record) {
        var key = record && record[keyPaths[name]];
        if (!record || typeof record !== "object" || typeof key !== "string" || !key ||
            ids[name].has(key)) fail("מפתח חסר או כפול ב-Store " + name + ".");
        ids[name].add(key);
        recordsById[name].set(key, record);
      });
    });

    data.stores.equipment.forEach(function (item) {
      if (item.currentVersionId != null && item.currentVersionId !== "" && !ids.versions.has(item.currentVersionId)) {
        fail("הציוד מפנה לגרסה חסרה: " + item.id);
      }
      if (item.currentVersionId != null && item.currentVersionId !== "") {
        var currentVersion = recordsById.versions.get(item.currentVersionId);
        if (currentVersion && currentVersion.equipmentId != null && currentVersion.equipmentId !== item.id) {
          fail("הגרסה הנוכחית של הציוד משויכת לציוד אחר: " + item.id);
        }
      }
      if (item.sourceId != null && item.sourceId !== "" && !ids.sources.has(item.sourceId)) {
        fail("הציוד מפנה למקור חסר: " + item.id);
      }
      if (item.licenseId != null && item.licenseId !== "" && !ids.licenses.has(item.licenseId)) {
        fail("הציוד מפנה לרישיון חסר: " + item.id);
      }
    });
    ["versions", "blobs"].forEach(function (name) {
      data.stores[name].forEach(function (record) {
        if (record.equipmentId != null && record.equipmentId !== "" && !ids.equipment.has(record.equipmentId)) {
          fail("רשומת " + name + " מפנה לציוד חסר: " + record.id);
        }
      });
    });
    return { totalRecords: total, localStorageEntries: data.localStorage.length };
  }

  async function checkStageSpace(snapshot, archiveSize) {
    try {
      var binaryBytes0 = Number.isFinite(snapshot.binaryBytes) ? snapshot.binaryBytes : 0;
      if (!global.navigator.storage || typeof global.navigator.storage.estimate !== "function") {
        if (binaryBytes0 + archiveSize > 32 * 1024 * 1024) {
          fail("לא ניתן לאמת מקום פנוי לשחזור גדול בדפדפן זה. לא בוצע שינוי במפעל.");
        }
        return;
      }
      var estimate = await global.navigator.storage.estimate();
      if (!estimate || !Number.isFinite(estimate.quota) || !Number.isFinite(estimate.usage)) {
        if (binaryBytes0 + archiveSize > 32 * 1024 * 1024) {
          fail("לא ניתן לאמת מקום פנוי לשחזור גדול בדפדפן זה. לא בוצע שינוי במפעל.");
        }
        return;
      }
      var available = Math.max(0, estimate.quota - estimate.usage);
      var binaryBytes = Number.isFinite(snapshot.binaryBytes) ? snapshot.binaryBytes : 0;
      var required = Math.max(10 * 1024 * 1024, Math.ceil(binaryBytes * 1.25) + archiveSize);
      var reserve = Math.max(10 * 1024 * 1024, Math.ceil(required * 0.15));
      if (available < required + reserve) {
        fail("אין מספיק מקום פנוי לנתוני staging. לא בוצע שינוי במפעל.");
      }
    } catch (error) {
      if (error && /^Backup restore:/.test(error.message || "")) throw error;
      // Storage estimates are advisory on browsers that do not expose quota details.
    }
  }

  function createStoreSchema(db) {
    if (!db.objectStoreNames.contains("equipment")) {
      var equipment = db.createObjectStore("equipment", { keyPath: "id" });
      equipment.createIndex("category", "category", { unique: false });
      equipment.createIndex("origin", "origin", { unique: false });
      equipment.createIndex("updatedAt", "updatedAt", { unique: false });
    }
    if (!db.objectStoreNames.contains("versions")) {
      var versions = db.createObjectStore("versions", { keyPath: "id" });
      versions.createIndex("equipmentId", "equipmentId", { unique: false });
    }
    if (!db.objectStoreNames.contains("blobs")) {
      var blobs = db.createObjectStore("blobs", { keyPath: "id" });
      blobs.createIndex("equipmentId", "equipmentId", { unique: false });
    }
    if (!db.objectStoreNames.contains("sources")) db.createObjectStore("sources", { keyPath: "id" });
    if (!db.objectStoreNames.contains("licenses")) db.createObjectStore("licenses", { keyPath: "id" });
    if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
  }

  function openDatabase(name) {
    return new Promise(function (resolve, reject) {
      var request;
      try { request = global.indexedDB.open(name); }
      catch (error) { reject(error); return; }
      request.onupgradeneeded = function (event) {
        try { createStoreSchema(event.target.result); }
        catch (error) { try { request.transaction.abort(); } catch (_) {} reject(error); }
      };
      request.onsuccess = function () {
        var db = request.result;
        var actualStores = Array.from(db.objectStoreNames);
        var missingStores = STORES.filter(function (storeName) { return actualStores.indexOf(storeName) === -1; });
        var unexpectedStores = actualStores.filter(function (storeName) { return STORES.indexOf(storeName) === -1; });
        if (missingStores.length || unexpectedStores.length) {
          db.close();
          reject(makeError("מבנה מסד הנתונים אינו תואם: חסרים [" + missingStores.join(", ") +
            "], נוספים [" + unexpectedStores.join(", ") + "]. לא בוצע שחזור חלקי."));
          return;
        }
        db.onversionchange = function () { db.close(); };
        resolve(db);
      };
      request.onerror = function () { reject(request.error || makeError("פתיחת מסד הנתונים נכשלה.")); };
      request.onblocked = function () { reject(makeError("מסד הנתונים חסום על ידי לשונית אחרת.")); };
    });
  }

  function writeStores(dbName, data) {
    return openDatabase(dbName).then(function (db) {
      return new Promise(function (resolve, reject) {
        var transaction;
        var settled = false;
        function finish(error) {
          if (settled) return;
          settled = true;
          try { db.close(); } catch (_) {}
          if (error) reject(error);
          else resolve(true);
        }
        try { transaction = db.transaction(STORES, "readwrite"); }
        catch (error) { finish(error); return; }
        transaction.oncomplete = function () { finish(null); };
        transaction.onerror = function () { finish(transaction.error || makeError("כתיבת נתוני שחזור נכשלה.")); };
        transaction.onabort = function () { finish(transaction.error || makeError("עסקת שחזור בוטלה.")); };
        try {
          STORES.forEach(function (name) {
            var objectStore = transaction.objectStore(name);
            objectStore.clear();
            data.stores[name].forEach(function (record) { objectStore.put(record); });
          });
        } catch (error) {
          try { transaction.abort(); } catch (_) {}
          finish(error);
        }
      });
    });
  }

  function readStores(dbName) {
    return openDatabase(dbName).then(function (db) {
      return new Promise(function (resolve, reject) {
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
        try { transaction = db.transaction(STORES, "readonly"); }
        catch (error) { finish(error); return; }
        transaction.oncomplete = function () { finish(null); };
        transaction.onerror = function () { finish(transaction.error || makeError("קריאת נתוני staging נכשלה.")); };
        transaction.onabort = function () { finish(transaction.error || makeError("קריאת נתוני staging בוטלה.")); };
        STORES.forEach(function (name) {
          result[name] = [];
          var request = transaction.objectStore(name).openCursor();
          request.onsuccess = function () {
            var cursor = request.result;
            if (!cursor) return;
            result[name].push(cursor.value);
            cursor.continue();
          };
          request.onerror = function () {
            try { transaction.abort(); } catch (_) {}
            finish(request.error || makeError("קריאת Store נכשלה: " + name));
          };
        });
      });
    });
  }

  function applyLocalStorage(entries) {
    var targetKeys = new Set(entries.map(function (entry) { return entry[0]; }));
    var remove = [];
    for (var i = 0; i < localStorage.length; i++) {
      var key = localStorage.key(i);
      if (isFactoryLocalStorageKey(key) && !targetKeys.has(key)) remove.push(key);
    }
    remove.forEach(function (key) { localStorage.removeItem(key); });
    entries.forEach(function (entry) { localStorage.setItem(entry[0], entry[1]); });
  }

  async function applySnapshot(data, coordinator) {
    return coordinator.withOperationLock("restore:apply", async function () {
      await writeStores(ACTIVE_DB, data);
      applyLocalStorage(data.localStorage);
      return true;
    });
  }

  async function verifySnapshotContent(expectedData, actualStores) {
    var expectedEncoded = modules().serializer.encode({
      localStorage: expectedData.localStorage,
      storeNames: STORES,
      stores: expectedData.stores
    }, { maxNodes: 200000, maxBinaryBytes: 512 * 1024 * 1024 });
    var actualEncoded = modules().serializer.encode({
      localStorage: expectedData.localStorage,
      storeNames: STORES,
      stores: actualStores
    }, { maxNodes: 200000, maxBinaryBytes: 512 * 1024 * 1024 });
    if (JSON.stringify(expectedEncoded.payload) !== JSON.stringify(actualEncoded.payload)) {
      fail("תוכן הרשומות לאחר שחזור אינו זהה למקור.");
    }
    if (expectedEncoded.binaries.length !== actualEncoded.binaries.length) {
      fail("מספר הקבצים הבינאריים לאחר שחזור אינו תואם.");
    }
    for (var i = 0; i < expectedEncoded.binaries.length; i++) {
      var expectedBinary = expectedEncoded.binaries[i];
      var actualBinary = actualEncoded.binaries[i];
      if (expectedBinary.path !== actualBinary.path || expectedBinary.size !== actualBinary.size) {
        fail("מבנה הקבצים הבינאריים לאחר שחזור אינו תואם.");
      }
      var expectedHash = await modules().integrity.hashBlob(expectedBinary.blob);
      var actualHash = await modules().integrity.hashBlob(actualBinary.blob);
      if (expectedHash.root !== actualHash.root) fail("תוכן בינארי שונה לאחר שחזור: " + expectedBinary.path);
    }
    return true;
  }

  async function verifyActive(data) {
    var actualStores = await readStores(ACTIVE_DB);
    var expected = new Map(data.localStorage);
    expected.forEach(function (value, key) {
      if (localStorage.getItem(key) !== value) fail("אימות LocalStorage נכשל עבור " + key + ".");
    });
    for (var j = 0; j < localStorage.length; j++) {
      var key = localStorage.key(j);
      if (isFactoryLocalStorageKey(key) && !expected.has(key)) {
        fail("נמצא מפתח LocalStorage שלא נכלל בגיבוי: " + key + ".");
      }
    }
    await verifySnapshotContent(data, actualStores);
    return true;
  }

  async function loadProtectionSnapshot(id, modulesRef) {
    var record = await modulesRef.store.getBackup(id);
    if (!record || record.type !== "protection" || record.status !== "valid" ||
        !(await modulesRef.integrity.verifyBlob(record.archive, record.integrity))) {
      fail("גיבוי ההגנה לפני השחזור חסר או אינו תקין.");
    }
    var verified = await modulesRef.manager.validateStoredBackup(record.archive);
    return verified.snapshot;
  }

  async function rollback(protectionSnapshot, coordinator, log, store, staging) {
    try {
      validateSnapshot(protectionSnapshot);
      await applySnapshot(protectionSnapshot, coordinator);
      await verifyActive(protectionSnapshot);
      log.status = "rolled_back";
      log.lastCompletedStep = "rollback_verified";
      log.updatedAt = new Date().toISOString();
      await store.putRecovery(log);
      if (staging) {
        try { await staging.setStatus(log.restoreId, "rolled_back", { lastCompletedStep: "rollback_verified" }); } catch (_) {}
      }
      return true;
    } catch (error) {
      log.status = "recovery_required";
      log.error = String(error && error.message || error);
      log.lastCompletedStep = "rollback_failed";
      log.updatedAt = new Date().toISOString();
      try { await store.putRecovery(log); } catch (_) {}
      if (staging) {
        try { await staging.setStatus(log.restoreId, "recovery_required", { error: log.error }); } catch (_) {}
      }
      throw new Error("השחזור נכשל וגם החזרה למצב הקודם נכשלה. העבודה הרגילה חייבת להיעצר עד להתאוששות: " + log.error);
    }
  }

  async function restoreArchive(archiveBlob, sourceLabel, internalSource) {
    if (busy) fail("פעולת שחזור אחרת כבר מתבצעת.");
    var m = modules();
    busy = true;
    var restoreId = newId();
    var protectionId = null;
    var log = {
      restoreId: restoreId,
      status: "prepared",
      source: sourceLabel || "file",
      protectionBackupId: null,
      stagingDatabase: "live-factory-restore-staging-v1",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastCompletedStep: "validation_pending",
      error: null
    };
    var stageWritten = false;
    var mutationStarted = false;
    var releaseMaintenance = null;
    var keepMaintenance = false;
    try {
      var recoveryRecords = await m.store.listRecovery();
      if (recoveryRecords.some(function (record) {
        return ["prepared", "applying", "verifying", "rollback_required", "recovery_required"].indexOf(record.status) !== -1;
      })) fail("קיים שחזור קודם שלא הושלם. יש לבצע התאוששות לפני שחזור נוסף.");
      var priorStage = await m.staging.getMeta("session");
      if (priorStage && ["building", "prepared", "applying", "verifying", "rollback_required", "recovery_required"].indexOf(priorStage.status) !== -1) {
        fail("קיים staging קודם שלא הושלם. יש לבצע התאוששות לפני שחזור נוסף.");
      }
      var validated = internalSource
        ? await m.manager.validateStoredBackup(archiveBlob)
        : await m.manager.validateArchive(archiveBlob);
      var targetSnapshot = validated.snapshot;
      validateSnapshot(targetSnapshot);
      await checkStageSpace(targetSnapshot, archiveBlob.size);

      releaseMaintenance = await m.coordinator.beginMaintenance();
      var protection = await m.manager.createBackup({ type: "protection" });
      protectionId = protection.backup.id;
      log.protectionBackupId = protectionId;
      log.updatedAt = new Date().toISOString();
      log.lastCompletedStep = "protection_backup_valid";
      await m.store.putRecovery(log);

      var protectionSnapshot = await loadProtectionSnapshot(protectionId, m);
      validateSnapshot(protectionSnapshot);
      await checkStageSpace(targetSnapshot, archiveBlob.size);

      stageWritten = true;
      await m.staging.begin(restoreId, {
        source: log.source,
        protectionBackupId: protectionId
      });
      await m.staging.writeSnapshot(restoreId, targetSnapshot);
      var stagedSnapshot = await m.staging.readSnapshot(restoreId);
      validateSnapshot(stagedSnapshot);
      await verifySnapshotContent(targetSnapshot, stagedSnapshot.stores);
      if (JSON.stringify(targetSnapshot.localStorage) !== JSON.stringify(stagedSnapshot.localStorage)) {
        fail("בדיקת LocalStorage ב-staging נכשלה.");
      }
      log.status = "applying";
      log.updatedAt = new Date().toISOString();
      log.lastCompletedStep = "staging_verified";
      await m.store.putRecovery(log);
      await m.staging.setStatus(restoreId, "applying");

      mutationStarted = true;
      await applySnapshot(stagedSnapshot, m.coordinator);
      log.status = "verifying";
      log.updatedAt = new Date().toISOString();
      log.lastCompletedStep = "active_data_applied";
      await m.store.putRecovery(log);
      await m.staging.setStatus(restoreId, "verifying");
      await verifyActive(stagedSnapshot);

      log.status = "completed";
      log.updatedAt = new Date().toISOString();
      log.lastCompletedStep = "active_data_verified";
      await m.store.putRecovery(log);
      await m.staging.setStatus(restoreId, "completed");
      try { await m.staging.clear(); } catch (_) {}
      keepMaintenance = true;
      return { restoreId: restoreId, status: "completed", protectionBackupId: protectionId };
    } catch (error) {
      if (protectionId && mutationStarted) {
        try {
          var protectionData = await loadProtectionSnapshot(protectionId, m);
          await rollback(protectionData, m.coordinator, log, m.store, m.staging);
        } catch (rollbackError) {
          log.status = "recovery_required";
          log.error = String(rollbackError && rollbackError.message || rollbackError);
          log.lastCompletedStep = "protection_restore_unavailable";
          log.updatedAt = new Date().toISOString();
          try { await m.store.putRecovery(log); } catch (_) {}
          try { await m.staging.setStatus(restoreId, "recovery_required", { error: log.error }); } catch (_) {}
          keepMaintenance = true;
          m.coordinator.enterRecoveryMode(
            "לא ניתן לשחזר אוטומטית: גיבוי ההגנה אינו זמין או אינו תקין. העבודה ננעלה עד להתאוששות: " + log.error
          );
          throw new Error("לא ניתן לשחזר אוטומטית: גיבוי ההגנה אינו זמין או אינו תקין. יש לעצור עבודה עד להתאוששות: " + log.error);
        }
      } else if (!mutationStarted) {
        log.status = "rolled_back";
        log.error = String(error && error.message || error);
        log.updatedAt = new Date().toISOString();
        log.lastCompletedStep = "failed_before_mutation";
        try { await m.store.putRecovery(log); } catch (_) {}
      }
      throw error;
    } finally {
      busy = false;
      if (releaseMaintenance && !keepMaintenance) releaseMaintenance();
      if (stageWritten && !keepMaintenance &&
          (log.status === "completed" || log.status === "rolled_back")) {
        try { await m.staging.clear(); } catch (_) {}
      }
    }
  }

  async function restoreFromBackup(id) {
    var m = modules();
    var record = await m.store.getBackup(id);
    if (!record || record.status !== "valid" ||
        !(await m.integrity.verifyBlob(record.archive, record.integrity))) {
      fail("הגיבוי המקומי לא נמצא או אינו תקין.");
    }
    return restoreArchive(record.archive, "local:" + id, true);
  }

  async function restoreFromFile(file) {
    if (!(file instanceof Blob)) fail("יש לבחור קובץ SIMLAB תקין.");
    return restoreArchive(file, "file");
  }

  async function recoverPending() {
    if (busy) fail("פעולת שחזור אחרת כבר מתבצעת.");
    var m = modules();
    var releaseMaintenance = await m.coordinator.beginMaintenance();
    var keepMaintenance = false;
    var ownsBusy = false;
    try {
      var allRecovery = await m.store.listRecovery();
      var pending = allRecovery.filter(function (record) {
        return ["prepared", "applying", "verifying", "rollback_required", "recovery_required"].indexOf(record.status) !== -1;
      });
      if (!pending.length) {
        var session = await m.staging.getMeta("session");
        if (session) {
          var matchingLog = allRecovery.find(function (record) { return record.restoreId === session.restoreId; });
          if (matchingLog && ["completed", "rolled_back"].indexOf(matchingLog.status) !== -1) {
            await m.staging.setStatus(session.restoreId, matchingLog.status);
            await m.staging.clear();
          } else if (["building", "prepared", "applying", "verifying", "rollback_required", "recovery_required"].indexOf(session.status) !== -1) {
            keepMaintenance = true;
            throw new Error("נמצא staging פעיל ללא יומן התאוששות תואם. העבודה נשארת חסומה כדי למנוע דריסת נתונים.");
          } else {
            try { await m.staging.clear(); } catch (_) {}
          }
        }
        return { recovered: 0 };
      }
      if (pending.length > 1) {
        keepMaintenance = true;
        throw new Error("נמצאו כמה פעולות שחזור לא גמורות. נדרשת בדיקה ידנית; לא בוצע rollback אוטומטי שעלול להחזיר גרסה שגויה.");
      }
      var stageSession = await m.staging.getMeta("session");
      if (stageSession && stageSession.restoreId !== pending[0].restoreId) {
        keepMaintenance = true;
        throw new Error("יומן ההתאוששות ומסד staging אינם תואמים. העבודה נשארת חסומה.");
      }
      busy = true;
      ownsBusy = true;
      var recovered = 0;
      for (var i = 0; i < pending.length; i++) {
        var log = pending[i];
        try {
          var protection = await loadProtectionSnapshot(log.protectionBackupId, m);
          await rollback(protection, m.coordinator, log, m.store, m.staging);
          recovered++;
        } catch (error) {
          log.status = "recovery_required";
          log.error = String(error && error.message || error);
          log.updatedAt = new Date().toISOString();
          try { await m.store.putRecovery(log); } catch (_) {}
          try { await m.staging.setStatus(log.restoreId, "recovery_required", { error: log.error }); } catch (_) {}
          keepMaintenance = true;
          throw new Error("נדרשת התאוששות ידנית. לא ניתן לאשר שהמפעל חזר למצב תקין: " + log.error);
        }
      }
      try { await m.staging.clear(); } catch (_) {}
      return { recovered: recovered };
    } finally {
      if (ownsBusy) busy = false;
      if (!keepMaintenance) releaseMaintenance();
    }
  }

  function checkStartupRecovery() {
    if (!startupRecoveryPromise) {
      startupRecoveryPromise = checkStartupRecoveryOnce();
    }
    return startupRecoveryPromise;
  }

  async function checkStartupRecoveryOnce() {
    var coordinator = global.LiveFactoryWriteCoordinator;
    var store = global.LiveFactoryBackupStore;
    var staging = global.LiveFactoryRestoreStaging;
    if (!coordinator || !store || !staging) {
      fail("מודולי ההתאוששות לא נטענו. לא ניתן לאמת אם קיים שחזור קודם שלא הושלם.");
    }
    if (!global.indexedDB) return { recovered: 0, backupRestoreUnavailable: true };
    var results = await Promise.all([store.peekRecovery(), staging.peekSession()]);
    var pending = results[0].some(function (record) {
      return ["prepared", "applying", "verifying", "rollback_required", "recovery_required"].indexOf(record.status) !== -1;
    });
    var session = results[1];
    var activeStage = session && ["building", "prepared", "applying", "verifying", "rollback_required", "recovery_required"].indexOf(session.status) !== -1;
    var completedStage = session && ["completed", "rolled_back"].indexOf(session.status) !== -1;
    if (coordinator.canBackupRestore()) {
      if (pending || activeStage || completedStage) return recoverPending();
      return { recovered: 0, backupRestoreUnavailable: false, readOnly: false };
    }
    if (pending || activeStage) {
      fail("נמצא שחזור קודם שלא הושלם. יש להמתין ללשונית העריכה או לפתוח את המפעל בדפדפן התומך ב-Web Locks כדי לבצע התאוששות בטוחה.");
    }
    return {
      recovered: 0,
      backupRestoreUnavailable: !(coordinator.supportsWebLocks && coordinator.supportsWebLocks()),
      readOnly: !(coordinator.isEditor && coordinator.isEditor())
    };
  }

  global.LiveFactoryBackupRestore = Object.freeze({
    stagingDatabase: "live-factory-restore-staging-v1",
    validateSnapshot: validateSnapshot,
    restoreFromBackup: restoreFromBackup,
    restoreFromFile: restoreFromFile,
    recoverPending: recoverPending,
    checkStartupRecovery: checkStartupRecovery
  });
})(window);
