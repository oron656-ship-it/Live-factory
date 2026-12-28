(function (global) {
  "use strict";

  // חיבור MEGA לגיבוי אוטומטי בענן.
  // הסיסמה מוזנת פעם אחת בתוך האפליקציה ואינה נשמרת בשום מקום.
  // נשמר במכשיר רק session של MEGA, במפתח שאינו נכנס לגיבוי .simlab
  // (ה-allowlist של הגיבוי כולל רק live-factory-* ו-lf-unlock-v79).
  var SESSION_KEY = "lf-mega-session-v1";
  var STATE_KEY = "lf-mega-state-v1";
  var FOLDER_NAME = "מפעל חי";
  var FILE_PREFIX = "live-factory-auto-";
  var KEEP_REMOTE = 3;

  var libraryPromise = null;
  var storagePromise = null;

  function loadLibrary() {
    if (global.mega && global.mega.Storage) return Promise.resolve(global.mega);
    if (!libraryPromise) {
      libraryPromise = new Promise(function (resolve, reject) {
        var script = document.createElement("script");
        script.src = "./vendor/megajs.min.js";
        script.onload = function () {
          if (global.mega && global.mega.Storage) resolve(global.mega);
          else reject(new Error("ספריית MEGA לא נטענה."));
        };
        script.onerror = function () {
          libraryPromise = null;
          reject(new Error("טעינת ספריית MEGA נכשלה. בדוק חיבור לאינטרנט."));
        };
        document.head.appendChild(script);
      });
    }
    return libraryPromise;
  }

  function readSession() {
    try {
      var raw = global.localStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  }

  function isConnected() {
    return !!readSession();
  }

  function readState() {
    try {
      var raw = global.localStorage.getItem(STATE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) { return null; }
  }

  function writeState(state) {
    try { global.localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (_) {}
  }

  function lastUpload() {
    return readState();
  }

  async function connect(email, password, secondFactorCode) {
    if (!email || !password) throw new Error("יש להזין דוא\"ל וסיסמה של MEGA.");
    var mega = await loadLibrary();
    var options = { email: String(email).trim(), password: String(password) };
    if (secondFactorCode) options.secondFactorCode = String(secondFactorCode).trim();
    var storage = new mega.Storage(options);
    try {
      await storage.ready;
    } catch (error) {
      try { await storage.close(); } catch (_) {}
      throw new Error("ההתחברות ל-MEGA נכשלה: " + (error && error.message || error));
    }
    // שומרים session בלבד, לא סיסמה.
    global.localStorage.setItem(SESSION_KEY, JSON.stringify(storage.toJSON()));
    storagePromise = Promise.resolve(storage);
    return true;
  }

  async function disconnect() {
    try { global.localStorage.removeItem(SESSION_KEY); } catch (_) {}
    try { global.localStorage.removeItem(STATE_KEY); } catch (_) {}
    if (storagePromise) {
      try {
        var storage = await storagePromise;
        await storage.close();
      } catch (_) {}
      storagePromise = null;
    }
  }

  async function getStorage() {
    var session = readSession();
    if (!session) throw new Error("MEGA לא מחובר.");
    if (!storagePromise) {
      storagePromise = (async function () {
        var mega = await loadLibrary();
        var storage = mega.Storage.fromJSON(session);
        await storage.reload();
        return storage;
      })().catch(function (error) {
        storagePromise = null;
        throw error;
      });
    }
    return storagePromise;
  }

  function isFolder(node) {
    return node && (node.directory === true || Array.isArray(node.children));
  }

  async function ensureFolder(storage) {
    var children = (storage.root && storage.root.children) || [];
    for (var i = 0; i < children.length; i++) {
      if (children[i].name === FOLDER_NAME && isFolder(children[i])) return children[i];
    }
    return storage.mkdir(FOLDER_NAME);
  }

  async function pruneRemote(folder) {
    var files = (folder.children || []).filter(function (node) {
      return node && !isFolder(node) && typeof node.name === "string" &&
        node.name.indexOf(FILE_PREFIX) === 0 && /\.simlab$/.test(node.name);
    }).sort(function (a, b) { return String(b.name).localeCompare(String(a.name)); });
    for (var i = KEEP_REMOTE; i < files.length; i++) {
      try { await files[i].delete(true); } catch (_) {}
    }
  }

  // מעלה קובץ גיבוי לתיקיית "מפעל חי" ב-MEGA. לא נוגע בקבצים אחרים בתיקייה.
  async function uploadBackup(blob, backupId) {
    if (!(blob instanceof Blob)) throw new Error("אין קובץ גיבוי להעלאה.");
    var storage = await getStorage();
    var folder = await ensureFolder(storage);
    var stamp = new Date().toISOString().replace(/[:.]/g, "-");
    var filename = FILE_PREFIX + stamp + ".simlab";
    var data = new Uint8Array(await blob.arrayBuffer());
    var upload = folder.upload({ name: filename, size: data.length }, data);
    await upload.complete;
    // מרעננים את רשימת התיקייה לפני ניקוי ישנים.
    try { await storage.reload(); folder = await ensureFolder(storage); } catch (_) {}
    await pruneRemote(folder);
    var state = {
      backupId: backupId || null,
      filename: filename,
      uploadedAt: new Date().toISOString(),
      size: blob.size
    };
    writeState(state);
    return state;
  }

  global.LiveFactoryMegaBackup = Object.freeze({
    isConnected: isConnected,
    connect: connect,
    disconnect: disconnect,
    uploadBackup: uploadBackup,
    lastUpload: lastUpload,
    folderName: FOLDER_NAME
  });
})(window);
