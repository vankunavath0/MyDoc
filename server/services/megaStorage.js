const { createHash } = require("node:crypto");
const { Storage } = require("megajs");

let storagePromise;
const directoryPromises = new Map();

const timeoutMs = () => {
  const configured = Number(process.env.MEGA_TIMEOUT_MS);
  return Number.isFinite(configured) && configured >= 10_000
    ? configured
    : 180_000;
};

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(message);
        error.code = "MEGA_TIMEOUT";
        reject(error);
      }, milliseconds);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function isMegaConfigured() {
  return Boolean(
    process.env.MEGA_EMAIL?.trim() && process.env.MEGA_PASSWORD
  );
}

async function getMegaStorageStatus() {
  if (!isMegaConfigured()) {
    return { status: "not configured", connected: false };
  }

  try {
    await getMegaStorage();
    return { status: "connected", connected: true };
  } catch (error) {
    return {
      status: classifyMegaConnectionFailure(error),
      connected: false,
    };
  }
}

function classifyMegaConnectionFailure(error) {
  const message = String(error?.message || "").toLowerCase();
  if (/authentication|login|credential|password|401|403/.test(message)) {
    return "authentication failed";
  }
  if (/timeout|timed out|etimedout/.test(message)) return "connection timeout";
  return "unavailable";
}

async function getMegaStorage() {
  if (!isMegaConfigured()) {
    const error = new Error("MEGA storage is not configured on the server.");
    error.code = "MEGA_NOT_CONFIGURED";
    throw error;
  }

  if (!storagePromise) {
    const storage = new Storage({
      email: process.env.MEGA_EMAIL.trim(),
      password: process.env.MEGA_PASSWORD,
      keepalive: false,
      autoload: true,
    });

    storagePromise = withTimeout(
      storage.ready,
      Math.min(timeoutMs(), 60_000),
      "Timed out connecting to MEGA. Please try again."
    ).catch((error) => {
      storagePromise = null;
      Promise.resolve(storage.close?.()).catch(() => {});
      if (!error.code) error.code = "MEGA_CONNECTION_FAILED";
      throw error;
    });
  }

  return storagePromise;
}

function hashSegment(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 16);
}

function cleanName(value) {
  const name = Array.from(String(value || "file"))
    .filter((character) => {
      const code = character.codePointAt(0);
      return code >= 32 && code !== 127;
    })
    .join("")
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .replace(/[<>:"|?*]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 180);

  return name || "file";
}

async function getOrCreateFolder(parent, folderName) {
  const existing = parent.children?.find(
    (item) => item.directory && item.name === folderName
  );
  if (existing) return existing;

  const cacheKey = `${parent.nodeId || "root"}/${folderName}`;
  if (directoryPromises.has(cacheKey)) return directoryPromises.get(cacheKey);

  const folderPromise = (async () => {
    const refreshed = parent.children?.find(
      (item) => item.directory && item.name === folderName
    );
    if (refreshed) return refreshed;
    return withTimeout(
      Promise.resolve(parent.mkdir({ name: folderName })),
      timeoutMs(),
      "Timed out preparing the MEGA folder structure."
    );
  })();

  directoryPromises.set(cacheKey, folderPromise);
  try {
    return await folderPromise;
  } finally {
    directoryPromises.delete(cacheKey);
  }
}

async function getStorageFolder({ ownerId, personId, category }) {
  const storage = await getMegaStorage();
  const rootName = cleanName(process.env.MEGA_STORAGE_FOLDER || "MyDoc");
  const root = await getOrCreateFolder(storage.root, rootName);
  const ownerFolder = await getOrCreateFolder(
    root,
    `owner-${hashSegment(ownerId)}`
  );
  const personFolder = await getOrCreateFolder(
    ownerFolder,
    `person-${hashSegment(personId)}`
  );
  const categoryFolder = await getOrCreateFolder(
    personFolder,
    category === "application"
      ? "Applications"
      : category === "exam"
        ? "Exams"
        : "Documents"
  );

  return { storage, folder: categoryFolder };
}

function getFileByNodeId(storage, nodeId) {
  return storage.files?.[nodeId] || null;
}

async function requireMegaFile(nodeId) {
  const storage = await getMegaStorage();
  let file = getFileByNodeId(storage, nodeId);

  if (!file) {
    await withTimeout(
      storage.reload(),
      timeoutMs(),
      "Timed out refreshing the MEGA file index."
    );
    file = getFileByNodeId(storage, nodeId);
  }

  if (!file || file.directory) {
    const error = new Error("The file was not found in MEGA storage.");
    error.code = "MEGA_FILE_NOT_FOUND";
    throw error;
  }

  return file;
}

async function uploadToMega({ file, ownerId, personId, category, fileId, onProgress }) {
  try {
    const { folder } = await getStorageFolder({ ownerId, personId, category });
    const storageFilename = `${fileId}-${cleanName(file.originalname)}`;
    const upload = folder.upload(
      {
        name: storageFilename,
        size: file.size,
        forceHttps: true,
      },
      file.buffer
    );

    upload.on("progress", (progress) => {
      const total = Number(progress.bytesTotal || file.size);
      const loaded = Number(progress.bytesUploaded || 0);
      if (total > 0) onProgress?.(loaded, total);
    });

    const uploaded = await withTimeout(
      upload.complete,
      timeoutMs(),
      "MEGA upload timed out. Please try again."
    ).catch((error) => {
      upload.destroy();
      if (!error.code) error.code = "MEGA_UPLOAD_FAILED";
      throw error;
    });

    return {
      nodeId: uploaded.nodeId,
      storageFilename: uploaded.name || storageFilename,
    };
  } catch (error) {
    if (typeof error.code !== "string" || !error.code.startsWith("MEGA_")) {
      error.code = "MEGA_UPLOAD_FAILED";
    }
    throw error;
  }
}

async function deleteFromMega(nodeId) {
  if (!nodeId) return;
  try {
    const file = await requireMegaFile(nodeId);
    await withTimeout(
      file.delete(true),
      timeoutMs(),
      "Timed out deleting the file from MEGA."
    );
  } catch (error) {
    if (error.code === "MEGA_FILE_NOT_FOUND") return;
    throw error;
  }
}

async function renameInMega(nodeId, storageFilename) {
  const file = await requireMegaFile(nodeId);
  await withTimeout(
    file.rename(cleanName(storageFilename)),
    timeoutMs(),
    "Timed out renaming the file in MEGA."
  );
}

function createStorageFilename(fileId, name) {
  return `${fileId}-${cleanName(name)}`;
}

async function closeMegaStorage() {
  if (!storagePromise) return;
  try {
    const storage = await storagePromise;
    await storage.close?.();
  } catch {
    // The connection may already have failed or timed out.
  } finally {
    storagePromise = null;
    directoryPromises.clear();
  }
}

module.exports = {
  closeMegaStorage,
  classifyMegaConnectionFailure,
  createStorageFilename,
  deleteFromMega,
  getMegaStorage,
  getMegaStorageStatus,
  isMegaConfigured,
  renameInMega,
  uploadToMega,
};
