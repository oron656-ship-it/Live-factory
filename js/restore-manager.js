(function (global) {
  "use strict";

  const LIBRARY_DB = "live-factory-equipment-library";
  const LIBRARY_STORES = Object.freeze([
    "equipment", "versions", "blobs", "sources", "licenses", "meta"
  ]);
  const FALLBACK_LEASE_KEY = "live-factory:editor-lease:v1";
  const LAYOUT_KEY = "live-factory-stage0-layout-v1";
  const STATE_KEY = "live-factory-stage0-state-v1";
  const busy = { restoring: false, recovering: false };

  function fail(message) {
    throw new Error("Restore manager: " + message);
  }

  function modulesForRecovery() {
    const result = {
      coordinator: global.LiveFactoryWriteCoordinator,
      backup: global.LiveFactoryBackupManager,
      snapshot: global.LiveFactoryBackupSnapshot,
      serializer: global.LiveFactoryBackupSerializer,
      integrity: global.LiveFactoryBackupIntegrity,
      store: global.LiveFactoryBackupStore,
      staging: global.LiveFactoryRestoreStaging
    };
    if (Object.keys(result).some(function (key) { return !result[key]; })) {
      fail("רכיבי השחזור לא נטענו במלואם.");
    }
    return result;
  }

  function dependencies() {
    const result = modulesForRecovery();
    if (!result.coordinator.canBackupRestore()) {
      fail("שחזור דורש Web Locks ואת לשונית העריכה הפעילה.");
    }
    return result;
  }

  function makeId() {
    if (global.crypto && typeof global.crypto.randomUUID === "function") {
      return "restore-" + global.crypto.randomUUID();
    }
    return "restore-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  }

  function indexById(records, storeName, keyName) {
    const result = new Map();
    records.forEach(function (record) {
      if (!record || typeof record !== "object" ||
          typeof record[keyName] !== "string" || !record[keyName]) {
        fail("רשומה לא תקינה ב־" + storeName + ": חסר " + keyName + ".");
      }
      if (result.has(record[keyName])) fail("מזהה כפול ב־" + storeName + ": " + record[keyName]);
      result.set(record[keyName], record);
    });
    return result;
  }

  function validateSnapshot(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.storeNames) ||
        snapshot.storeNames.join("|") !== LIBRARY_STORES.join("|") ||
        !snapshot.stores || Object.keys(snapshot.stores).length !== LIBRARY_STORES.length) {
      fail("מבנה snapshot אינו כולל בדיוק את ששת ה־Stores הנדרשים.");
    }
    if (!Array.isArray(snapshot.localStorage)) fail("נתוני LocalStorage חסרים.");
    const localKeys = new Set();
    snapshot.localStorage.forEach(function (entry) {
      if (!Array.isArray(entry) || entry.length !== 2 ||
          typeof entry[0] !== "string" || !entry[0] ||
          typeof entry[1] !== "string" || entry[0] === FALLBACK_LEASE_KEY ||
          localKeys.has(entry[0])) {
        fail("רשומת LocalStorage חסרה, כפולה או לא תקינה.");
      }
      localKeys.add(entry[0]);
      if (entry[0] === LAYOUT_KEY || entry[0] === STATE_KEY) {
        try { JSON.parse(entry[1]); }
        catch (_) { fail("נתוני המפעל ב־LocalStorage אינם JSON תקין: " + entry[0]); }
      }
    });

    LIBRARY_STORES.forEach(function (name) {
      if (!Array.isArray(snapshot.stores[name])) fail("Store חסר או אינו מערך: " + name);
    });

    const equipment = indexById(snapshot.stores.equipment, "equipment", "id");
    const versions = indexById(snapshot.stores.versions, "versions", "id");
    const blobs = indexById(snapshot.stores.blobs, "blobs", "id");
    const sources = indexById(snapshot.stores.sources, "sources", "id");
    const licenses = indexById(snapshot.stores.licenses, "licenses", "id");
    indexById(snapshot.stores.meta, "meta", "key");

    equipment.forEach(function (record) {
      if (record.sourceId != null && record.sourceId !== "" && !sources.has(record.sourceId)) {
        fail("ציוד " + record.id + " מפנה למקור חסר: " + record.sourceId);
      }
      if (record.licenseId != null && record.licenseId !== "" && !licenses.has(record.licenseId)) {
        fail("ציוד " + record.id + " מפנה לרישיון חסר: " + record.licenseId);
      }
      if (record.currentVersionId != null && record.currentVersionId !== "") {
        const version = versions.get(record.currentVersionId);
        if (!version) fail("ציוד " + record.id + " מפנה לגרסה חסרה: " + record.currentVersionId);
        if (version.equipmentId != null && version.equipmentId !== record.id) {
          fail("הגרסה " + record.currentVersionId + " משויכת לציוד אחר.");
        }
      }
    });

    versions.forEach(function (record) {
      if (record.equipmentId != null && record.equipmentId !== "" && !equipment.has(record.equipmentId)) {
        fail("גרסה " + record.id + " מפנה לציוד חסר: " + record.equipmentId);
      }
    });
    blobs.forEach(function (record) {
      if (record.equipmentId != null && record.equipmentId !== "" && !equipment.has(record.equipmentId)) {
        fail("קובץ " + record.id + " מפנה לציוד חסר: " + record.equipmentId);
      }
    });

    const counts = { localStorageEntries: snapshot.localStorage.length };
    LIBRARY_STORES.forEach(function (name) { counts[name] = snapshot.stores[name].length; });
    return counts;
  }

  async function estimateStageSpace(snapshot, archiveSize) {
    try {
      if (!global.navigator.storage || typeof global.navigator.storage.estimate !== "function") return;
      const estimate = await global.navigator.storage.estimate();
      if (!estimate || !Number.isFinite(estimate.quota) || !Number.isFinite(estimate.usage)) return;
      const available = Math.max(0, estimate.quota - estimate.usage);
      const binaryBytes = Number.isFinite(snapshot.binaryBytes) ? snapshot.binaryBytes : 0;
      const required = Math.max(10 * 1024 * 1024, Math.ceil(binaryBytes * 1.25) + archiveSize);
      const reserve = Math.max(10 * 1024 * 1024, Math.ceil(required * 0.15));
      if (available < required + reserve) {
        fail("אין מספיק מקום פנוי לנתוני staging ולגיבוי ההגנה. לא בוצע שינוי במפעל.");
      }
    } catch (error) {
      if (error && /^Restore manager:/.test(error.message || "")) throw error;
      // Storage estimates are advisory on browsers that do not expose quota details.
    }
  }

  function recordKey(storeName, value) {
    return storeName === "meta" ? value.key : value.id;
  }

  async function fillStaging(snapshot, metadata, staging) {
    for (let offset = 0; offset < snapshot.localStorage.length; offset += 1000) {
      await staging.addLocalStorageBatch(snapshot.localStorage.slice(offset, offset + 1000));
    }
    for (const storeName of LIBRARY_STORES) {
      const records = snapshot.stores[storeName].map(function (value) {
        return { key: recordKey(storeName, value), value: value };
      });
      for (let offset = 0; offset < records.length; offset += 500) {
        await staging.addRecordsBatch(storeName, records.slice(offset, offset + 500));
      }
    }
    const session = await staging.getMeta("session");
    await staging.setMeta(Object.assign({}, session, {
      status: "prepared",
      preparedAt: new Date().toISOString(),
      recordCounts: metadata.recordCounts
    }));
  }

  function openLibraryForRestore(hasRecords) {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) {
        reject(new Error("IndexedDB אינו נתמך בדפדפן זה."));
        return;
      }
      let request;
      let settled = false;
      let databaseWasAbsent = false;
      function finish(error, db) {
        if (settled) {
          if (db) { try { db.close(); } catch (_) {} }
          return;
        }
        settled = true;
        if (error) reject(error);
        else resolve(db);
      }
      try { request = global.indexedDB.open(LIBRARY_DB); }
      catch (error) { finish(error); return; }
      request.onupgradeneeded = function (event) {
        databaseWasAbsent = true;
        const db = event.target.result;
        if (!hasRecords) {
          try { request.transaction.abort(); } catch (_) {}
          return;
        }
        const equipment = db.createObjectStore("equipment", { keyPath: "id" });
        equipment.createIndex("category", "category", { unique: false });
        equipment.createIndex("origin", "origin", { unique: false });
        equipment.createIndex("updatedAt", "updatedAt", { unique: false });
        const versions = db.createObjectStore("versions", { keyPath: "id" });
        versions.createIndex("equipmentId", "equipmentId", { unique: false });
        const blobs = db.createObjectStore("blobs", { keyPath: "id" });
        blobs.createIndex("equipmentId", "equipmentId", { unique: false });
        db.createObjectStore("sources", { keyPath: "id" });
        db.createObjectStore("licenses", { keyPath: "id" });
        db.createObjectStore("meta", { keyPath: "key" });
      };
      request.onerror = function () {
        if (databaseWasAbsent && !hasRecords) {
          finish(null, null);
          return;
        }
        finish(request.error || new Error("פתיחת ספריית הציוד לשחזור נכשלה."));
      };
      request.onblocked = function () {
        finish(new Error("ספריית הציוד חסומה על ידי לשונית אחרת."));
      };
      request.onsuccess = function () {
        const db = request.result;
        const names = Array.from(db.objectStoreNames);
        const missing = LIBRARY_STORES.filter(function (name) { return names.indexOf(name) === -1; });
        if (!names.length && !hasRecords) {
          finish(null, null);
          try { db.close(); } catch (_) {}
          return;
        }
        if (missing.length || names.length !== LIBRARY_STORES.length) {
          finish(new Error("מבנה ספריית הציוד אינו תואם לגרסה הנתמכת. לא בוצע שחזור חלקי."), db);
          return;
        }
        db.onversionchange = function () { db.close(); };
        finish(null, db);
      };
    });
  }

  function applyLibrarySnapshot(snapshot) {
    const hasRecords = LIBRARY_STORES.some(function (name) { return snapshot.stores[name].length > 0; });
    return openLibraryForRestore(hasRecords).then(function (db) {
      if (!db) return true;
      return new Promise(function (resolve, reject) {
        let transaction;
        let settled = false;
        function finish(error) {
          if (settled) return;
          settled = true;
          try { db.close(); } catch (_) {}
          if (error) reject(error);
          else resolve(true);
        }
        try { transaction = db.transaction(LIBRARY_STORES, "readwrite"); }
        catch (error) { finish(error); return; }
        transaction.oncomplete = function () { finish(null); };
        transaction.onerror = function () {
          finish(transaction.error || new Error("כתיבת ספריית הציוד נכשלה."));
        };
        transaction.onabort = function () {
          finish(transaction.error || new Error("שחזור ספריית הציוד בוטל."));
        };
        try {
          LIBRARY_STORES.forEach(function (name) {
            const store = transaction.objectStore(name);
            store.clear();
            snapshot.stores[name].forEach(function (record) {
              store.put(record);
            });
          });
        } catch (error) {
          try { transaction.abort(); } catch (_) { finish(error); }
        }
      });
    });
  }

  function replaceLocalStorage(snapshot) {
    const storage = global.localStorage;
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key !== null && key !== FALLBACK_LEASE_KEY) keys.push(key);
    }
    keys.forEach(function (key) { storage.removeItem(key); });
    snapshot.localStorage.forEach(function (entry) {
      if (entry[0] !== FALLBACK_LEASE_KEY) storage.setItem(entry[0], entry[1]);
    });
  }

  function applySnapshot(snapshot, coordinator) {
    return coordinator.withOperationLock("restore:apply-snapshot", async function () {
      await applyLibrarySnapshot(snapshot);
      replaceLocalStorage(snapshot);
    });
  }

  async function fingerprintSnapshot(snapshot, modules) {
    const data = {
      localStorage: snapshot.localStorage,
      stores: snapshot.stores,
      storeNames: snapshot.storeNames
    };
    const encoded = modules.serializer.encode(data, {
      maxNodes: 200000,
      maxBinaryBytes: 512 * 1024 * 1024
    });
    const payloadBlob = new Blob([JSON.stringify(encoded.payload)], { type: "application/json" });
    const payloadDigest = await modules.integrity.hashBlob(payloadBlob);
    const binaryDigests = [];
    for (const entry of encoded.binaries) {
      binaryDigests.push({
        path: entry.path,
        size: entry.blob.size,
        digest: await modules.integrity.hashBlob(entry.blob)
      });
    }
    const root = await modules.integrity.hashBlob(new Blob([
      JSON.stringify({ payload: payloadDigest, binaries: binaryDigests })
    ], { type: "application/json" }));
    return root.root;
  }

  async function captureAndVerify(expected, modules) {
    const actual = await modules.snapshot.capture();
    const expectedHash = await fingerprintSnapshot(expected, modules);
    const actualHash = await fingerprintSnapshot(actual.snapshot, modules);
    if (expectedHash !== actualHash) fail("בדיקת הנתונים לאחר השחזור נכשלה.");
    return true;
  }

  async function updateRecovery(record, status, step, error, store) {
    const updated = Object.assign({}, record, {
      status: status,
      lastCompletedStep: step,
      updatedAt: new Date().toISOString(),
      error: error ? String(error.message || error) : null
    });
    await store.putRecovery(updated);
    return updated;
  }

  async function updateStageStatus(staging, status, extra) {
    const session = await staging.getMeta("session");
    if (!session) return false;
    await staging.setMeta(Object.assign({}, session, extra || {}, {
      status: status,
      updatedAt: new Date().toISOString()
    }));
    return true;
  }

  function setMaintenanceMessage(message, showReload) {
    const overlay = global.document.getElementById("lf-maintenance-overlay");
    if (!overlay) return;
    overlay.textContent = message;
    if (showReload) {
      const button = global.document.createElement("button");
      button.type = "button";
      button.textContent = "טען מחדש את המפעל";
      button.style.cssText = "margin-top:20px;padding:14px 24px;border:0;border-radius:12px;background:#2b83d5;color:#fff;font:700 16px system-ui";
      button.addEventListener("click", function () { global.location.reload(); });
      overlay.appendChild(button);
    }
  }

  async function prepareRestore(archiveBlob) {
    const modules = dependencies();
    const verified = await modules.backup.validateArchive(archiveBlob);
    const recordCounts = validateSnapshot(verified.snapshot);
    return {
      manifest: verified.manifest,
      recordCounts: recordCounts,
      archiveSize: archiveBlob.size,
      entryCount: verified.entryCount
    };
  }

  async function restoreArchive(archiveBlob, options) {
    options = options || {};
    if (options.confirmed !== true) fail("השחזור דורש אישור מפורש לאחר הצגת תקציר הנתונים.");
    if (busy.restoring) fail("פעולת שחזור אחרת כבר מתבצעת.");

    const modules = dependencies();
    busy.restoring = true;
    let releaseMaintenance = null;
    let stageStarted = false;
    let applyStarted = false;
    let recoveryRecord = null;
    let protectionSnapshot = null;
    let protectionBackupId = null;
    const restoreId = makeId();

    try {
      await modules.coordinator.flushWrites();
      modules.coordinator.assertNoWriteErrors();

      const verified = await modules.backup.validateArchive(archiveBlob);
      const targetSnapshot = verified.snapshot;
      const recordCounts = validateSnapshot(targetSnapshot);

      releaseMaintenance = await modules.coordinator.beginMaintenance();
      setMaintenanceMessage("מכין גיבוי הגנה ובודק מקום פנוי. אין לסגור את האפליקציה.", false);
      await estimateStageSpace(targetSnapshot, archiveBlob.size);

      const protectionResult = await modules.backup.createBackup({ type: "protection" });
      protectionBackupId = protectionResult.backup.id;
      const protectionRecord = await modules.store.getBackup(protectionBackupId);
      if (!protectionRecord || protectionRecord.status !== "valid" ||
          !(await modules.integrity.verifyBlob(protectionRecord.archive, protectionRecord.integrity))) {
        fail("גיבוי ההגנה לא עבר בדיקת קריאה חוזרת. השחזור נעצר.");
      }
      const protectionVerified = await modules.backup.validateArchive(protectionRecord.archive);
      protectionSnapshot = protectionVerified.snapshot;
      validateSnapshot(protectionSnapshot);
      await estimateStageSpace(targetSnapshot, archiveBlob.size);

      const stageMetadata = {
        sourceBackupId: options.sourceBackupId || null,
        sourceName: options.sourceName || "simlab-file",
        protectionBackupId: protectionBackupId,
        recordCounts: recordCounts
      };
      await modules.staging.begin(restoreId, stageMetadata);
      stageStarted = true;
      await fillStaging(targetSnapshot, stageMetadata, modules.staging);

      const now = new Date().toISOString();
      recoveryRecord = {
        restoreId: restoreId,
        status: "prepared",
        sourceBackupId: options.sourceBackupId || null,
        protectionBackupId: protectionBackupId,
        startedAt: now,
        updatedAt: now,
        lastCompletedStep: "staging_prepared",
        error: null
      };
      await modules.store.putRecovery(recoveryRecord);

      setMaintenanceMessage("מיישם את נתוני המפעל ואת ספריית הציוד. אין לסגור את האפליקציה.", false);
      recoveryRecord = await updateRecovery(recoveryRecord, "applying", "apply_started", null, modules.store);
      await updateStageStatus(modules.staging, "applying");
      applyStarted = true;
      await applySnapshot(targetSnapshot, modules.coordinator);

      recoveryRecord = await updateRecovery(recoveryRecord, "verifying", "data_applied", null, modules.store);
      await updateStageStatus(modules.staging, "verifying");
      await captureAndVerify(targetSnapshot, modules);

      await updateStageStatus(modules.staging, "completed");
      recoveryRecord = await updateRecovery(recoveryRecord, "completed", "restore_verified", null, modules.store);
      try { await modules.staging.clear(); } catch (_) {}

      setMaintenanceMessage("השחזור הושלם ואומת. יש לטעון מחדש כדי שהמפעל ייפתח עם הנתונים ששוחזרו.", true);
      return {
        restoreId: restoreId,
        protectionBackupId: protectionBackupId,
        recordCounts: recordCounts,
        reloadRequired: true
      };
    } catch (error) {
      if (applyStarted && protectionSnapshot) {
        try {
          if (recoveryRecord) {
            try {
              recoveryRecord = await updateRecovery(recoveryRecord, "rollback_required", "rollback_started", error, modules.store);
            } catch (_) {}
          }
          setMaintenanceMessage("אירעה שגיאה. מחזיר כעת את המפעל למצב שלפני השחזור.", false);
          await applySnapshot(protectionSnapshot, modules.coordinator);
          await captureAndVerify(protectionSnapshot, modules);
          if (recoveryRecord) {
            recoveryRecord = await updateRecovery(recoveryRecord, "rolled_back", "rollback_verified", error, modules.store);
          }
          await updateStageStatus(modules.staging, "rolled_back", { rollbackVerifiedAt: new Date().toISOString() });
          try { await modules.staging.clear(); } catch (_) {}
          if (releaseMaintenance) releaseMaintenance();
        } catch (rollbackError) {
          if (recoveryRecord) {
            try {
              recoveryRecord = await updateRecovery(recoveryRecord, "recovery_required", "rollback_failed", rollbackError, modules.store);
            } catch (_) {}
          }
          try { await updateStageStatus(modules.staging, "recovery_required", { recoveryError: String(rollbackError.message || rollbackError) }); } catch (_) {}
          if (releaseMaintenance) releaseMaintenance();
          modules.coordinator.enterRecoveryMode(
            "השחזור נכשל וגם החזרה למצב הקודם לא הושלמה. המפעל ננעל כדי למנוע דריסת נתונים. גיבוי ההגנה נשמר: " +
            protectionBackupId + ". פרטי התקלה: " + String(rollbackError.message || rollbackError)
          );
          throw new Error("השחזור נכשל והחזרה למצב הקודם דורשת התאוששות: " +
            String(rollbackError.message || rollbackError));
        }
      } else {
        if (recoveryRecord) {
          try { await updateRecovery(recoveryRecord, "rolled_back", "failed_before_apply", error, modules.store); } catch (_) {}
        }
        if (stageStarted) {
          try {
            await updateStageStatus(modules.staging, "aborted", { error: String(error.message || error) });
            await modules.staging.clear();
          } catch (_) {}
        }
        if (releaseMaintenance) releaseMaintenance();
      }
      throw error;
    } finally {
      busy.restoring = false;
    }
  }

  async function restoreLocalBackup(id, options) {
    const modules = dependencies();
    const exported = await modules.backup.exportBackup(id);
    return restoreArchive(exported.blob, Object.assign({}, options || {}, {
      sourceBackupId: id,
      sourceName: "local-backup"
    }));
  }

  async function recoverPending(record, modules, releaseMaintenance) {
    if (record.status === "prepared") {
      await updateRecovery(record, "rolled_back", "recovery_no_apply_required", null, modules.store);
      await updateStageStatus(modules.staging, "rolled_back");
      try { await modules.staging.clear(); } catch (_) {}
      releaseMaintenance();
      return { blocked: false, recovered: true, rolledBack: false };
    }

    const protection = await modules.store.getBackup(record.protectionBackupId);
    if (!protection || protection.status !== "valid" || protection.type !== "protection" ||
        !(await modules.integrity.verifyBlob(protection.archive, protection.integrity))) {
      fail("גיבוי ההגנה חסר או פגום. לא ניתן להשלים התאוששות אוטומטית.");
    }
    const verified = await modules.backup.validateArchive(protection.archive);
    validateSnapshot(verified.snapshot);
    await applySnapshot(verified.snapshot, modules.coordinator);
    await captureAndVerify(verified.snapshot, modules);
    await updateRecovery(record, "rolled_back", "startup_rollback_verified", null, modules.store);
    await updateStageStatus(modules.staging, "rolled_back");
    try { await modules.staging.clear(); } catch (_) {}
    releaseMaintenance();
    return { blocked: false, recovered: true, rolledBack: true };
  }

  async function checkRecovery() {
    if (busy.recovering) return { blocked: true, reason: "recovery-check-in-progress" };
    const modules = modulesForRecovery();
    busy.recovering = true;
    try {
      const records = await modules.store.listRecovery();
      const pending = records.filter(function (record) {
        return ["prepared", "applying", "verifying", "rollback_required", "recovery_required"].indexOf(record.status) !== -1;
      });
      if (!pending.length) return { blocked: false, recovered: false };
      if (pending.length > 1) {
        modules.coordinator.enterRecoveryMode("נמצאו כמה פעולות שחזור שלא הושלמו. המפעל ננעל עד לבדיקת יומן ההתאוששות.");
        return { blocked: true, reason: "multiple-pending-restores" };
      }
      if (!modules.coordinator.canBackupRestore()) {
        modules.coordinator.enterRecoveryMode("נמצא שחזור שלא הושלם, אך Web Locks אינו זמין. המפעל ננעל כדי למנוע שינוי נתונים.");
        return { blocked: true, reason: "web-locks-unavailable" };
      }
      const release = await modules.coordinator.beginMaintenance();
      try {
        return await recoverPending(pending[0], modules, release);
      } catch (error) {
        release();
        modules.coordinator.enterRecoveryMode(
          "התאוששות אוטומטית נכשלה. המפעל ננעל כדי למנוע דריסת נתונים. יש לבדוק את גיבוי ההגנה. " +
          String(error.message || error)
        );
        return { blocked: true, reason: "recovery-failed", error: String(error.message || error) };
      }
    } catch (error) {
      modules.coordinator.enterRecoveryMode(
        "לא ניתן לבדוק את יומן ההתאוששות. המפעל ננעל כדי למנוע עבודה על נתונים לא מאומתים. " +
        String(error.message || error)
      );
      return { blocked: true, reason: "recovery-log-unavailable", error: String(error.message || error) };
    } finally {
      busy.recovering = false;
    }
  }

  global.LiveFactoryRestoreManager = Object.freeze({
    prepareRestore: prepareRestore,
    restoreArchive: restoreArchive,
    restoreLocalBackup: restoreLocalBackup,
    checkRecovery: checkRecovery,
    validateSnapshot: validateSnapshot
  });
})(window);
