(function () {
  "use strict";
  const output = document.getElementById("result");
  const button = document.getElementById("run");

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  async function run() {
    button.disabled = true;
    const lines = [];
    let passed = 0;
    let failed = 0;

    async function test(name, fn) {
      try {
        await fn();
        passed++;
        lines.push("PASS  " + name);
      } catch (error) {
        failed++;
        lines.push("FAIL  " + name + " — " + (error && error.message || error));
      }
      output.textContent = lines.join("\n");
    }

    const api = window.LiveFactoryBackupSerializer;
    assert(api && api.version === 1, "serializer script did not load");

    await test("cyclic objects and shared references", async function () {
      const shared = { value: 17 };
      const source = { left: shared, right: shared };
      source.self = source;
      const packed = api.encode(source);
      const restored = await api.decode(packed.payload, packed.binaries);
      assert(restored.self === restored, "cycle was not preserved");
      assert(restored.left === restored.right, "shared identity was not preserved");
      assert(restored.left.value === 17, "nested value changed");
    });

    await test("sparse arrays and special primitives", async function () {
      const source = [];
      source.length = 4;
      source[1] = undefined;
      source[3] = -0;
      source.extra = NaN;
      const packed = api.encode(source);
      const restored = await api.decode(packed.payload, packed.binaries);
      assert(restored.length === 4 && !(0 in restored) && (1 in restored), "array holes changed");
      assert(Object.is(restored[3], -0), "negative zero changed");
      assert(Number.isNaN(restored.extra), "NaN changed");
    });

    await test("Map, Set, Date, RegExp and null-prototype objects", async function () {
      const nullObject = Object.create(null);
      nullObject.safe = "value";
      const source = {
        map: new Map([["k", nullObject]]),
        set: new Set(["a", "b"]),
        date: new Date("2024-02-03T04:05:06.000Z"),
        regexp: /factory\\d+/gi
      };
      const restored = await api.decode(api.encode(source).payload, []);
      assert(restored.map.get("k").safe === "value", "Map value changed");
      assert(Object.getPrototypeOf(restored.map.get("k")) === null, "null prototype changed");
      assert(restored.set.has("b"), "Set value missing");
      assert(restored.date.toISOString() === source.date.toISOString(), "Date changed");
      assert(restored.regexp.source === source.regexp.source && restored.regexp.flags === source.regexp.flags, "RegExp changed");
    });

    await test("Blob and File binary payloads", async function () {
      const blob = new Blob(["binary-test"], { type: "text/plain" });
      const file = new File(["file-test"], "fixture.txt", { type: "text/plain", lastModified: 1234 });
      const source = { blob: blob, file: file };
      const packed = api.encode(source);
      const restored = await api.decode(packed.payload, packed.binaries);
      assert(await restored.blob.text() === "binary-test", "Blob bytes changed");
      assert(restored.blob.type === "text/plain", "Blob MIME changed");
      assert(restored.file.name === "fixture.txt" && restored.file.lastModified === 1234, "File metadata changed");
      assert(await restored.file.text() === "file-test", "File bytes changed");
    });

    await test("ArrayBuffer, typed views and shared backing buffer", async function () {
      const buffer = new ArrayBuffer(16);
      const bytes = new Uint8Array(buffer);
      bytes.set([1, 2, 3, 4], 4);
      const source = { buffer: buffer, bytes: bytes, view: new DataView(buffer, 4, 4) };
      const packed = api.encode(source);
      const restored = await api.decode(packed.payload, packed.binaries);
      assert(restored.bytes.buffer === restored.buffer, "shared ArrayBuffer identity changed");
      assert(restored.bytes[4] === 1 && restored.view.getUint8(3) === 4, "typed view bytes changed");
    });

    await test("prototype-pollution key remains an ordinary own property", async function () {
      const source = JSON.parse('{"__proto__":{"polluted":true},"constructor":"safe"}');
      const restored = await api.decode(api.encode(source).payload, []);
      assert(Object.prototype.polluted !== true, "Object prototype was polluted");
      assert(Object.prototype.hasOwnProperty.call(restored, "__proto__"), "__proto__ key missing");
      assert(restored.constructor === "safe", "constructor property changed");
    });

    await test("rejects unsupported functions", async function () {
      let rejected = false;
      try { api.encode({ bad: function () {} }); } catch (error) { rejected = /unsupported value type/.test(error.message); }
      assert(rejected, "function was not rejected");
    });

    await test("rejects missing and unreferenced binary entries", async function () {
      const packed = api.encode({ file: new Blob(["x"]) });
      let missing = false;
      try { await api.decode(packed.payload, []); } catch (error) { missing = /missing binary/.test(error.message); }
      assert(missing, "missing binary was not rejected");
      let extra = false;
      try { await api.decode({ format: api.format, version: api.version, root: { p: "null" }, nodes: [] },
        [{ path: "blobs/00000001.bin", blob: new Blob(["x"]) }]); }
      catch (error) { extra = /unreferenced binary/.test(error.message); }
      assert(extra, "unreferenced binary was not rejected");
    });

    await test("BigInt and root primitive values", async function () {
      if (typeof BigInt === "function") {
        const restored = await api.decode(api.encode({ value: BigInt("9007199254740993") }).payload, []);
        assert(restored.value === BigInt("9007199254740993"), "BigInt changed");
      }
      const root = await api.decode(api.encode("root-string").payload, []);
      assert(root === "root-string", "root primitive changed");
    });

    await test("rejects malformed primitive tokens and unsafe binary paths", async function () {
      let tokenRejected = false;
      try {
        await api.decode({ format: api.format, version: api.version, root: { p: "string", v: 7 }, nodes: [] }, []);
      } catch (error) { tokenRejected = /invalid string token/.test(error.message); }
      assert(tokenRejected, "malformed string token was accepted");

      let pathRejected = false;
      try {
        await api.decode({ format: api.format, version: api.version, root: { p: "null" }, nodes: [] },
          [{ path: "../outside.bin", blob: new Blob(["x"]) }]);
      } catch (error) { pathRejected = /invalid or duplicate binary/.test(error.message); }
      assert(pathRejected, "unsafe binary path was accepted");
    });

    await test("enforces binary size limit", async function () {
      let rejected = false;
      try { api.encode({ blob: new Blob(["12345"]) }, { maxBinaryBytes: 4 }); }
      catch (error) { rejected = /binary payload limit/.test(error.message); }
      assert(rejected, "binary limit was not enforced");
    });

    lines.push("");
    lines.push("RESULT: " + passed + " passed, " + failed + " failed");
    output.textContent = lines.join("\n");
    button.disabled = false;
  }

  button.addEventListener("click", function () {
    run().catch(function (error) {
      output.textContent += "\nFATAL: " + (error && error.stack || error);
      button.disabled = false;
    });
  });
})();