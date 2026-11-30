const path = require("node:path");
const dns = require("node:dns");
const { randomUUID } = require("node:crypto");

require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
dns.setServers(["1.1.1.1", "8.8.8.8"]);

const mongoose = require("mongoose");
const { v2: cloudinary } = require("cloudinary");
const Document = require("../models/Document");
const Application = require("../models/Application");
const {
  getMegaStorageStatus,
  uploadToMega,
  deleteFromMega,
} = require("../services/megaStorage");
const { mimeTypeForFilename, sanitizeOriginalFilename } = require("../services/fileValidation");

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const MAX_FILE_BYTES = Number(process.env.MEGA_MIGRATION_MAX_FILE_BYTES) || 1024 ** 3;
const REQUEST_TIMEOUT_MS = 120_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isAllowedCloudinaryUrl(value, allowApiHost = false) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      (url.hostname === "res.cloudinary.com" ||
        url.hostname.endsWith(".res.cloudinary.com") ||
        (allowApiHost && url.hostname === "api.cloudinary.com"))
    );
  } catch {
    return false;
  }
}

async function downloadCloudinaryUrl(fileUrl, allowApiHost = false) {
  let currentUrl = fileUrl;

  for (let attempt = 0; attempt <= 4; attempt += 1) {
    if (!isAllowedCloudinaryUrl(currentUrl, allowApiHost)) {
      throw Object.assign(new Error("Legacy source URL is not allowed."), {
        code: "MIGRATION_SOURCE_NOT_ALLOWED",
      });
    }

    const response = await fetch(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      if (!location || attempt === 4) {
        throw Object.assign(new Error("Legacy source redirect limit reached."), {
          code: "MIGRATION_REDIRECT_LIMIT",
        });
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (!response.ok || !response.body) {
      throw Object.assign(new Error("Legacy source could not be downloaded."), {
        code: `MIGRATION_HTTP_${response.status}`,
      });
    }

    const advertisedLength = Number(response.headers.get("content-length"));
    if (advertisedLength > MAX_FILE_BYTES) {
      await response.body.cancel();
      throw Object.assign(new Error("Legacy file exceeds the migration size limit."), {
        code: "MIGRATION_FILE_TOO_LARGE",
      });
    }

    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_FILE_BYTES) {
          await reader.cancel();
          throw Object.assign(new Error("Legacy file exceeds the migration size limit."), {
            code: "MIGRATION_FILE_TOO_LARGE",
          });
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }

    return {
      buffer: Buffer.concat(chunks, size),
      responseMimeType: response.headers.get("content-type")?.split(";")[0]?.trim(),
    };
  }

  throw Object.assign(new Error("Legacy source redirect limit reached."), {
    code: "MIGRATION_REDIRECT_LIMIT",
  });
}

async function downloadLegacyFile(record) {
  try {
    return await downloadCloudinaryUrl(record.fileUrl);
  } catch (error) {
    if (!["MIGRATION_HTTP_401", "MIGRATION_HTTP_403"].includes(error?.code)) {
      throw error;
    }
  }

  if (!record.cloudinaryPublicId || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
    throw Object.assign(new Error("Authenticated legacy download is not configured."), {
      code: "MIGRATION_AUTH_REQUIRED",
    });
  }

  const resourceType = ["image", "video", "raw"].includes(record.resourceType)
    ? record.resourceType
    : "raw";
  const filename = getLegacyName(record, record._id);
  const format = String(record.format || path.extname(filename).slice(1) || "bin");
  let lastError;

  for (const type of ["authenticated", "private", "upload"]) {
    const signedUrl = cloudinary.utils.private_download_url(
      record.cloudinaryPublicId,
      format,
      {
        resource_type: resourceType,
        type,
        expires_at: Math.floor(Date.now() / 1000) + 300,
      }
    );
    try {
      return await downloadCloudinaryUrl(signedUrl, true);
    } catch (error) {
      lastError = error;
    }
  }

  throw Object.assign(new Error("Authenticated legacy download failed."), {
    code: lastError?.code || "MIGRATION_AUTH_DOWNLOAD_FAILED",
  });
}

function getLegacyName(record, id) {
  const candidate = record.originalFilename || record.name || record.fileName || `legacy-file-${id}`;
  return sanitizeOriginalFilename(candidate);
}

function getLegacyRecords(records) {
  return records.filter(
    (record) => !record.megaNodeId && Boolean(record.cloudinaryPublicId || record.fileUrl)
  );
}

async function migrateRecord(Model, record, collection, index, total) {
  let uploadedNodeId = "";
  const id = String(record._id);

  try {
    if (!record.fileUrl) {
      throw Object.assign(new Error("Legacy file URL is missing."), {
        code: "MIGRATION_SOURCE_MISSING",
      });
    }

    const { buffer, responseMimeType } = await downloadLegacyFile(record);
    const originalname = getLegacyName(record, id);
    const mimetype =
      (record.mimeType && record.mimeType !== "application/octet-stream" && record.mimeType) ||
      responseMimeType ||
      mimeTypeForFilename(originalname);
    const uploaded = await uploadToMega({
      file: { originalname, mimetype, size: buffer.length, buffer },
      ownerId: record.ownerId || "local-demo-user",
      personId: record.personId || "local-demo-user",
      category:
        collection === "applications" || record.category === "application"
          ? "application"
          : "document",
      fileId: `legacy-${id}-${randomUUID()}`,
    });
    uploadedNodeId = uploaded.nodeId;

    const update = await Model.updateOne(
      {
        _id: record._id,
        $or: [
          { megaNodeId: "" },
          { megaNodeId: null },
          { megaNodeId: { $exists: false } },
        ],
      },
      {
        $set: {
          megaNodeId: uploaded.nodeId,
          storageFilename: uploaded.storageFilename,
          storageProvider: "mega",
          size: buffer.length,
          mimeType: mimetype,
        },
      }
    );

    if (update.modifiedCount !== 1) {
      await deleteFromMega(uploaded.nodeId);
      uploadedNodeId = "";
      throw Object.assign(new Error("Legacy record changed during migration."), {
        code: "MIGRATION_RECORD_CHANGED",
      });
    }

    console.log(`Migrated ${collection} file ${index}/${total}.`);
    return { migrated: 1, failed: 0 };
  } catch (error) {
    if (uploadedNodeId) {
      try {
        await deleteFromMega(uploadedNodeId);
      } catch {
        // Keep the error summary safe; the uploaded object can be reviewed in MEGA.
      }
    }
    const safeCode = String(error?.code || error?.name || "MIGRATION_FAILED").replace(/[^A-Z0-9_-]/gi, "").slice(0, 50);
    console.error(`Could not migrate ${collection} file ${index}/${total} (${safeCode}).`);
    return { migrated: 0, failed: 1 };
  }
}

async function run() {
  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is not configured in server/.env.");
  }

  await mongoose.connect(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 30_000,
  });

  const megaStatus = await getMegaStorageStatus();
  if (!megaStatus.connected) {
    throw new Error(`MEGA is not ready (${megaStatus.status}); no files were changed.`);
  }

  const [documents, applications] = await Promise.all([
    Document.find({}).lean(),
    Application.find({}).lean(),
  ]);
  const pending = [
    ...getLegacyRecords(documents).map((record) => ({ Model: Document, record, collection: "documents" })),
    ...getLegacyRecords(applications).map((record) => ({ Model: Application, record, collection: "applications" })),
  ];

  const total = pending.length;
  console.log(`Found ${total} legacy file${total === 1 ? "" : "s"} to migrate to MEGA.`);
  if (total === 0) {
    console.log("All file records already point to MEGA or have no legacy file reference.");
    return;
  }

  let migrated = 0;
  let failed = 0;
  for (let index = 0; index < pending.length; index += 1) {
    const item = pending[index];
    const result = await migrateRecord(
      item.Model,
      item.record,
      item.collection,
      index + 1,
      total
    );
    migrated += result.migrated;
    failed += result.failed;
  }

  console.log(`Migration finished: ${migrated} migrated, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
}

run()
  .catch((error) => {
    const safeCode = String(error?.code || error?.name || "MIGRATION_FAILED").replace(/[^A-Z0-9_-]/gi, "").slice(0, 50);
    console.error(`Migration stopped safely (${safeCode}).`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
