(function (global) {
  "use strict";

  var FORMAT = "LIVE-FACTORY-SIMLAB";
  var FORMAT_VERSION = 1;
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
    var versionMeta = global.document && global.document.querySelector
      ? global.document.querySelector('meta[name="live-factory-version"]') : null;
    var manifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      appVersion: global.LIVE_FACTORY_VERSION || (versionMeta && versionMeta.content) || "unknown",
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

  async function verifyArchive(archiveBlob, modules) {
    var parsed = new Map();
    var binaryEntries = [];
    var seen = new Set();
    var metadata = await modules.archive.open(archiveBlob, global.zipjs || global.zip, {
      onEntry: async function (entry) {
        if (seen.has(entry.path)) fail("רשומת ארכיון כפולה: " + entry.path);
        seen.add(entry.path);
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
    var payload = parsed.get("factory.json");
    if (!manifest || manifest.format !== FORMAT || manifest.formatVersion !== FORMAT_VERSION ||
        !integrityFile || integrityFile.algorithm !== modules.integrity.algorithm ||
        !Array.isArray(integrityFile.entries) || !payload) {
      fail("קובץ SIMLAB חסר או בגרסה שאינה נתמכת.");
    }
    var integrityEntries = integrityFile.entries;
    var paths = new Set();
    for (var i = 0; i < integrityEntries.length; i++) {
      var record = integrityEntries[i];
      if (!record || typeof record.path !== "string" || paths.has(record.path)) fail("רשומת שלמות כפולה או לא תקינה.");
      paths.add(record.path);
      var itemBlob;
      if (record.path === "manifest.json") itemBlob = jsonBlob(manifest);
      else if (record.path === "factory.json") itemBlob = jsonBlob(payload);
      else {
        var binary = binaryEntries.find(function (entry) { return entry.path === record.path; });
        itemBlob = binary && binary.blob;
      }
      if (!itemBlob || itemBlob.size !== record.size ||
          !(await modules.integrity.verifyBlob(itemBlob, record.digest))) {
        fail("בדיקת שלמות נכשלה בקובץ: " + record.path);
      }
    }
    var core = {
      algorithm: integrityFile.algorithm,
      entries: integrityEntries.filter(function (entry) { return entry.path !== "manifest.json"; })
    };
    var calculatedCore = await modules.integrity.hashBlob(jsonBlob(core));
    if (calculatedCore.root !== manifest.integrityHash.root) fail("אינדקס השלמות של הארכיון שונה.");
    var referencedBinaryPaths = new Set(integrityEntries.filter(function (entry) {
      return entry.path.indexOf("blobs/") === 0;
    }).map(function (entry) { return entry.path; }));
    if (referencedBinaryPaths.size !== binaryEntries.length ||
        binaryEntries.some(function (entry) { return !referencedBinaryPaths.has(entry.path); })) {
      fail("קבצים בינאריים חסרים או לא משויכים.");
    }
    var snapshot = await modules.serializer.decode(payload, binaryEntries, {
      maxNodes: 200000,
      maxBinaryBytes: 512 * 1024 * 1024
    });
    if (!snapshot || !Array.isArray(snapshot.localStorage) ||
        !snapshot.stores || !Array.isArray(snapshot.storeNames) ||
        modules.snapshot.libraryStores.some(function (name) {
          return snapshot.storeNames.indexOf(name) === -1 || !Array.isArray(snapshot.stores[name]);
        })) {
      fail("מבנה נתוני המפעל בארכיון אינו מלא.");
    }
    return { manifest: manifest, snapshot: snapshot, entryCount: metadata.length };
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
        source: "local"
      };
      await modules.store.addBackup(record);
      buildingStored = true;

      await verifyArchive(created.blob, modules);
      var valid = await modules.store.markBackupValid(recordId, created.archiveDigest);
      backupValidated = true;
      var warnings = [];
      if (type === "regular") {
        var regular = (await modules.store.listBackups()).filter(function (item) {
          return item.type === "regular" && item.status === "valid";
        }).sort(function (a, b) {
          return String(b.createdAt).localeCompare(String(a.createdAt));
        });
        for (var i = 3; i < regular.length; i++) {
          try { await modules.store.deleteBackup(regular[i].id); }
          catch (error) { warnings.push("לא ניתן היה למחוק גיבוי ישן " + regular[i].id + ": " + error.message); }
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

  async function validateArchive(archiveBlob) {
    var modules = dependencies();
    return verifyArchive(archiveBlob, modules);
  }

  global.LiveFactoryBackupManager = Object.freeze({
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    createBackup: createBackup,
    validateArchive: validateArchive
  });
})(window);
