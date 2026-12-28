(function (global) {
  "use strict";

  var panel = null;
  var message = null;
  var list = null;
  var selectedFile = null;
  var selectedFileValidation = null;
  var busy = false;
  var autoStatus = null;
  var autoRunning = false;
  var lastAutoCheckAt = 0;
  var AUTO_CHECK_MS = 5 * 60 * 1000;
  var AUTO_MIN_GAP_MS = 10 * 60 * 1000;
  var AUTO_IDLE_MS = 60 * 1000;
  var lastInteractionAt = Date.now() - AUTO_IDLE_MS;
  var megaStatus = null;
  var megaEmail = null;
  var megaPassword = null;
  var megaCode = null;
  var megaConnectRow = null;
  var megaConnectedRow = null;

  function el(tag, text, className) {
    var node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, handler, className) {
    var node = el("button", text, className || "lf-backup-action");
    node.type = "button";
    node.addEventListener("click", handler);
    return node;
  }

  function setMessage(text, error) {
    if (!message) return;
    message.textContent = text || "";
    message.style.color = error ? "#ffb4a8" : "#b8e6c5";
  }

  function setBusy(value, text) {
    busy = value;
    if (panel) panel.setAttribute("aria-busy", value ? "true" : "false");
    if (text) setMessage(text, false);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "גודל לא ידוע";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  }

  function modules() {
    if (!global.LiveFactoryWriteCoordinator ||
        !global.LiveFactoryWriteCoordinator.canBackupRestore() ||
        !global.LiveFactoryBackupManager || !global.LiveFactoryBackupStore ||
        !global.LiveFactoryBackupRestore) {
      throw new Error("גיבוי ושחזור זמינים רק בלשונית העריכה ובדפדפן התומך ב-Web Locks.");
    }
    return {
      coordinator: global.LiveFactoryWriteCoordinator,
      manager: global.LiveFactoryBackupManager,
      store: global.LiveFactoryBackupStore,
      restore: global.LiveFactoryBackupRestore,
      snapshot: global.LiveFactoryBackupSnapshot,
      serializer: global.LiveFactoryBackupSerializer,
      archive: global.LiveFactoryBackupArchive,
      integrity: global.LiveFactoryBackupIntegrity,
      staging: global.LiveFactoryRestoreStaging
    };
  }

  async function runDiagnostics() {
    if (busy) return;
    setBusy(true, "מריץ בדיקות רכיבים. נתוני המפעל הפעילים לא ישונו…");
    var lines = [];
    var backupId = "diagnostic-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
    var restoreId = "diagnostic-restore-" + Date.now().toString(36);
    var staged = false;
    var stored = false;
    async function check(name, task) {
      try {
        await task();
        lines.push("PASS · " + name);
      } catch (error) {
        lines.push("FAIL · " + name + " — " + (error && error.message || error));
      }
      setMessage(lines.join("\n"), lines.some(function (line) { return line.indexOf("FAIL") === 0; }));
    }
    try {
      var m = modules();
      await check("צילום Snapshot לקריאה בלבד", async function () {
        var snap = await m.snapshot.capture();
        m.restore.validateSnapshot(snap);
      });
      await check("Serializer: מחזורים, Map ונתון בינארי", async function () {
        var graph = { label: "diagnostic", blob: new Blob(["simlab-test"]), map: new Map([["k", 7]]) };
        graph.self = graph;
        var encoded = m.serializer.encode(graph);
        var decoded = await m.serializer.decode(encoded.payload, encoded.binaries);
        if (decoded.self !== decoded || decoded.map.get("k") !== 7 || decoded.blob.size !== 11) {
          throw new Error("round-trip mismatch");
        }
      });
      await check("SHA-256 ותקינות תוכן", async function () {
        var blob = new Blob(["integrity-check"]);
        var digest = await m.integrity.hashBlob(blob);
        if (!(await m.integrity.verifyBlob(blob, digest))) throw new Error("valid data rejected");
        digest.root = "tampered";
        if (await m.integrity.verifyBlob(blob, digest)) throw new Error("tampered digest accepted");
      });
      var archiveBlob = null;
      await check("ZIP: יצירה, CRC וחילוץ סדרתי", async function () {
        var entries = [
          { path: "manifest.json", blob: new Blob(['{"test":true}'], { type: "application/json" }) },
          { path: "blobs/00000001.bin", blob: new Blob([new Uint8Array([0, 1, 2, 255])]) }
        ];
        archiveBlob = await m.archive.create(entries, global.zipjs || global.zip);
        var seen = [];
        var metadata = await m.archive.open(archiveBlob, global.zipjs || global.zip, {
          onEntry: async function (entry) { seen.push({ path: entry.path, size: entry.blob.size }); }
        });
        if (metadata.length !== 2 || seen.length !== 2 || seen[1].size !== 4) {
          throw new Error("archive round-trip mismatch");
        }
      });
      await check("Backup DB: שמירה, קריאה ומחיקה של רשומת בדיקה", async function () {
        if (!archiveBlob) throw new Error("ZIP test did not produce an archive");
        var record = {
          id: backupId, type: "regular", status: "building",
          createdAt: new Date().toISOString(), appVersion: "diagnostic",
          format: "LIVE-FACTORY-SIMLAB", formatVersion: 1,
          size: archiveBlob.size, recordCounts: {}, integrity: { root: "diagnostic" },
          archive: archiveBlob, source: "diagnostic"
        };
        await m.store.addBackup(record);
        stored = true;
        var readBack = await m.store.getBackup(backupId);
        if (!readBack || readBack.archive.size !== archiveBlob.size) throw new Error("archive readback mismatch");
        await m.store.markBackupValid(backupId, { root: "diagnostic-valid" });
        await m.store.deleteBackup(backupId);
        stored = false;
      });
      await check("Staging DB: כתיבה, קריאה וניקוי ללא שינוי המפעל", async function () {
        var sample = {
          localStorage: [["live-factory-diagnostic-test", "raw"]],
          storeNames: ["equipment", "versions", "blobs", "sources", "licenses", "meta"],
          stores: { equipment: [{ id: restoreId }], versions: [], blobs: [], sources: [], licenses: [], meta: [] }
        };
        await m.staging.begin(restoreId, { source: "diagnostic" });
        staged = true;
        await m.staging.writeSnapshot(restoreId, sample);
        var readBack = await m.staging.readSnapshot(restoreId);
        if (readBack.localStorage[0][1] !== "raw" || readBack.stores.equipment[0].id !== restoreId) {
          throw new Error("staging readback mismatch");
        }
        await m.staging.setStatus(restoreId, "completed");
        await m.staging.clear();
        staged = false;
      });
      if (!lines.some(function (line) { return line.indexOf("FAIL") === 0; })) {
        lines.push("הבדיקות הסתיימו. לא בוצע שחזור ולא שונו נתוני המפעל.");
      } else {
        lines.push("נמצאו כשלים. לא בוצע שחזור ולא שונו נתוני המפעל.");
      }
      setMessage(lines.join("\n"), lines.some(function (line) { return line.indexOf("FAIL") === 0; }));
    } catch (error) {
      lines.push("FAIL · בדיקת המערכת — " + (error && error.message || error));
      setMessage(lines.join("\n"), true);
    } finally {
      if (stored) {
        try { if (m) await m.store.deleteBackup(backupId, { allowBuilding: true }); } catch (_) {}
      }
      if (staged) {
        try { if (m) await m.staging.setStatus(restoreId, "rolled_back"); } catch (_) {}
        try { if (m) await m.staging.clear(); } catch (_) {}
      }
      setBusy(false);
    }
  }

  function buildPanel() {
    var style = el("style");
    style.textContent =
      "#lf-backup-panel{position:fixed;inset:calc(8px + env(safe-area-inset-top,0px)) 8px calc(8px + env(safe-area-inset-bottom,0px));z-index:99999;display:none;overflow:auto;direction:rtl;background:#101c29;color:#f4f7fb;border:1px solid #54718b;border-radius:16px;padding:16px;font:14px/1.55 system-ui;box-shadow:0 12px 40px #0009}" +
      "#lf-backup-panel.open{display:block}#lf-backup-panel h2{font-size:20px;margin:0 0 10px}" +
      "#lf-backup-panel .lf-backup-row{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}" +
      "#lf-backup-panel button{border:1px solid #6c8ba5;border-radius:10px;padding:10px 12px;background:#20384e;color:#fff;font-weight:700}" +
      "#lf-backup-panel button:disabled{opacity:.45}#lf-backup-panel .lf-backup-close{background:#49313a}" +
      "#lf-backup-panel .lf-backup-card{border:1px solid #40596f;border-radius:12px;padding:10px;margin:8px 0}" +
      "#lf-backup-panel .lf-backup-meta{color:#b6c8d8;font-size:12px;white-space:pre-wrap}" +
      "#lf-backup-panel .lf-backup-message{min-height:24px;margin:8px 0;font-weight:700}" +
      "#lf-backup-panel input{max-width:100%;color:#fff}#lf-backup-panel .lf-warning{color:#ffd28a}" +
      "#lf-backup-panel input[type=email],#lf-backup-panel input[type=password],#lf-backup-panel input[type=text]{background:#0b1622;border:1px solid #6c8ba5;border-radius:10px;padding:10px;direction:ltr;text-align:left}";
    document.head.appendChild(style);

    // אין כפתור גיבוי במסך הראשי (בקשת אורון): הפתיחה מההגדרות בלבד.
    global.LFOpenBackup = openPanel;

    panel = el("section");
    panel.id = "lf-backup-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "גיבוי ושחזור");
    var header = el("div", undefined, "lf-backup-row");
    header.style.justifyContent = "space-between";
    header.appendChild(el("h2", "גיבוי ושחזור"));
    header.appendChild(button("סגירה", closePanel, "lf-backup-close"));
    panel.appendChild(header);
    panel.appendChild(el("div", "שלושה גיבויים מלאים ועצמאיים נשמרים במכשיר. לפני שחזור נוצר גיבוי הגנה.", "lf-warning"));
    autoStatus = el("div", autoBackupEnabled() ? "גיבוי אוטומטי: פעיל. בודק כל 5 דקות, מגבה בשקט רק אם השתנה משהו ולא באמצע עבודה או שחזור. הגיבוי הידני נשאר." : "גיבוי אוטומטי: כבוי (בהגדרות). הגיבוי הידני נשאר.", "lf-warning");
    panel.appendChild(autoStatus);
    var actions = el("div", undefined, "lf-backup-row");
    actions.appendChild(button("צור גיבוי מלא", createBackup));
    actions.appendChild(button("בדיקת מערכת", runDiagnostics));
    actions.appendChild(button("רענן רשימה", refresh));
    panel.appendChild(actions);

    panel.appendChild(el("h3", "גיבוי אוטומטי ל-MEGA"));
    megaStatus = el("div", "", "lf-warning");
    panel.appendChild(megaStatus);
    megaConnectRow = el("div", undefined, "lf-backup-row");
    megaEmail = el("input"); megaEmail.type = "email"; megaEmail.placeholder = "דוא\"ל MEGA";
    megaEmail.autocomplete = "username";
    megaPassword = el("input"); megaPassword.type = "password"; megaPassword.placeholder = "סיסמת MEGA";
    megaPassword.autocomplete = "current-password";
    megaCode = el("input"); megaCode.type = "text"; megaCode.placeholder = "קוד אימות (אם יש)";
    megaCode.autocomplete = "one-time-code"; megaCode.inputMode = "numeric";
    megaConnectRow.appendChild(megaEmail);
    megaConnectRow.appendChild(megaPassword);
    megaConnectRow.appendChild(megaCode);
    megaConnectRow.appendChild(button("חבר MEGA", connectMega));
    panel.appendChild(megaConnectRow);
    panel.appendChild(el("div", "הסיסמה לא נשמרת. נשמר במכשיר רק החיבור, והגיבוי האוטומטי יעלה לתיקיית \"מפעל חי\" ב-MEGA. נשמרים שם 3 גיבויים אחרונים.", "lf-backup-meta"));
    megaConnectedRow = el("div", undefined, "lf-backup-row");
    megaConnectedRow.appendChild(button("העלה גיבוי אחרון ל-MEGA עכשיו", uploadNewestMegaManual));
    megaConnectedRow.appendChild(button("נתק MEGA", disconnectMega));
    panel.appendChild(megaConnectedRow);
    refreshMegaStatus();

    var fileRow = el("div", undefined, "lf-backup-row");
    var fileLabel = el("label", "בחר קובץ ‎.simlab לשחזור");
    var fileInput = el("input");
    fileInput.type = "file";
    fileInput.accept = ".simlab,application/octet-stream,application/zip";
    fileInput.addEventListener("change", onFileSelected);
    fileLabel.appendChild(fileInput);
    fileRow.appendChild(fileLabel);
    fileRow.appendChild(button("שחזר מהקובץ", restoreSelectedFile));
    panel.appendChild(fileRow);

    message = el("div", "", "lf-backup-message");
    panel.appendChild(message);
    panel.appendChild(el("h3", "גיבויים מקומיים"));
    list = el("div");
    panel.appendChild(list);
    document.body.appendChild(panel);
  }

  function openPanel() {
    if (!panel) buildPanel();
    panel.classList.add("open");
    refresh().catch(function (error) { setMessage(error.message || String(error), true); });
  }

  function closePanel() {
    if (busy) return;
    if (panel) panel.classList.remove("open");
  }

  async function refresh() {
    var m = modules();
    var records = await m.store.listBackups();
    list.textContent = "";
    if (!records.length) {
      list.appendChild(el("div", "עדיין לא נוצרו גיבויים.", "lf-backup-meta"));
      return;
    }
    records.forEach(function (record) {
      var card = el("div", undefined, "lf-backup-card");
      var type = record.type === "protection" ? "גיבוי הגנה"
        : record.source === "auto" ? "גיבוי אוטומטי" : "גיבוי מלא";
      card.appendChild(el("b", type + " · " + (record.status === "valid" ? "תקין" : "לא מאומת")));
      card.appendChild(el("div", new Date(record.createdAt).toLocaleString("he-IL") +
        " · " + formatBytes(record.size) + " · " + record.appVersion, "lf-backup-meta"));
      var counts = record.recordCounts || {};
      card.appendChild(el("div", "רשומות: " + Object.keys(counts).map(function (key) {
        return key + " " + counts[key];
      }).join(" · "), "lf-backup-meta"));
      var row = el("div", undefined, "lf-backup-row");
      row.appendChild(button("ייצא ‎.simlab", function () { exportBackup(record.id); }));
      if (record.status === "valid") {
        row.appendChild(button("אמת ושחזר", function () { restoreLocal(record.id); }));
      }
      card.appendChild(row);
      list.appendChild(card);
    });
  }

  function mega() { return global.LiveFactoryMegaBackup || null; }

  function refreshMegaStatus() {
    if (!megaStatus) return;
    var m = mega();
    var connected = !!(m && m.isConnected());
    if (megaConnectRow) megaConnectRow.style.display = connected ? "none" : "";
    if (megaConnectedRow) megaConnectedRow.style.display = connected ? "" : "none";
    if (!connected) {
      megaStatus.textContent = "MEGA לא מחובר. חבר פעם אחת כדי שהגיבוי האוטומטי יישמר גם בענן.";
      return;
    }
    var last = m.lastUpload();
    megaStatus.textContent = last && last.uploadedAt
      ? "MEGA מחובר. גיבוי אחרון בענן: " + new Date(last.uploadedAt).toLocaleString("he-IL") + "."
      : "MEGA מחובר. הגיבוי הבא יעלה אוטומטית לענן.";
  }

  async function maybeUploadToMega(record) {
    var mg = mega();
    if (!mg || !mg.isConnected() || !record || !record.id) return null;
    var last = mg.lastUpload();
    if (last && last.backupId === record.id) return last;
    var exported = await modules().manager.exportBackup(record.id);
    var state = await mg.uploadBackup(exported.blob, record.id);
    refreshMegaStatus();
    return state;
  }

  async function newestValidBackup() {
    var records = (await modules().store.listBackups()).filter(function (item) {
      return item.type === "regular" && item.status === "valid";
    }).sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
    return records[0] || null;
  }

  async function connectMega() {
    if (busy) return;
    var mg = mega();
    if (!mg) { setMessage("מודול MEGA לא נטען.", true); return; }
    setBusy(true, "מתחבר ל-MEGA…");
    try {
      await mg.connect(megaEmail.value, megaPassword.value, megaCode.value);
      megaPassword.value = "";
      megaCode.value = "";
      refreshMegaStatus();
      setMessage("MEGA מחובר. מעלה את הגיבוי האחרון לענן…", false);
      var newest = await newestValidBackup();
      if (!newest) {
        var created = await modules().manager.createBackup({ type: "regular" });
        newest = created.backup;
      }
      await maybeUploadToMega(newest);
      await refresh();
      setMessage("MEGA מחובר והגיבוי נשמר בענן בתיקיית \"מפעל חי\". מעכשיו הגיבוי האוטומטי עולה גם ל-MEGA.", false);
    } catch (error) {
      megaPassword.value = "";
      setMessage("חיבור MEGA נכשל: " + (error.message || error), true);
    } finally { setBusy(false); refreshMegaStatus(); }
  }

  async function disconnectMega() {
    if (busy) return;
    var mg = mega();
    if (mg) await mg.disconnect();
    refreshMegaStatus();
    setMessage("MEGA נותק. הגיבויים המקומיים נשארים במכשיר.", false);
  }

  async function uploadNewestMegaManual() {
    if (busy) return;
    setBusy(true, "מעלה גיבוי אחרון ל-MEGA…");
    try {
      var newest = await newestValidBackup();
      if (!newest) throw new Error("עדיין אין גיבוי מקומי להעלאה.");
      await maybeUploadToMega(newest);
      setMessage("הגיבוי האחרון נשמר ב-MEGA.", false);
    } catch (error) {
      setMessage("העלאה ל-MEGA נכשלה: " + (error.message || error), true);
    } finally { setBusy(false); refreshMegaStatus(); }
  }

  async function createBackup() {
    if (busy) return;
    setBusy(true, "יוצר ומאמת גיבוי מלא…");
    try {
      var m = modules();
      var result = await m.manager.createBackup({ type: "regular" });
      var megaNote = "";
      try {
        if (await maybeUploadToMega(result.backup)) megaNote = " נשמר גם ב-MEGA.";
      } catch (megaError) {
        megaNote = " ההעלאה ל-MEGA נכשלה ותתבצע שוב אוטומטית.";
      }
      await refresh();
      setMessage("הגיבוי נשמר ואומת בהצלחה." + megaNote +
        (result.warnings && result.warnings.length ? " " + result.warnings.join(" ") : ""), false);
    } catch (error) {
      setMessage("יצירת הגיבוי נכשלה: " + (error.message || error), true);
    } finally { setBusy(false); }
  }

  async function exportBackup(id) {
    if (busy) return;
    setBusy(true, "מכין קובץ לייצוא…");
    try {
      var m = modules();
      var exported = await m.manager.exportBackup(id);
      if (!exported || !(exported.blob instanceof Blob) || !exported.filename) {
        throw new Error("מנוע הייצוא לא החזיר קובץ גיבוי מאומת.");
      }
      var file = typeof File !== "undefined"
        ? new File([exported.blob], exported.filename, { type: "application/zip" }) : null;
      if (file && global.navigator.share && global.navigator.canShare &&
          global.navigator.canShare({ files: [file] })) {
        await global.navigator.share({ files: [file], title: "גיבוי LIVE-FACTORY" });
      } else {
        var url = URL.createObjectURL(exported.blob);
        var a = el("a");
        a.href = url;
        a.download = exported.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        global.setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
      }
      setMessage("הקובץ הועבר לשיתוף או להורדה. בחר שמירה ב-Files או יעד חיצוני לבחירתך.", false);
    } catch (error) {
      if (error && error.name === "AbortError") setMessage("ייצוא הקובץ בוטל.", false);
      else setMessage("ייצוא נכשל: " + (error.message || error), true);
    }
    finally { setBusy(false); }
  }

  async function onFileSelected(event) {
    selectedFile = event.target.files && event.target.files[0] || null;
    selectedFileValidation = null;
    if (!selectedFile) return;
    setBusy(true, "בודק את קובץ הגיבוי לפני שחזור…");
    try {
      var m = modules();
      selectedFileValidation = await m.manager.validateArchive(selectedFile);
      var v = selectedFileValidation;
      var counts = m.restore.validateSnapshot(v.snapshot);
      var countSummary = Object.keys(counts).map(function (key) {
        return key + ": " + counts[key];
      }).join(" · ");
      setMessage("הקובץ תקין וקשרי הרשומות אומתו. גרסה " + v.manifest.appVersion +
        ", נוצר " + new Date(v.manifest.createdAt).toLocaleString("he-IL") +
        ", " + v.entryCount + " פריטים בארכיון. " + countSummary +
        ". עדיין לא בוצע שחזור.", false);
    } catch (error) {
      setMessage("הקובץ נדחה: " + (error.message || error), true);
    } finally { setBusy(false); }
  }

  async function restoreSelectedFile() {
    if (busy || !selectedFile || !selectedFileValidation) {
      setMessage("בחר תחילה קובץ SIMLAB שעבר אימות.", true);
      return;
    }
    var summary = selectedFileValidation.manifest;
    try { modules().restore.validateSnapshot(selectedFileValidation.snapshot); }
    catch (error) { setMessage("הקובץ אינו מתאים לשחזור: " + (error.message || error), true); return; }
    if (!global.confirm("הקובץ אומת. השחזור יחליף את נתוני המפעל והספרייה. לפני כן ייווצר גיבוי הגנה. להמשיך?")) return;
    setBusy(true, "מכין גיבוי הגנה ומתחיל שחזור…");
    try {
      await modules().restore.restoreFromFile(selectedFile);
      setMessage("השחזור הושלם ואומת. האפליקציה תיטען מחדש.", false);
      global.location.reload();
    } catch (error) {
      setMessage("השחזור לא הושלם: " + (error.message || error), true);
    } finally { setBusy(false); }
  }

  async function restoreLocal(id) {
    if (busy) return;
    setBusy(true, "מאמת את הגיבוי המקומי…");
    try {
      var m = modules();
      var record = await m.store.getBackup(id);
      if (!record || record.status !== "valid") throw new Error("הגיבוי המקומי אינו תקין.");
      var exported = await m.manager.exportBackup(id);
      var verified = await m.manager.validateStoredBackup(exported.blob);
      var counts = m.restore.validateSnapshot(verified.snapshot);
      var when = new Date(verified.manifest.createdAt).toLocaleString("he-IL");
      if (!global.confirm("הגיבוי אומת ונוצר בתאריך " + when +
          ". רשומות: " + Object.keys(counts).map(function (key) { return key + " " + counts[key]; }).join(" · ") +
          ". השחזור יחליף את נתוני המפעל. לפני כן ייווצר גיבוי הגנה. להמשיך?")) return;
      setMessage("מכין גיבוי הגנה ומתחיל שחזור…", false);
      await m.restore.restoreFromBackup(id);
      global.location.reload();
    } catch (error) {
      setMessage("השחזור לא הושלם: " + (error.message || error), true);
    } finally { setBusy(false); }
  }









  function autoBackupEnabled() {
    try { return global.localStorage.getItem("live-factory-auto-backup") !== "off"; }
    catch (_) { return true; }
  }

  function setAutoStatus(text) {
    if (autoStatus) autoStatus.textContent = text;
  }

  async function autoBackupCheck(bypassIdle) {
    if (!autoBackupEnabled()) return;
    if (autoRunning || busy) return;
    // לא באמצע עבודה: מחכים לדקה בלי מגע/מקלדת (אלא כשעוזבים את האפליקציה).
    if (!bypassIdle && Date.now() - lastInteractionAt < AUTO_IDLE_MS) return;
    // לא באמצע שחזור/תחזוקה ולא כשהפאנל פתוח לעבודה ידנית.
    if (document.getElementById("lf-maintenance-overlay")) return;
    try {
      if (global.localStorage.getItem("live-factory:maintenance:v1")) return;
    } catch (_) {}
    if (panel && panel.classList.contains("open")) return;
    autoRunning = true;
    lastAutoCheckAt = Date.now();
    try {
      var m = modules();
      var records = (await m.store.listBackups()).filter(function (item) {
        return item.type === "regular" && item.status === "valid";
      }).sort(function (a, b) {
        return String(b.createdAt).localeCompare(String(a.createdAt));
      });
      var newest = records[0] || null;
      if (newest && Date.now() - Date.parse(newest.createdAt) < AUTO_MIN_GAP_MS) {
        await maybeUploadToMega(newest).catch(function () {});
        return;
      }
      var snapshot = await m.snapshot.capture();
      var fingerprint = await m.manager.fingerprintSnapshot(snapshot);
      if (newest && newest.fingerprint && newest.fingerprint === fingerprint) {
        await maybeUploadToMega(newest).catch(function () {});
        setAutoStatus("גיבוי אוטומטי: פעיל. אין שינוי מאז הגיבוי האחרון.");
        return;
      }
      var createdAuto = await m.manager.createBackup({ type: "regular", source: "auto" });
      var megaOk = false;
      try { megaOk = !!(await maybeUploadToMega(createdAuto.backup)); } catch (_) {}
      setAutoStatus("גיבוי אוטומטי: נשמר ואומת ב־" +
        new Date().toLocaleTimeString("he-IL") + ". נשמרים 3 גיבויים." +
        (megaOk ? " נשמר גם ב-MEGA." : ""));
      if (panel && panel.classList.contains("open")) {
        refresh().catch(function () {});
      }
    } catch (error) {
      // שקט: לא מפריעים לעבודה. ננסה שוב בבדיקה הבאה.
      setAutoStatus("גיבוי אוטומטי: פעיל. הבדיקה האחרונה לא הושלמה, תתבצע בדיקה נוספת.");
    } finally {
      autoRunning = false;
    }
  }

  ["pointerdown", "touchstart", "keydown", "wheel"].forEach(function (name) {
    document.addEventListener(name, function () { lastInteractionAt = Date.now(); },
      { passive: true, capture: true });
  });

  document.addEventListener("lf-auto-backup-changed", function (event) {
    var on = !event.detail || event.detail.on !== false;
    setAutoStatus(on
      ? "גיבוי אוטומטי: פעיל. בודק כל 5 דקות, מגבה בשקט רק אם השתנה משהו ולא באמצע עבודה או שחזור. הגיבוי הידני נשאר."
      : "גיבוי אוטומטי: כבוי (בהגדרות). הגיבוי הידני נשאר.");
  });

  buildPanel();
  global.setTimeout(function () { autoBackupCheck(false); }, 20000);
  global.setInterval(function () {
    if (!document.hidden) autoBackupCheck(false);
  }, AUTO_CHECK_MS);
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      autoBackupCheck(true);
    } else if (Date.now() - lastAutoCheckAt >= AUTO_CHECK_MS) {
      autoBackupCheck(false);
    }
  });
})(window);
