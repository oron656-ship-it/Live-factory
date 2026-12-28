(function (global) {
  "use strict";

  const FORMAT = "live-factory-value-graph";
  const VERSION = 1;
  const TYPED_ARRAYS = Object.freeze({
    Int8Array: typeof Int8Array === "undefined" ? null : Int8Array,
    Uint8Array: typeof Uint8Array === "undefined" ? null : Uint8Array,
    Uint8ClampedArray: typeof Uint8ClampedArray === "undefined" ? null : Uint8ClampedArray,
    Int16Array: typeof Int16Array === "undefined" ? null : Int16Array,
    Uint16Array: typeof Uint16Array === "undefined" ? null : Uint16Array,
    Int32Array: typeof Int32Array === "undefined" ? null : Int32Array,
    Uint32Array: typeof Uint32Array === "undefined" ? null : Uint32Array,
    Float32Array: typeof Float32Array === "undefined" ? null : Float32Array,
    Float64Array: typeof Float64Array === "undefined" ? null : Float64Array,
    BigInt64Array: typeof BigInt64Array === "undefined" ? null : BigInt64Array,
    BigUint64Array: typeof BigUint64Array === "undefined" ? null : BigUint64Array
  });

  function fail(message) {
    throw new Error("Backup serializer: " + message);
  }

  function isArrayIndex(key) {
    if (key === "") return false;
    const n = Number(key);
    return Number.isInteger(n) && n >= 0 && n < 4294967295 && String(n) === key;
  }

  function encode(root, options) {
    options = options || {};
    const maxNodes = Number.isSafeInteger(options.maxNodes) ? options.maxNodes : 200000;
    const maxBinaryBytes = Number.isSafeInteger(options.maxBinaryBytes)
      ? options.maxBinaryBytes : 512 * 1024 * 1024;
    const seen = new Map();
    const nodes = [];
    const binaries = [];
    let binaryBytes = 0;

    function addBinary(value, kind) {
      const size = value.size;
      binaryBytes += size;
      if (binaryBytes > maxBinaryBytes) fail("binary payload limit exceeded");
      const path = "blobs/" + String(binaries.length + 1).padStart(8, "0") + ".bin";
      binaries.push({ path: path, blob: value, kind: kind, size: size });
      return path;
    }

    function visit(value, depth) {
      if (depth > 256) fail("maximum nesting depth exceeded");
      if (value === null) return { p: "null" };
      if (value === undefined) return { p: "undefined" };
      const kind = typeof value;
      if (kind === "string" || kind === "boolean") return { p: kind, v: value };
      if (kind === "number") {
        if (Number.isNaN(value)) return { p: "number", v: "NaN" };
        if (value === Infinity) return { p: "number", v: "Infinity" };
        if (value === -Infinity) return { p: "number", v: "-Infinity" };
        if (Object.is(value, -0)) return { p: "number", v: "-0" };
        return { p: "number", v: value };
      }
      if (kind === "bigint") return { p: "bigint", v: String(value) };
      if (kind === "symbol" || kind === "function") {
        fail("unsupported value type: " + kind);
      }
      if (seen.has(value)) return { r: seen.get(value) };
      if (nodes.length >= maxNodes) fail("maximum node count exceeded");

      const id = nodes.length;
      seen.set(value, id);
      nodes.push(null);
      let node;

      if (Array.isArray(value)) {
        const entries = [];
        const props = [];
        Object.keys(value).forEach(function (key) {
          if (key === "length") return;
          if (isArrayIndex(key)) entries.push([Number(key), visit(value[key], depth + 1)]);
          else props.push([key, visit(value[key], depth + 1)]);
        });
        node = { id: id, t: "array", length: value.length, entries: entries, props: props };
      } else if (value instanceof Date) {
        node = { id: id, t: "date", v: value.getTime() };
      } else if (value instanceof RegExp) {
        node = { id: id, t: "regexp", source: value.source, flags: value.flags, lastIndex: value.lastIndex };
      } else if (typeof Blob !== "undefined" && value instanceof Blob) {
        const file = typeof File !== "undefined" && value instanceof File;
        node = {
          id: id, t: file ? "file" : "blob",
          path: addBinary(value, file ? "file" : "blob"),
          mime: value.type || "",
          name: file ? value.name : undefined,
          lastModified: file ? value.lastModified : undefined
        };
      } else if (value instanceof ArrayBuffer) {
        node = { id: id, t: "arraybuffer", path: addBinary(new Blob([value]), "arraybuffer") };
      } else if (ArrayBuffer.isView(value)) {
        const isDataView = value instanceof DataView;
        node = {
          id: id, t: isDataView ? "dataview" : "typedarray",
          name: isDataView ? null : value.constructor.name,
          buffer: visit(value.buffer, depth + 1),
          byteOffset: value.byteOffset,
          byteLength: value.byteLength,
          length: isDataView ? undefined : value.length
        };
      } else if (value instanceof Map) {
        node = {
          id: id, t: "map",
          entries: Array.from(value.entries()).map(function (entry) {
            return [visit(entry[0], depth + 1), visit(entry[1], depth + 1)];
          })
        };
      } else if (value instanceof Set) {
        node = { id: id, t: "set", entries: Array.from(value.values()).map(function (item) {
          return visit(item, depth + 1);
        }) };
      } else {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
          fail("unsupported object prototype: " + (value.constructor && value.constructor.name || "unknown"));
        }
        node = {
          id: id, t: "object", nullPrototype: proto === null,
          props: Object.keys(value).map(function (key) {
            return [key, visit(value[key], depth + 1)];
          })
        };
      }
      nodes[id] = node;
      return { r: id };
    }

    const rootToken = visit(root, 0);
    return {
      payload: { format: FORMAT, version: VERSION, root: rootToken, nodes: nodes },
      binaries: binaries
    };
  }

  async function decode(payload, binaryEntries, options) {
    options = options || {};
    const maxNodes = Number.isSafeInteger(options.maxNodes) ? options.maxNodes : 200000;
    if (!payload || payload.format !== FORMAT || payload.version !== VERSION ||
        !Array.isArray(payload.nodes) || payload.nodes.length > maxNodes) {
      fail("unsupported or malformed graph payload");
    }
    const entries = new Map();
    let binaryBytes = 0;
    const maxBinaryBytes = Number.isSafeInteger(options.maxBinaryBytes)
      ? options.maxBinaryBytes : 512 * 1024 * 1024;
    (binaryEntries || []).forEach(function (entry) {
      if (!entry || typeof entry.path !== "string" ||
          !/^blobs\\/[0-9]{8}\\.bin$/.test(entry.path) ||
          !(entry.blob instanceof Blob) || entries.has(entry.path)) {
        fail("invalid or duplicate binary entry");
      }
      binaryBytes += entry.blob.size;
      if (binaryBytes > maxBinaryBytes) fail("binary payload limit exceeded");
      entries.set(entry.path, entry.blob);
    });

    const objects = new Array(payload.nodes.length);
    const nodes = payload.nodes;
    const binaryCache = new Map();

    function getBlob(path) {
      if (!entries.has(path)) fail("missing binary payload: " + path);
      return entries.get(path);
    }

    async function readBinary(path) {
      if (!binaryCache.has(path)) binaryCache.set(path, await getBlob(path).arrayBuffer());
      return binaryCache.get(path);
    }

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (!node || node.id !== i || typeof node.t !== "string") fail("invalid node table");
      switch (node.t) {
        case "array":
          if (!Number.isSafeInteger(node.length) || node.length < 0 || node.length > 10000000) fail("invalid array length");
          objects[i] = new Array(node.length);
          break;
        case "object": objects[i] = node.nullPrototype ? Object.create(null) : {}; break;
        case "date": objects[i] = new Date(node.v); break;
        case "regexp": objects[i] = new RegExp(node.source, node.flags); objects[i].lastIndex = node.lastIndex || 0; break;
        case "map": objects[i] = new Map(); break;
        case "set": objects[i] = new Set(); break;
        case "blob": {
          objects[i] = getBlob(node.path).slice(0, getBlob(node.path).size, node.mime || "");
          break;
        }
        case "file": {
          const blob = getBlob(node.path);
          objects[i] = typeof File !== "undefined"
            ? new File([blob], node.name || "file", { type: node.mime || "", lastModified: node.lastModified || 0 })
            : blob.slice(0, blob.size, node.mime || "");
          break;
        }
        case "arraybuffer": objects[i] = await readBinary(node.path); break;
        case "typedarray":
        case "dataview": objects[i] = null; break;
        default: fail("unknown node type: " + node.t);
      }
    }

    function resolve(token) {
      if (!token || typeof token !== "object" || Array.isArray(token)) fail("invalid value token");
      if (Object.prototype.hasOwnProperty.call(token, "r")) {
        if (Object.keys(token).length !== 1 || !Number.isInteger(token.r) || token.r < 0 || token.r >= objects.length) fail("invalid reference");
        return objects[token.r];
      }
      switch (token.p) {
        case "null": if (Object.keys(token).length !== 1) fail("invalid null token"); return null;
        case "undefined": if (Object.keys(token).length !== 1) fail("invalid undefined token"); return undefined;
        case "string": if (typeof token.v !== "string") fail("invalid string token"); return token.v;
        case "boolean": if (typeof token.v !== "boolean") fail("invalid boolean token"); return token.v;
        case "number":
          if (token.v === "NaN") return NaN;
          if (token.v === "Infinity") return Infinity;
          if (token.v === "-Infinity") return -Infinity;
          if (token.v === "-0") return -0;
          if (typeof token.v !== "number" || !Number.isFinite(token.v)) fail("invalid number token");
          return token.v;
        case "bigint":
          if (typeof token.v !== "string" || !/^-?(0|[1-9][0-9]*)$/.test(token.v) || typeof BigInt !== "function") fail("invalid bigint token");
          return BigInt(token.v);
        default: fail("unknown primitive token");
      }
    }

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.t === "typedarray" || node.t === "dataview") {
        const buffer = resolve(node.buffer);
        if (!(buffer instanceof ArrayBuffer)) fail("typed array buffer is invalid");
        if (node.t === "dataview") {
          objects[i] = new DataView(buffer, node.byteOffset, node.byteLength);
        } else {
          const Ctor = TYPED_ARRAYS[node.name];
          if (!Ctor) fail("unsupported typed array: " + node.name);
          objects[i] = new Ctor(buffer, node.byteOffset, node.length);
        }
      }
    }

    function define(target, key, value) {
      Object.defineProperty(target, key, {
        value: value, enumerable: true, configurable: true, writable: true
      });
    }

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i], target = objects[i];
      if (node.t === "array") {
        (node.entries || []).forEach(function (entry) {
          if (!Array.isArray(entry) || !Number.isInteger(entry[0]) || entry[0] < 0 || entry[0] >= node.length) fail("invalid array entry");
          target[entry[0]] = resolve(entry[1]);
        });
        (node.props || []).forEach(function (entry) { define(target, entry[0], resolve(entry[1])); });
      } else if (node.t === "object") {
        (node.props || []).forEach(function (entry) {
          if (!Array.isArray(entry) || typeof entry[0] !== "string") fail("invalid object property");
          define(target, entry[0], resolve(entry[1]));
        });
      } else if (node.t === "map") {
        (node.entries || []).forEach(function (entry) { target.set(resolve(entry[0]), resolve(entry[1])); });
      } else if (node.t === "set") {
        (node.entries || []).forEach(function (entry) { target.add(resolve(entry)); });
      }
    }

    const root = resolve(payload.root);
    if (entries.size !== binaryCache.size) {
      const referenced = new Set();
      nodes.forEach(function (node) { if (node.path) referenced.add(node.path); });
      if (referenced.size !== entries.size) fail("archive contains unreferenced binary entries");
    }
    return root;
  }

  global.LiveFactoryBackupSerializer = Object.freeze({
    format: FORMAT,
    version: VERSION,
    encode: encode,
    decode: decode
  });
})(window);
