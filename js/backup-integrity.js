(function (global) {
  "use strict";

  var ALGORITHM = "SHA-256-CHUNKED-v1";
  var DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;
  var MAX_CHUNK_SIZE = 16 * 1024 * 1024;

  function fail(message) {
    throw new Error("Backup integrity: " + message);
  }

  function cryptoApi() {
    if (!global.crypto || !global.crypto.subtle || typeof global.crypto.subtle.digest !== "function") {
      fail("Web Crypto SHA-256 is unavailable; backup and restore are blocked.");
    }
    return global.crypto.subtle;
  }

  function hex(buffer) {
    return Array.from(new Uint8Array(buffer)).map(function (byte) {
      return byte.toString(16).padStart(2, "0");
    }).join("");
  }

  async function sha256(data) {
    return hex(await cryptoApi().digest("SHA-256", data));
  }

  function stableRootInput(record) {
    return new TextEncoder().encode(JSON.stringify({
      algorithm: record.algorithm,
      size: record.size,
      chunkSize: record.chunkSize,
      chunkHashes: record.chunkHashes
    }));
  }

  async function hashBlob(blob, options) {
    options = options || {};
    if (!(blob instanceof Blob)) fail("input must be a Blob");
    var chunkSize = Number.isSafeInteger(options.chunkSize) ? options.chunkSize : DEFAULT_CHUNK_SIZE;
    if (chunkSize < 65536 || chunkSize > MAX_CHUNK_SIZE) fail("invalid chunk size");
    var chunkHashes = [];
    for (var offset = 0; offset < blob.size; offset += chunkSize) {
      var chunk = blob.slice(offset, Math.min(blob.size, offset + chunkSize));
      chunkHashes.push(await sha256(await chunk.arrayBuffer()));
    }
    var record = {
      algorithm: ALGORITHM,
      size: blob.size,
      chunkSize: chunkSize,
      chunkHashes: chunkHashes
    };
    record.root = await sha256(stableRootInput(record));
    return record;
  }

  async function verifyBlob(blob, record) {
    if (!(blob instanceof Blob) || !record || record.algorithm !== ALGORITHM ||
        !Number.isSafeInteger(record.size) || record.size < 0 ||
        !Number.isSafeInteger(record.chunkSize) || record.chunkSize < 65536 ||
        record.chunkSize > MAX_CHUNK_SIZE || !Array.isArray(record.chunkHashes) ||
        typeof record.root !== "string" || !/^[a-f0-9]{64}$/.test(record.root)) {
      fail("invalid integrity record");
    }
    if (blob.size !== record.size) return false;
    var expectedCount = Math.ceil(blob.size / record.chunkSize);
    if (record.chunkHashes.length !== expectedCount ||
        record.chunkHashes.some(function (hash) { return typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash); })) {
      fail("invalid chunk hash list");
    }
    var actual = await hashBlob(blob, { chunkSize: record.chunkSize });
    if (actual.root !== record.root || actual.chunkHashes.some(function (hash, index) {
      return hash !== record.chunkHashes[index];
    })) return false;
    return true;
  }

  global.LiveFactoryBackupIntegrity = Object.freeze({
    algorithm: ALGORITHM,
    defaultChunkSize: DEFAULT_CHUNK_SIZE,
    hashBlob: hashBlob,
    verifyBlob: verifyBlob
  });
})(window);
