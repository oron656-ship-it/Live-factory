(function (global) {
  "use strict";

  const DEFAULT_LIMITS = Object.freeze({
    maxEntries: 100000,
    maxEntryBytes: 512 * 1024 * 1024,
    maxTotalBytes: 512 * 1024 * 1024,
    maxArchiveBytes: 576 * 1024 * 1024,
    maxCompressionRatio: 1100
  });

  function fail(message) {
    throw new Error("Backup archive: " + message);
  }

  function validatePath(path) {
    if (typeof path !== "string" || !path || path.length > 512 ||
        path[0] === "/" || path.indexOf("\\") !== -1 ||
        /[\u0000-\u001f\u007f]/.test(path)) {
      fail("invalid archive entry path");
    }
    const parts = path.split("/");
    if (parts.some(function (part) { return !part || part === "." || part === ".."; })) {
      fail("unsafe archive entry path");
    }
    if (parts[0].indexOf(":") !== -1) fail("drive-like archive path rejected");
    return path;
  }

  function resolveLimits(options) {
    const limits = Object.assign({}, DEFAULT_LIMITS, options && options.limits || {});
    Object.keys(DEFAULT_LIMITS).forEach(function (key) {
      if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0) {
        fail("invalid limit: " + key);
      }
    });
    return limits;
  }

  function requireZipApi(zip) {
    if (global.__liveFactoryZipError) fail("local ZIP runtime initialization failed: " + global.__liveFactoryZipError);
    ["ZipWriter", "ZipReader", "BlobWriter", "BlobReader"].forEach(function (key) {
      if (!zip || typeof zip[key] !== "function") fail("ZIP library API is incomplete: " + key);
    });
    if (!global.__liveFactoryZipConfigured) {
      try {
        if (typeof zip.configure !== "function") fail("ZIP configure API is unavailable.");
        var baseURI = global.document && global.document.baseURI
          ? new URL("./vendor/", global.document.baseURI).href : undefined;
        var configuration = { maxWorkers: 1, chunkSize: 262144, useCompressionStream: true, useWebWorkers: false };
        if (baseURI) configuration.baseURI = baseURI;
        zip.configure(configuration);
        global.__liveFactoryZipConfigured = true;
      } catch (error) {
        global.__liveFactoryZipError = error && error.message || String(error);
        fail("local ZIP runtime configuration failed: " + global.__liveFactoryZipError);
      }
    }
  }

  async function create(entries, zip, options) {
    requireZipApi(zip);
    const limits = resolveLimits(options);
    if (!Array.isArray(entries) || !entries.length || entries.length > limits.maxEntries) {
      fail("invalid archive entry count");
    }

    const names = new Set();
    let totalBytes = 0;
    const prepared = entries.map(function (entry) {
      if (!entry || !(entry.blob instanceof Blob)) fail("entry must contain a Blob");
      const name = validatePath(entry.path);
      const folded = name.toLowerCase();
      if (names.has(folded)) fail("duplicate archive entry: " + name);
      names.add(folded);
      if (entry.blob.size > limits.maxEntryBytes) fail("entry exceeds size limit: " + name);
      totalBytes += entry.blob.size;
      if (totalBytes > limits.maxTotalBytes) fail("archive exceeds total size limit");
      const store = entry.compression === "store" || name.indexOf("blobs/") === 0;
      return {
        path: name,
        blob: entry.blob,
        compressionMethod: store ? 0 : 8,
        level: store ? 0 : 6
      };
    });

    const outputWriter = new zip.BlobWriter("application/zip");
    const writer = new zip.ZipWriter(outputWriter);
    try {
      for (const entry of prepared) {
        await writer.add(entry.path, new zip.BlobReader(entry.blob), {
          compressionMethod: entry.compressionMethod,
          level: entry.level
        });
      }
      await writer.close();
      const result = await outputWriter.getData();
      if (!(result instanceof Blob) || result.size === 0) fail("ZIP writer returned an empty archive");
      if (result.size > limits.maxArchiveBytes) fail("created archive exceeds the size limit for restore");
      return result;
    } catch (error) {
      try { await writer.close(); } catch (_) {}
      throw error;
    }
  }

  async function open(archiveBlob, zip, options) {
    requireZipApi(zip);
    const limits = resolveLimits(options);
    if (!(archiveBlob instanceof Blob) || archiveBlob.size < 22 ||
        archiveBlob.size > limits.maxArchiveBytes) {
      fail("archive size is invalid or exceeds limit");
    }

    const reader = new zip.ZipReader(new zip.BlobReader(archiveBlob));
    try {
      const listed = await reader.getEntries();
      if (!Array.isArray(listed) || !listed.length || listed.length > limits.maxEntries) {
        fail("invalid archive entry count");
      }

      const names = new Set();
      let totalBytes = 0;
      const metadata = listed.map(function (entry) {
        if (!entry || entry.directory) fail("directory entries are not permitted");
        const name = validatePath(entry.filename);
        const folded = name.toLowerCase();
        if (names.has(folded)) fail("duplicate archive entry: " + name);
        names.add(folded);

        const compressed = Number(entry.compressedSize);
        const uncompressed = Number(entry.uncompressedSize);
        if (!Number.isSafeInteger(compressed) || !Number.isSafeInteger(uncompressed) ||
            compressed < 0 || uncompressed < 0) fail("invalid ZIP size metadata");
        if (uncompressed > limits.maxEntryBytes) fail("entry exceeds size limit: " + name);
        totalBytes += uncompressed;
        if (totalBytes > limits.maxTotalBytes) fail("archive exceeds total uncompressed size limit");
        if (uncompressed > 0 && (compressed === 0 || uncompressed / compressed > limits.maxCompressionRatio)) {
          fail("suspicious compression ratio: " + name);
        }
        return { entry: entry, path: name, size: uncompressed };
      });

      const onEntry = options && typeof options.onEntry === "function" ? options.onEntry : null;
      const extracted = onEntry ? null : [];
      let extractedBytes = 0;
      for (const item of metadata) {
        let observedBytes = 0;
        const readOptions = {
          strictness: "strict",
          checkCrc32: true,
          onprogress: function (progress) {
            if (!Number.isFinite(progress) || progress < 0) fail("invalid extraction progress: " + item.path);
            if (progress > limits.maxEntryBytes ||
                extractedBytes + progress > limits.maxTotalBytes) {
              fail("actual extracted data exceeds safety limits: " + item.path);
            }
          }
        };
        let blob;
        if (typeof global.TransformStream === "function" && typeof global.Response === "function") {
          const limiter = new global.TransformStream({
            transform: function (chunk, controller) {
              const chunkBytes = chunk && Number.isSafeInteger(chunk.byteLength)
                ? chunk.byteLength : (chunk && Number.isSafeInteger(chunk.length) ? chunk.length : -1);
              if (chunkBytes < 0) fail("invalid decompression chunk: " + item.path);
              observedBytes += chunkBytes;
              if (observedBytes > limits.maxEntryBytes ||
                  extractedBytes + observedBytes > limits.maxTotalBytes) {
                fail("actual decompressed data exceeds safety limits: " + item.path);
              }
              controller.enqueue(chunk);
            }
          });
          const blobPromise = new global.Response(limiter.readable).blob();
          try {
            await item.entry.getData(limiter.writable, readOptions);
            blob = await blobPromise;
          } catch (error) {
            try { await limiter.writable.abort(error); } catch (_) {}
            blobPromise.catch(function () {});
            throw error;
          }
          if (blob.size !== observedBytes) fail("streamed extraction size mismatch: " + item.path);
        } else {
          const writer = new zip.BlobWriter("application/octet-stream");
          blob = await item.entry.getData(writer, readOptions);
          observedBytes = blob && blob.size;
        }
        if (!(blob instanceof Blob) || blob.size !== item.size ||
            blob.size > limits.maxEntryBytes || observedBytes !== blob.size) {
          fail("extracted entry size mismatch or limit exceeded: " + item.path);
        }
        extractedBytes += blob.size;
        if (extractedBytes > limits.maxTotalBytes) fail("actual archive size exceeds total extraction limit");
        const result = { path: item.path, blob: blob, size: blob.size };
        if (onEntry) await onEntry(result);
        else extracted.push(result);
      }
      return onEntry
        ? metadata.map(function (item) { return { path: item.path, size: item.size }; })
        : extracted;
    } finally {
      await reader.close();
    }
  }

  global.LiveFactoryBackupArchive = Object.freeze({
    create: create,
    open: open,
    validatePath: validatePath,
    defaultLimits: DEFAULT_LIMITS
  });
})(window);
