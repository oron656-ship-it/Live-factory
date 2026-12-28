(function () {
  "use strict";
  var output = document.getElementById("result");
  var button = document.getElementById("run");
  function assert(value, message) { if (!value) throw new Error(message); }
  button.addEventListener("click", function () {
    button.disabled = true;
    var api = window.LiveFactoryBackupRestore;
    var base = {
      localStorage: [["live-factory-stage0-layout-v1", '{"items":[]}']],
      storeNames: ["equipment", "versions", "blobs", "sources", "licenses", "meta"],
      stores: { equipment: [], versions: [], blobs: [], sources: [], licenses: [], meta: [] }
    };
    var lines = [], passed = 0, failed = 0;
    function test(name, fn) {
      try { fn(); passed++; lines.push("PASS " + name); }
      catch (error) { failed++; lines.push("FAIL " + name + " — " + (error.message || error)); }
    }
    test("accepts complete empty library snapshot", function () {
      var result = api.validateSnapshot(base);
      assert(result.totalRecords === 0 && result.localStorageEntries === 1, "wrong validation summary");
    });
    test("rejects missing object store", function () {
      var data = Object.assign({}, base, { stores: { equipment: [], versions: [], blobs: [], sources: [], licenses: [] } });
      var rejected = false; try { api.validateSnapshot(data); } catch (_) { rejected = true; }
      assert(rejected, "missing store accepted");
    });
    test("rejects duplicate primary keys", function () {
      var data = Object.assign({}, base, { stores: Object.assign({}, base.stores, { equipment: [{ id: "eq-1" }, { id: "eq-1" }] }) });
      var rejected = false; try { api.validateSnapshot(data); } catch (_) { rejected = true; }
      assert(rejected, "duplicate key accepted");
    });
    test("rejects broken equipment version relation", function () {
      var data = Object.assign({}, base, { stores: Object.assign({}, base.stores, { equipment: [{ id: "eq-1", currentVersionId: "ver-missing" }] }) });
      var rejected = false; try { api.validateSnapshot(data); } catch (_) { rejected = true; }
      assert(rejected, "broken relation accepted");
    });
    test("rejects orphaned equipment library records", function () {
      var data = Object.assign({}, base, { stores: Object.assign({}, base.stores, { blobs: [{ id: "blob-1", equipmentId: "eq-missing" }] }) });
      var rejected = false; try { api.validateSnapshot(data); } catch (_) { rejected = true; }
      assert(rejected, "orphan blob accepted");
    });
    test("rejects LocalStorage keys belonging to another app", function () {
      var data = Object.assign({}, base, { localStorage: [["simulation-lab-layout", "raw-value"]] });
      var rejected = false; try { api.validateSnapshot(data); } catch (_) { rejected = true; }
      assert(rejected, "another app's LocalStorage key was accepted");
    });
    test("rejects unknown lf-prefixed LocalStorage keys", function () {
      var data = Object.assign({}, base, { localStorage: [["lf-foreign-app-setting", "raw-value"]] });
      var rejected = false;
      try { api.validateSnapshot(data); } catch (_) { rejected = true; }
      assert(rejected, "unknown lf-prefixed key was accepted");
    });
    test("rejects the transient editor lease key in a snapshot", function () {
      var data = Object.assign({}, base, { localStorage: [["live-factory:editor-lease:v1", "temporary"]] });
      var rejected = false; try { api.validateSnapshot(data); } catch (_) { rejected = true; }
      assert(rejected, "transient editor lease key accepted");
    });
    output.textContent = lines.join("\n") + "\n\nRESULT: " + passed + " passed, " + failed + " failed";
    button.disabled = false;
  });
})();
