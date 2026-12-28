(function (global) {
  "use strict";

  var FORMAT = "LIVE-FACTORY-SIMLAB";
  var FORMAT_VERSION = 1;
  var INTERNAL_ARCHIVE_LIMITS = Object.freeze({
    maxEntryBytes: 512 * 1024 * 1024,
    maxTotalBytes: 512 * 1024 * 1024,
    maxArchiveBytes: 576 * 1024 * 1024,
    maxCompressionRatio: 1100
  });
  var busy = false;

  function fail(message) {
    throw new Error("Backup manager: " + message);
  }

  function dependencies() {
    var coordinator = global.LiveFactoryWriteCoordinator;
    var snapshot = global.LiveFactoryBackupSnapshot;
    var serializer = global.LiveFactoryBackupSerializer;
    var archive = global.LiveFactoryBackupArchive;
    var integrity = global.LiveFactoryBackupIntegrity;
    var store = global.LiveFactoryBackupStore;
    if (!coordinator || !snapshot || !serializer || !archive || !integrity || !store) {
      fail("אחד ממודולי הגיבוי חסר. לא ניתן להתחיל פעולה.");
    }
    if (!coordinator.canBackupRestore()) {
      fail("גיבוי ושחזור זמינים רק בלשונית העריכה ובדפדפן התומך ב-Web Locks.");
    }
    if (global.__liveFactoryZipError) fail("הפעלת ספריית ZIP המקומית נכשלה: " + global.__liveFactoryZipError);
    if (!(global.zipjs || global.zip)) fail("ספריית ZIP המקומית לא נטענה.");
    return { coordinator: coordinator, snapshot: snapshot, serializer: serializer,
      archive: archive, integrity: integrity, store: store };
  }

  function countRecords(snapshot) {
    var result = { localStorageEntries: snapshot.localStorage.length };
    snapshot.storeNames.forEach(function (name) {
      result[name] = snapshot.stores[name].length;
    });
    return result;
  }

  function jsonBlob(value) {
    return new Blob([JSON.stringify(value)], { type: "application/json" });
  }

  async function getAppVersion() {
    if (global.LIVE_FACTORY_VERSION) return String(global.LIVE_FACTORY_VERSION);
    var meta = global.document && global.document.querySelector
      ? global.document.querySelector('meta[name="live-factory-version"]') : null;
    if (meta && meta.content) return meta.content;
    try {
      if (global.caches && typeof global.caches.keys === "function") {
        var keys = await global.caches.keys();
        var match = keys.filter(function (key) { return key.indexOf("live-factory-") === 0; })[0];
        if (match) return match.slice("live-factory-".length);
      }
    } catch (_) {}
    return "unknown";
  }

  async function checkAvailableSpace(requiredBytes) {
    if (!global.navigator.storage || typeof global.navigator.storage.estimate !== "function") return;
    var estimate;
    try { estimate = await global.navigator.storage.estimate(); }
    catch (_) { return; }
    if (!estimate || !Number.isFinite(estimate.quota) || !Number.isFinite(estimate.usage)) return;
    var available = Math.max(0, estimate.quota - estimate.usage);
    var reserve = Math.max(10 * 1024 * 1024, Math.ceil(requiredBytes * 0.15));
    if (available < requiredBytes + reserve) {
      fail("אין מספיק מקום פנוי לשמירת גיבוי מלא. נדרש מקום נוסף של כ-" +
        Math.ceil((requiredBytes + reserve - available) / (1024 * 1024)) + " MB. לא נמחקו גיבויים קיימים.");
    }
  }

  async function makeArchive(snapshot, modules) {
    var encoded = modules.serializer.encode(snapshot, {
      maxNodes: 200000,
      maxBinaryBytes: 512 * 1024 * 1024
    });
    var payload = jsonBlob(encoded.payload);
    var payloadEntries = [{ path: "factory.json", blob: payload, compression: "deflate" }]
      .concat(encoded.binaries.map(function (entry) {
        return { path: entry.path, blob: entry.blob, compression: "store" };
      }));

    var integrityEntries = [];
    for (var i = 0; i < payloadEntries.length; i++) {
      var item = payloadEntries[i];
      integrityEntries.push({
        path: item.path,
        size: item.blob.size,
        digest: await modules.integrity.hashBlob(item.blob)
      });
    }

    var integrityCore = { algorithm: modules.integrity.algorithm, entries: integrityEntries };
    var integrityHash = await modules.integrity.hashBlob(jsonBlob(integrityCore));
    var manifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      appVersion: await getAppVersion(),
      payload: "factory.json",
      libraryStores: snapshot.storeNames,
      localStorageKeys: snapshot.localStorage.map(function (entry) { return entry[0]; }),
      recordCounts: countRecords(snapshot),
      integrityAlgorithm: modules.integrity.algorithm,
      integrityHash: integrityHash
    };
    var manifestBlob = jsonBlob(manifest);
    var manifestDigest = await modules.integrity.hashBlob(manifestBlob);
    var integrityFile = jsonBlob({
      algorithm: modules.integrity.algorithm,
      entries: integrityEntries.concat([{
        path: "manifest.json",
        size: manifestBlob.size,
        digest: manifestDigest
      }])
    });

    var archiveEntries = [
      { path: "manifest.json", blob: manifestBlob, compression: "deflate" },
      { path: "integrity.json", blob: integrityFile, compression: "deflate" }
    ].concat(payloadEntries);
    var archiveBlob = await modules.archive.create(archiveEntries, global.zipjs || global.zip);
    if (!(archiveBlob instanceof Blob) || archiveBlob.size < 22) fail("יצירת קובץ SIMLAB נכשלה.");
    var archiveDigest = await modules.integrity.hashBlob(archiveBlob);
    return {
      blob: archiveBlob,
      manifest: manifest,
      archiveDigest: archiveDigest,
      integrityEntries: integrityEntries
    };
  }

  async function verifyArchive(archiveBlob, modules, openLimits) {
    var parsed = new Map();
    var actualBlobs = new Map();
    var binaryEntries = [];
    var seen = new Set();
    var metadata = await modules.archive.open(archiveBlob, global.zipjs || global.zip, {
      limits: openLimits || undefined,
      onEntry: async function (entry) {
        if (seen.has(entry.path)) fail("רשומת ארכיון כפולה: " + entry.path);
        seen.add(entry.path);
        actualBlobs.set(entry.path, entry.blob);
        if (entry.path === "manifest.json" || entry.path === "integrity.json" ||
            entry.path === "factory.json") {
          parsed.set(entry.path, JSON.parse(await entry.blob.text()));
        } else if (entry.path.indexOf("blobs/") === 0) {
          binaryEntries.push({ path: entry.path, blob: entry.blob });
        } else {
          fail("קובץ לא מוכר בארכיון: " + entry.path);
        }
      }
    });

    var manifest = parsed.get("manifest.json");
    var integrityFile = parsed.get("integrity.json");
    var snapshot = parsed.get("factory.json");
    if (!manifest || manifest.format !== FORMAT || manifest.formatVersion !== FORMAT_VERSION ||
        manifest.payload !== "factory.json" || !manifest.integrityHash ||
        manifest.integrityHash.algorithm !== modules.integrity.algorithm ||
        typeof manifest.integrityHash.root !== "string" ||
        !Array.isArray(manifest.libraryStores) || !manifest.recordCounts ||
        !Array.isArray(manifest.localStorageKeys) ||
        !integrityFile || integrityFile.algorithm !== modules.integrity.algorithm ||
        !Array.isArray(integrityFile.entries) || !snapshot) {
      fail("קובץ SIMLAB חסר או בגרסה שאינה נתמכת.");
    }

    var integrityEntries = integrityFile.entries;
    var paths = new Set();
    var hasManifest = false;
    var hasFactory = false;
    for (var i = 0; i < integrityEntries.length; i++) {
      var record = integrityEntries[i];
      if (!record || typeof record.path !== "string" || paths.has(record.path)) {
        fail("רשומת שלמות כפולה או לא תקינה.");
      }
      paths.add(record.path);
      if (record.path === "integrity.json") fail("integrity.json אינו יכול לאמת את עצמו.");
      if (record.path === "manifest.json") hasManifest = true;
      if (record.path === "factory.json") hasFactory = true;
      if (record.path !== "manifest.json" && record.path !== "factory.json" &&
          record.path.indexOf("blobs/") !== 0) {
        fail("נתיב payload לא מוכר: " + record.path);
      }
      var itemBlob = actualBlobs.get(record.path);
      if (!itemBlob || itemBlob.size !== record.size ||
          !(await modules.integrity.verifyBlob(itemBlob, record.digest))) {
        fail("בדיקת שלמות נכשלה בקובץ: " + record.path);
      }
    }

    if (!hasManifest || !hasFactory || integrityEntries.length !== metadata.length - 1 ||
        paths.size !== actualBlobs.size - 1) {
      fail("מספר קובצי הארכיון אינו תואם לאינדקס השלמות.");
    }

    var core = {
      algorithm: integrityFile.algorithm,
      entries: integrityEntries.filter(function (entry) { return entry.path !== "manifest.json"; })
    };
    var calculatedCore = await modules.integrity.hashBlob(jsonBlob(core));
    if (calculatedCore.root !== manifest.integrityHash.root) {
      fail("אינדקס השלמות של הארכיון שונה.");
    }

    var referencedBinaryPaths = new Set(integrityEntries.filter(function (entry) {
      return entry.path.indexOf("blobs/") === 0;
    }).map(function (entry) { return entry.path; }));
    if (referencedBinaryPaths.size !== binaryEntries.length ||
        binaryEntries.some(function (entry) { return !referencedBinaryPaths.has(entry.path); })) {
      fail("קבצים בינאריים חסרים או לא משויכים.");
    }

    var decoded = await modules.serializer.decode(snapshot, binaryEntries, {
      maxNodes: 200000,
      maxBinaryBytes: 512 * 1024 * 1024
    });
    if (!decoded || !Array.isArray(decoded.localStorage) ||
        !decoded.stores || !Array.isArray(decoded.storeNames) ||
        decoded.storeNames.join("|") !== modules.snapshot.libraryStores.join("|") ||
        manifest.libraryStores.join("|") !== modules.snapshot.libraryStores.join("|") ||
        modules.snapshot.libraryStores.some(function (name) {
          return !Array.isArray(decoded.stores[name]);
        })) {
      fail("מבנה נתוני המפעל בארכיון אינו מלא.");
    }

    var localKeys = new Set();
    decoded.localStorage.forEach(function (entry) {
      if (!Array.isArray(entry) || entry.length !== 2 ||
          typeof entry[0] !== "string" || typeof entry[1] !== "string" || localKeys.has(entry[0]) ||
          entry[0] === "live-factory:editor-lease:v1" ||
          entry[0] === "live-factory:maintenance:v1" ||
          !(entry[0].indexOf("live-factory-") === 0 || entry[0] === "lf-unlock-v79")) {
        fail("רשומות LocalStorage בארכיון אינן תקינות או אינן שייכות ל-Live Factory.");
      }
      localKeys.add(entry[0]);
    });
    var manifestKeys = new Set(manifest.localStorageKeys);
    if (manifest.localStorageKeys.some(function (key) { return typeof key !== "string"; }) ||
        manifestKeys.size !== localKeys.size ||
        manifestKeys.size !== manifest.localStorageKeys.length ||
        Array.from(localKeys).some(function (key) { return !manifestKeys.has(key); })) {
      fail("רשימת מפתחות LocalStorage אינה תואמת לתוכן הגיבוי.");
    }

    var expectedCounts = countRecords(decoded);
    Object.keys(expectedCounts).forEach(function (key) {
      if (!manifest.recordCounts || manifest.recordCounts[key] !== expectedCounts[key]) {
        fail("מספר הרשומות אינו תואם עבור " + key + ".");
      }
    });

    return {
      manifest: manifest,
      snapshot: decoded,
      entryCount: metadata.length,
      archiveDigest: await modules.integrity.hashBlob(archiveBlob)
    };
  }

  async function fingerprintSnapshot(snapshot) {
    var modules = dependencies();
    var encoded = modules.serializer.encode({
      localStorage: snapshot.localStorage,
      storeNames: snapshot.storeNames,
      stores: snapshot.stores
    }, { maxNodes: 200000, maxBinaryBytes: 512 * 1024 * 1024 });
    var parts = [{ path: "factory.json", size: jsonBlob(encoded.payload).size,
      digest: await modules.integrity.hashBlob(jsonBlob(encoded.payload)) }];
    for (var i = 0; i < encoded.binaries.length; i++) {
      parts.push({ path: encoded.binaries[i].path, size: encoded.binaries[i].blob.size,
        digest: await modules.integrity.hashBlob(encoded.binaries[i].blob) });
    }
    var hash = await modules.integrity.hashBlob(jsonBlob(parts));
    return hash.root;
  }

  async function createBackup(options) {
    options = options || {};
    if (busy) fail("פעולת גיבוי אחרת כבר מתבצעת.");
    var modules = dependencies();
    busy = true;
    var recordId = "lfb-" + Date.now().toString(36) + "-" +
      Math.random().toString(36).slice(2, 10);
    var type = options.type === "protection" ? "protection" : "regular";
    var buildingStored = false;
    var backupValidated = false;
    try {
      var snapshot = await modules.snapshot.capture();
      var created = await makeArchive(snapshot, modules);
      await checkAvailableSpace(created.blob.size);

      var record = {
        id: recordId,
        type: type,
        status: "building",
        createdAt: created.manifest.createdAt,
        appVersion: created.manifest.appVersion,
        format: FORMAT,
        formatVersion: FORMAT_VERSION,
        size: created.blob.size,
        recordCounts: created.manifest.recordCounts,
        integrity: created.archiveDigest,
        archive: created.blob,
        fingerprint: await fingerprintSnapshot(snapshot),
        source: options.source === "auto" ? "auto" : "local"
      };
      await modules.store.addBackup(record);
      buildingStored = true;

      var storedRecord = await modules.store.getBackup(recordId);
      if (!storedRecord || !(storedRecord.archive instanceof Blob) ||
          storedRecord.archive.size !== created.blob.size ||
          !(await modules.integrity.verifyBlob(storedRecord.archive, created.archiveDigest))) {
        fail("הגיבוי הזמני שנכתב ל־IndexedDB לא עבר בדיקת קריאה חוזרת.");
      }
      await verifyArchive(storedRecord.archive, modules, INTERNAL_ARCHIVE_LIMITS);
      var valid = await modules.store.markBackupValid(recordId, created.archiveDigest);
      backupValidated = true;
      var warnings = [];
      if (type === "regular") {
        var regular = (await modules.store.listBackups()).filter(function (item) {
          return item.type === "regular" && item.status === "valid";
        }).sort(function (a, b) {
          return String(b.createdAt).localeCompare(String(a.createdAt));
        });
        var hasContent = function (item) {
          if (!item.recordCounts) return true;
          return Object.keys(item.recordCounts).some(function (key) { return item.recordCounts[key] > 0; });
        };
        var newestWithContent = regular.find(hasContent);
        for (var i = 3; i < regular.length; i++) {
          if (newestWithContent && regular[i].id === newestWithContent.id) continue;
          try { await modules.store.deleteBackup(regular[i].id); }
          catch (error) { warnings.push("לא ניתן היה למחוק גיבוי ישן " + regular[i].id + ": " + error.message); }
        }
      }
      if (type === "protection") {
        try {
          var protectionWarnings = await pruneProtectionBackups(modules);
          warnings = warnings.concat(protectionWarnings);
        } catch (cleanupError) {
          warnings.push("גיבוי ההגנה נשמר ואומת, אך ניקוי גיבויי הגנה ישנים נכשל: " +
            (cleanupError && cleanupError.message || cleanupError));
        }
      }
      return { backup: valid, warnings: warnings };
    } catch (error) {
      if (buildingStored && !backupValidated) {
        try { await modules.store.deleteBackup(recordId, { allowBuilding: true }); } catch (_) {}
      }
      throw error;
    } finally {
      busy = false;
    }
  }

  async function pruneProtectionBackups(modules) {
    var recovery = await modules.store.listRecovery();
    var pinned = new Set();
    var activeStatuses = ["prepared", "applying", "verifying", "rollback_required", "recovery_required"];
    recovery.forEach(function (entry) {
      if (entry && activeStatuses.indexOf(entry.status) !== -1 &&
          typeof entry.protectionBackupId === "string" && entry.protectionBackupId) {
        pinned.add(entry.protectionBackupId);
      }
    });

    var protections = (await modules.store.listBackups()).filter(function (item) {
      return item.type === "protection" && item.status === "valid";
    }).sort(function (a, b) {
      return String(b.createdAt).localeCompare(String(a.createdAt));
    });

    var keep = new Set(protections.slice(0, 3).map(function (item) { return item.id; }));
    pinned.forEach(function (id) { keep.add(id); });
    var warnings = [];
    for (var i = 0; i < protections.length; i++) {
      if (keep.has(protections[i].id)) continue;
      try {
        await modules.store.deleteBackup(protections[i].id, { allowProtection: true });
      } catch (error) {
        warnings.push("לא ניתן היה למחוק גיבוי הגנה ישן " + protections[i].id + ": " + error.message);
      }
    }
    return warnings;
  }

  async function validateArchive(archiveBlob) {
    var modules = dependencies();
    return verifyArchive(archiveBlob, modules);
  }

  async function validateStoredBackup(archiveBlob) {
    var modules = dependencies();
    return verifyArchive(archiveBlob, modules, INTERNAL_ARCHIVE_LIMITS);
  }

  async function exportBackup(id) {
    var modules = dependencies();
    var record = await modules.store.getBackup(id);
    if (!record || record.status !== "valid" || !(record.archive instanceof Blob)) {
      fail("הגיבוי המבוקש אינו קיים או אינו מאומת.");
    }
    if (!(await modules.integrity.verifyBlob(record.archive, record.integrity))) {
      fail("בדיקת checksum של הגיבוי המקומי נכשלה.");
    }
    await verifyArchive(record.archive, modules, INTERNAL_ARCHIVE_LIMITS);
    return {
      blob: record.archive,
      filename: "live-factory-" + String(record.createdAt).replace(/[:.]/g, "-") + ".simlab"
    };
  }

  global.LiveFactoryBackupManager = Object.freeze({
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    createBackup: createBackup,
    fingerprintSnapshot: fingerprintSnapshot,
    validateArchive: validateArchive,
    validateStoredBackup: validateStoredBackup,
    exportBackup: exportBackup
  });
})(window);
