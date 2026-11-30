const express = require("express");
const cors = require("cors");
const multer = require("multer");
const mongoose = require("mongoose");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { v2: cloudinary } = require("cloudinary");
const Document = require("./models/Document");
require("dotenv").config();
const Application = require("./models/Application");
const Person = require("./models/Person");
const Folder = require("./models/Folder");
const CalendarEvent = require("./models/CalendarEvent");
const Exam = require("./models/Exam");
const AuthSession = require("./models/AuthSession");
const {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} = require("node:crypto");
const {
  closeMegaStorage,
  classifyMegaConnectionFailure,
  createStorageFilename,
  deleteFromMega,
  getMegaStorage,
  getMegaStorageStatus,
  renameInMega,
  uploadToMega,
} = require("./services/megaStorage");
const {
  parseMaxFileSize,
  mimeTypeForFilename,
  sanitizeOriginalFilename,
  stripControlCharacters,
  validateFileMetadata,
} = require("./services/fileValidation");

const app = express();

const allowedOrigins = new Set([
  ...(process.env.CORS_ORIGINS ||
    "http://localhost:5173,https://mydoc-k6h0.onrender.com,https://mydoc-frontend.onrender.com"
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  "https://mydoc-frontend.onrender.com",
]);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.has(origin)) {
        return callback(null, true);
      }

      console.error("Blocked CORS origin:", origin);
      return callback(new Error("Origin is not allowed by CORS."));
    },
    credentials: true,
  })
);

// Parse JSON and URL-encoded requests before the routes.
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get("/health", async (req, res) => {
  const databaseReady = mongoose.connection.readyState === 1;
  const authConfigured = Boolean(process.env.AUTH_PASSWORD);
  const mega = await getMegaStorageStatus();
  const uploadsReady = databaseReady && authConfigured && mega.connected;

  res.status(databaseReady && authConfigured ? 200 : 503).json({
    status: uploadsReady ? "ok" : "degraded",
    database: databaseReady ? "connected" : "disconnected",
    authentication: authConfigured
      ? "configured"
      : "missing configuration",
    megaStorage: mega.status,
    uploadsReady,
  });
});

const dns = require("node:dns");
dns.setServers(["1.1.1.1", "8.8.8.8"]);

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const MAX_FILE_SIZE_BYTES = parseMaxFileSize(
  process.env.MAX_FILE_SIZE || "20mb"
);
const configuredMegaTimeout = Number(process.env.MEGA_TIMEOUT_MS);
const MEGA_OPERATION_TIMEOUT_MS = Number.isFinite(configuredMegaTimeout) && configuredMegaTimeout >= 10_000
  ? configuredMegaTimeout
  : 180_000;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES, files: 1 },
  fileFilter: (_req, file, callback) => {
    const validation = validateFileMetadata(file);
    if (!validation.valid) {
      const error = new Error(validation.message);
      error.status = 400;
      return callback(error);
    }
    callback(null, true);
  },
});
const examUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES, files: 2 },
  fileFilter: (_req, file, callback) => {
    const validation = validateFileMetadata(file);
    if (!validation.valid || validation.extension !== "pdf") {
      const error = new Error("Exam attachments must be PDF files.");
      error.status = 400;
      return callback(error);
    }
    callback(null, true);
  },
});

const OWNER_ID = "local-demo-user";
const DEFAULT_PERSON_ID = OWNER_ID;
const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const REMEMBER_DEVICE_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE = "docspace_session";
const DEVICE_COOKIE = "docspace_device";
const loginAttempts = new Map();
const uploadProgress = new Map();
const uploadRequestWindows = new Map();
const UPLOAD_WINDOW_MS = 15 * 60 * 1000;
const MAX_UPLOAD_REQUESTS_PER_WINDOW = 30;
const MAX_CONCURRENT_UPLOADS = 4;
let activeUploads = 0;

function limitConcurrentUploads(_req, res, next) {
  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    return res.status(503).json({ message: "Uploads are busy. Please try again shortly." });
  }

  activeUploads += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeUploads = Math.max(0, activeUploads - 1);
  };
  res.once("finish", release);
  res.once("close", release);
  next();
}

function limitUploadRequests(req, res, next) {
  const key = req.ip || "unknown";
  const now = Date.now();
  for (const [ip, window] of uploadRequestWindows) {
    if (window.resetAt <= now) uploadRequestWindows.delete(ip);
  }
  const current = uploadRequestWindows.get(key);
  if (!current || current.resetAt <= now) {
    uploadRequestWindows.set(key, { count: 1, resetAt: now + UPLOAD_WINDOW_MS });
    return next();
  }
  if (current.count >= MAX_UPLOAD_REQUESTS_PER_WINDOW) {
    return res.status(429).json({ message: "Too many uploads. Please wait and try again." });
  }
  current.count += 1;
  next();
}

function getCookie(req, name) {
  const cookie = req.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));

  return cookie
    ? decodeURIComponent(cookie.slice(name.length + 1))
    : null;
}

function setCookie(res, name, value, maxAge) {
  const production = process.env.NODE_ENV === "production";
  const secure = production ? "; Secure" : "";
  const sameSite = production ? "None" : "Strict";

  res.append(
    "Set-Cookie",
    `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=${maxAge}${secure}`
  );
}

function clearCookie(res, name) {
  setCookie(res, name, "", 0);
}

function hashToken(value) {
  return createHash("sha256").update(value).digest("hex");
}

function passwordMatches(candidate) {
  const expected = createHash("sha256")
    .update(process.env.AUTH_PASSWORD || "")
    .digest();

  const actual = createHash("sha256").update(candidate).digest();

  return timingSafeEqual(expected, actual);
}

async function createAuthSession(res, session, deviceToken = null) {
  const sessionToken = randomBytes(32).toString("base64url");
  const now = Date.now();
  const sessionExpiresAt = new Date(now + SESSION_IDLE_MS);

  session.sessionTokenHash = hashToken(sessionToken);
  session.sessionExpiresAt = sessionExpiresAt;

  if (deviceToken) {
    session.deviceTokenHash = hashToken(deviceToken);
    session.deviceExpiresAt = new Date(now + REMEMBER_DEVICE_MS);
  } else if (!session.deviceTokenHash) {
    session.deviceExpiresAt = sessionExpiresAt;
  }

  await session.save();

  setCookie(res, SESSION_COOKIE, sessionToken, SESSION_IDLE_MS / 1000);

  return sessionExpiresAt;
}

// Login
app.post("/api/auth/login", async (req, res) => {
  try {
    const body = req.body || {};
    const now = Date.now();
    const ip = req.ip || "unknown";

    const attempts = loginAttempts.get(ip);

    if (attempts && attempts.resetAt <= now) {
      loginAttempts.delete(ip);
    }

    const currentAttempts = loginAttempts.get(ip);

    if (currentAttempts && currentAttempts.count >= 10) {
      return res.status(429).json({
        message:
          "Too many sign-in attempts. Please wait 15 minutes and try again.",
      });
    }

    if (
      typeof body.password !== "string" ||
      !process.env.AUTH_PASSWORD ||
      !passwordMatches(body.password)
    ) {
      const attempt = loginAttempts.get(ip) || {
        count: 0,
        resetAt: now + 15 * 60 * 1000,
      };

      attempt.count += 1;
      loginAttempts.set(ip, attempt);

      return res.status(401).json({
        message: "Incorrect password.",
      });
    }

    loginAttempts.delete(ip);

    const currentTime = new Date();
    const rememberDevice = body.rememberDevice === true;

    const deviceToken = rememberDevice
      ? randomBytes(32).toString("base64url")
      : null;

    const session = await AuthSession.create({
      sessionExpiresAt: currentTime,
      deviceExpiresAt: rememberDevice
        ? new Date(currentTime.getTime() + REMEMBER_DEVICE_MS)
        : new Date(currentTime.getTime() + SESSION_IDLE_MS),
    });

    const expiresAt = await createAuthSession(
      res,
      session,
      deviceToken
    );

    if (deviceToken) {
      setCookie(
        res,
        DEVICE_COOKIE,
        deviceToken,
        REMEMBER_DEVICE_MS / 1000
      );
    } else {
      clearCookie(res, DEVICE_COOKIE);
    }

    res.json({ authenticated: true, expiresAt });
  } catch (error) {
    console.error("Login failed:", error.message);
    res.status(500).json({ message: "Could not sign in." });
  }
});

// Check current session
app.get("/api/auth/session", async (req, res) => {
  try {
    const token = getCookie(req, SESSION_COOKIE);

    if (!token) {
      return res.status(401).json({
        message: "Sign-in required.",
      });
    }

    const session = await AuthSession.findOne({
      sessionTokenHash: hashToken(token),
      deviceExpiresAt: { $gt: new Date() },
    });

    if (!session || session.sessionExpiresAt <= new Date()) {
      clearCookie(res, SESSION_COOKIE);

      return res.status(401).json({
        message: "Session expired.",
      });
    }

    const expiresAt = await createAuthSession(res, session);

    res.json({ authenticated: true, expiresAt });
  } catch (error) {
    console.error("Check session:", error.message);

    res.status(500).json({
      message: "Could not check sign-in session.",
    });
  }
});

// Restore a remembered device
app.post("/api/auth/remembered-login", async (req, res) => {
  try {
    const token = getCookie(req, DEVICE_COOKIE);

    if (!token) {
      return res.status(401).json({
        message: "This device is not remembered.",
      });
    }

    const session = await AuthSession.findOne({
      deviceTokenHash: hashToken(token),
      deviceExpiresAt: { $gt: new Date() },
    });

    if (!session) {
      clearCookie(res, DEVICE_COOKIE);

      return res.status(401).json({
        message: "Remembered device expired.",
      });
    }

    const expiresAt = await createAuthSession(res, session);

    res.json({ authenticated: true, expiresAt });
  } catch (error) {
    console.error("Remembered-device sign-in:", error.message);

    res.status(500).json({
      message: "Could not restore this device session.",
    });
  }
});

// Logout
app.post("/api/auth/logout", async (req, res) => {
  try {
    const token = getCookie(req, SESSION_COOKIE);
    const preserveRememberedDevice =
      req.body?.preserveRememberedDevice === true;

    if (token) {
      const session = await AuthSession.findOne({
        sessionTokenHash: hashToken(token),
      });

      if (
        preserveRememberedDevice &&
        session?.deviceTokenHash &&
        session.deviceExpiresAt > new Date()
      ) {
        session.sessionTokenHash = null;
        session.sessionExpiresAt = new Date(0);
        await session.save();
      } else if (session) {
        await session.deleteOne();
      }
    }

    clearCookie(res, SESSION_COOKIE);
    if (!preserveRememberedDevice) {
      clearCookie(res, DEVICE_COOKIE);
    }

    res.json({
      message: preserveRememberedDevice
        ? "Workspace locked."
        : "Signed out and removed this device's remembered access.",
    });
  } catch (error) {
    console.error("Logout failed:", error.message);

    res.status(500).json({
      message: "Could not sign out.",
    });
  }
});

// Protect all other /api routes
app.use("/api", async (req, res, next) => {
  try {
    const token = getCookie(req, SESSION_COOKIE);

    if (!token) {
      return res.status(401).json({
        message: "Sign-in required.",
      });
    }

    const session = await AuthSession.findOne({
      sessionTokenHash: hashToken(token),
      deviceExpiresAt: { $gt: new Date() },
    });

    if (!session || session.sessionExpiresAt <= new Date()) {
      clearCookie(res, SESSION_COOKIE);

      return res.status(401).json({
        message: "Session expired.",
      });
    }

    const requestPath = req.originalUrl.split("?", 1)[0];
    if (
      req.method === "GET" &&
      requestPath.startsWith("/api/uploads/") &&
      requestPath.endsWith("/progress")
    ) {
      return next();
    }

    session.sessionExpiresAt = new Date(
      Date.now() + SESSION_IDLE_MS
    );

    if (!session.deviceTokenHash) {
      session.deviceExpiresAt = session.sessionExpiresAt;
    }

    await session.save();

    setCookie(res, SESSION_COOKIE, token, SESSION_IDLE_MS / 1000);

    next();
  } catch (error) {
    console.error("Authenticate API request:", error.message);

    res.status(500).json({
      message: "Could not verify sign-in session.",
    });
  }
});

function updateUploadProgress(uploadId, percent, stage, errorMessage = "") {
  if (!uploadId) return;
  const current = uploadProgress.get(uploadId);
  if (!current) return;
  current.percent = Math.max(0, Math.min(100, Math.round(percent)));
  current.stage = stage;
  current.error = errorMessage;
  current.updatedAt = Date.now();
}

function beginTrackedUpload(req, res, next) {
  const uploadId = req.get("X-Upload-ID");
  if (!uploadId) return next();
  if (!/^[a-zA-Z0-9-]{16,80}$/.test(uploadId)) {
    return res.status(400).json({ message: "Invalid upload tracking ID." });
  }

  req.uploadTrackingId = uploadId;
  uploadProgress.set(uploadId, {
    ownerId: OWNER_ID,
    percent: 2,
    stage: "receiving",
    error: "",
    updatedAt: Date.now(),
  });
  const cleanup = setTimeout(() => uploadProgress.delete(uploadId), 10 * 60 * 1000);
  cleanup.unref?.();
  next();
}

async function requireMegaStorageReady(req, res, next) {
  updateUploadProgress(req.uploadTrackingId, 3, "checking MEGA connection");
  try {
    await getMegaStorage();
    return next();
  } catch (error) {
    const failure = error.code === "MEGA_NOT_CONFIGURED"
      ? "not configured"
      : classifyMegaConnectionFailure(error);
    const message = failure === "not configured"
      ? "MEGA storage is not configured. Contact the workspace administrator."
      : failure === "authentication failed"
        ? "MEGA sign-in failed. Check MEGA_EMAIL and MEGA_PASSWORD in the backend environment."
        : failure === "connection timeout"
          ? "MEGA did not respond in time. Uploads are paused; try again shortly."
          : "MEGA storage is not connected. Uploads are paused until the connection is restored.";
    finishTrackedUpload(req, "failed", message);
    return res.status(503).json({ message });
  }
}

function finishTrackedUpload(req, stage, errorMessage = "") {
  const uploadId = req.uploadTrackingId;
  if (!uploadId) return;
  updateUploadProgress(uploadId, stage === "complete" ? 100 : 0, stage, errorMessage);
  const timer = setTimeout(() => uploadProgress.delete(uploadId), 2 * 60 * 1000);
  timer.unref?.();
}

app.get("/api/uploads/:uploadId/progress", (req, res) => {
  const state = uploadProgress.get(req.params.uploadId);
  if (!state || state.ownerId !== OWNER_ID) {
    return res.status(404).json({ message: "Upload progress was not found." });
  }

  res.set("Cache-Control", "no-store").json({
    percent: state.percent,
    stage: state.stage,
    error: state.error,
  });
});

function clientFileUrl(kind, id) {
  return `/api/${kind}/${encodeURIComponent(id)}/content`;
}

function serializeDocument(document) {
  const record = document.toObject ? document.toObject() : document;
  const {
    megaNodeId: _megaNodeId,
    storageFilename: _storageFilename,
    cloudinaryPublicId: _cloudinaryPublicId,
    resourceType: _resourceType,
    ...safe
  } = record;
  const megaNodeId = record.megaNodeId;
  const cloudinaryPublicId = record.cloudinaryPublicId;
  const storageProvider = megaNodeId
    ? "mega"
    : cloudinaryPublicId || record.fileUrl
      ? "cloudinary"
      : record.storageProvider || "mega";
  return {
    ...safe,
    storageProvider,
    fileUrl: clientFileUrl("documents", record._id),
    downloadUrl: `${clientFileUrl("documents", record._id)}?disposition=attachment`,
  };
}

function serializeApplication(application) {
  const record = application.toObject ? application.toObject() : application;
  const {
    megaNodeId: _megaNodeId,
    storageFilename: _storageFilename,
    cloudinaryPublicId: _cloudinaryPublicId,
    resourceType: _resourceType,
    ...safe
  } = record;
  const megaNodeId = record.megaNodeId;
  const cloudinaryPublicId = record.cloudinaryPublicId;
  const hasFile = Boolean(record.megaNodeId || cloudinaryPublicId || record.fileUrl);
  const storageProvider = megaNodeId
    ? "mega"
    : cloudinaryPublicId || record.fileUrl
      ? "cloudinary"
      : record.storageProvider || "mega";
  return {
    ...safe,
    storageProvider,
    fileUrl: hasFile ? clientFileUrl("applications", record._id) : "",
    downloadUrl: hasFile
      ? `${clientFileUrl("applications", record._id)}?disposition=attachment`
      : "",
  };
}

async function uploadManagedFile(req, file, { ownerId, personId, category, fileId }) {
  updateUploadProgress(req.uploadTrackingId, 10, "preparing");
  return uploadToMega({
    file,
    ownerId,
    personId,
    category,
    fileId,
    onProgress: (loaded, total) => {
      const ratio = total > 0 ? loaded / total : 0;
      updateUploadProgress(req.uploadTrackingId, 10 + ratio * 85, "uploading to MEGA");
    },
  });
}

function dispositionHeader(disposition, filename) {
  const safeFallback = sanitizeOriginalFilename(filename).replace(/["\\]/g, "_");
  return `${disposition}; filename="${safeFallback}"; filename*=UTF-8''${encodeURIComponent(sanitizeOriginalFilename(filename))}`;
}

function setFileResponseHeaders(res, record, disposition, filename) {
  const recordedMimeType = record.mimeType;
  res.set({
    "Content-Type": recordedMimeType && recordedMimeType !== "application/octet-stream"
      ? recordedMimeType
      : mimeTypeForFilename(filename || record.originalFilename || record.fileName || record.name),
    "Content-Disposition": dispositionHeader(disposition, filename),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "Cross-Origin-Resource-Policy": "same-site",
  });
  if (Number(record.size) >= 0 && Number.isFinite(Number(record.size))) {
    res.set("Content-Length", String(Number(record.size)));
  }
}

function isAllowedLegacyCloudinaryUrl(url) {
  return url.protocol === "https:" && (
    url.hostname === "res.cloudinary.com" ||
    url.hostname.endsWith(".res.cloudinary.com")
  );
}

async function fetchLegacyCloudinaryFile(initialUrl) {
  let currentUrl = initialUrl;
  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    if (!isAllowedLegacyCloudinaryUrl(currentUrl)) {
      throw new Error("Legacy file provider is not allowed.");
    }
    const response = await fetch(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(45_000),
    });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location");
    if (!location) throw new Error("The legacy file provider returned an invalid redirect.");
    await response.body?.cancel();
    currentUrl = new URL(location, currentUrl);
  }
  throw new Error("The legacy file provider redirected too many times.");
}

async function streamManagedFile(record, res, disposition, preferredName) {
  const filename = preferredName || record.name || record.fileName || record.originalFilename || "download";
  setFileResponseHeaders(res, record, disposition, filename);

  if (record.megaNodeId) {
    const storage = await getMegaStorage();
    let remoteFile = storage.files?.[record.megaNodeId];
    if (!remoteFile) {
      await storage.reload();
      remoteFile = storage.files?.[record.megaNodeId];
    }
    if (!remoteFile || remoteFile.directory) {
      const error = new Error("The file is missing from MEGA storage.");
      error.code = "MEGA_FILE_NOT_FOUND";
      throw error;
    }
    await pipeline(remoteFile.download({ forceHttps: true }), res, {
      signal: AbortSignal.timeout(MEGA_OPERATION_TIMEOUT_MS),
    });
    return;
  }

  // Existing Cloudinary records remain readable until they are migrated.
  if (record.fileUrl) {
    const legacyUrl = new URL(record.fileUrl);
    const response = await fetchLegacyCloudinaryFile(legacyUrl);
    if (!response.ok || !response.body) {
      throw new Error("The legacy file provider could not return this file.");
    }
    await pipeline(Readable.fromWeb(response.body), res);
    return;
  }

  const error = new Error("File storage metadata is missing.");
  error.code = "MEGA_FILE_NOT_FOUND";
  throw error;
}

const EXAM_FILE_FIELDS = ["hallTicket", "applicationPdf"];
const EXAM_STATUSES = ["Applied", "Admit Card Out", "Exam Completed", "Result Awaited"];

function parseExamPayload(value) {
  let body;
  try {
    body = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    const error = new Error("Exam details could not be read.");
    error.status = 400;
    throw error;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const error = new Error("Exam details are required.");
    error.status = 400;
    throw error;
  }

  const clean = (field, maxLength) => stripControlCharacters(body[field] || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
  const exam = {
    name: clean("name", 160),
    id: clean("id", 80),
    body: clean("body", 180),
    post: clean("post", 160),
    registration: clean("registration", 120),
    examDate: clean("examDate", 10),
    shift: clean("shift", 120),
    center: clean("center", 500),
    status: EXAM_STATUSES.includes(body.status) ? body.status : "Applied",
    admitDate: clean("admitDate", 10),
    deadline: clean("deadline", 10),
  };

  if (!exam.name || !exam.body || !isValidDate(exam.examDate)) {
    const error = new Error("Exam name, conducting body, and a valid exam date are required.");
    error.status = 400;
    throw error;
  }
  for (const field of ["admitDate", "deadline"]) {
    if (exam[field] && !isValidDate(exam[field])) {
      const error = new Error(`Please provide a valid ${field === "admitDate" ? "admit card" : "application deadline"} date.`);
      error.status = 400;
      throw error;
    }
  }
  return exam;
}

function serializeExamFile(file, examId, field) {
  if (!file?.megaNodeId) return null;
  const base = `/api/exams/${encodeURIComponent(examId)}/files/${field}/content`;
  return {
    name: file.originalFilename,
    size: file.size,
    mimeType: file.mimeType || "application/pdf",
    fileUrl: base,
    downloadUrl: `${base}?disposition=attachment`,
  };
}

function serializeExam(exam) {
  const record = exam.toObject ? exam.toObject() : exam;
  const { ownerId: _ownerId, hallTicket, applicationPdf, ...safe } = record;
  return {
    ...safe,
    id: record._id,
    hallTicket: serializeExamFile(hallTicket, record._id, "hallTicket"),
    applicationPdf: serializeExamFile(applicationPdf, record._id, "applicationPdf"),
  };
}

async function uploadExamAttachment(req, file, examId, field, index, total) {
  const validation = validateFileMetadata(file);
  if (!validation.valid || validation.extension !== "pdf") {
    const error = new Error(validation.message || "Exam attachments must be PDF files.");
    error.status = 400;
    throw error;
  }
  const saved = await uploadToMega({
    file,
    ownerId: OWNER_ID,
    personId: DEFAULT_PERSON_ID,
    category: "exam",
    fileId: randomUUID(),
    onProgress: (loaded, bytesTotal) => {
      const ratio = bytesTotal > 0 ? loaded / bytesTotal : 0;
      updateUploadProgress(req.uploadTrackingId, 10 + ((index + ratio) / total) * 85, "uploading to MEGA");
    },
  });
  return {
    originalFilename: sanitizeOriginalFilename(file.originalname),
    storageFilename: saved.storageFilename,
    megaNodeId: saved.nodeId,
    mimeType: "application/pdf",
    size: file.size,
    field,
  };
}

function sendFileError(res, error) {
  if (res.headersSent) {
    res.destroy(error);
    return;
  }
  if (error.code === "MEGA_NOT_CONFIGURED") {
    return res.status(503).json({ message: "MEGA storage is not configured. Contact the workspace administrator." });
  }
  if (error.code === "MEGA_CONNECTION_FAILED" || error.code === "MEGA_TIMEOUT") {
    const failure = classifyMegaConnectionFailure(error);
    const message = failure === "authentication failed"
      ? "MEGA sign-in failed. File previews and downloads are unavailable until the backend credentials are corrected."
      : failure === "connection timeout"
        ? "MEGA timed out. File previews and downloads are temporarily unavailable."
        : "MEGA storage is not connected. File previews and downloads are temporarily unavailable.";
    return res.status(503).json({ message });
  }
  if (error.code === "MEGA_FILE_NOT_FOUND") {
    return res.status(404).json({ message: "The file is no longer available in storage." });
  }
  console.error("File storage request failed:", error.code || error.name);
  return res.status(502).json({ message: "Could not retrieve the file from cloud storage. Please try again." });
}

function getUploadFailureStatus(error) {
  if (error.code === "MEGA_NOT_CONFIGURED") return 503;
  if (typeof error.code === "string" && error.code.startsWith("MEGA_")) return 502;
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") return 413;
  if (error instanceof multer.MulterError) return 400;
  if (error.status === 400 || error.status === 413) return error.status;
  return 500;
}

async function deleteStoredFile(record) {
  if (record.megaNodeId) {
    await deleteFromMega(record.megaNodeId);
    return;
  }
  if (record.cloudinaryPublicId) {
    await cloudinary.uploader.destroy(record.cloudinaryPublicId, {
      resource_type: record.resourceType || "raw",
    });
  }
}

function personRecordFilter(personId) {
  const filter = { ownerId: OWNER_ID };

  if (personId === DEFAULT_PERSON_ID) {
    return {
      ...filter,
      $or: [
        { personId: DEFAULT_PERSON_ID },
        { personId: { $exists: false } },
      ],
    };
  }

  return { ...filter, personId };
}

function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(year, month - 1, day);

  return (
    parsed.getFullYear() === year &&
    parsed.getMonth() === month - 1 &&
    parsed.getDate() === day
  );
}

// People
app.get("/api/people", async (req, res) => {
  try {
    await Person.updateOne(
      { _id: DEFAULT_PERSON_ID, ownerId: OWNER_ID },
      { $setOnInsert: { name: "My Documents" } },
      { upsert: true }
    );

    const people = await Person.find({
      ownerId: OWNER_ID,
    }).sort({ createdAt: 1 });

    res.json(people);
  } catch (error) {
    console.error("Load people:", error.message);

    res.status(500).json({
      message: "Could not load people.",
    });
  }
});

app.post("/api/people", async (req, res) => {
  try {
    const body = req.body || {};
    const name = body.name?.trim();

    if (!name) {
      return res.status(400).json({
        message: "Person name is required.",
      });
    }

    const person = await Person.create({
      _id: body.id || randomUUID(),
      name,
      ownerId: OWNER_ID,
    });

    res.status(201).json(person);
  } catch (error) {
    console.error("Create person:", error.message);

    res.status(500).json({
      message: "Could not save person.",
    });
  }
});

app.delete("/api/people/:id", async (req, res) => {
  try {
    if (req.params.id === DEFAULT_PERSON_ID) {
      return res.status(400).json({
        message: "The default person cannot be deleted.",
      });
    }

    const person = await Person.findOne({
      _id: req.params.id,
      ownerId: OWNER_ID,
    });

    if (!person) {
      return res.status(404).json({
        message: "Person not found.",
      });
    }

    const documentFilter = {
      ownerId: OWNER_ID,
      personId: person._id,
    };

    const documents = await Document.find(documentFilter);
    const applications = await Application.find(documentFilter);

    for (const file of [...documents, ...applications]) {
      await deleteStoredFile(file);
    }

    await Promise.all([
      Document.deleteMany(documentFilter),
      Application.deleteMany(documentFilter),
      Folder.deleteMany({
        personId: person._id,
        ownerId: OWNER_ID,
      }),
      CalendarEvent.deleteMany({
        personId: person._id,
        ownerId: OWNER_ID,
      }),
      person.deleteOne(),
    ]);

    res.json({
      message: "Person and their records deleted successfully.",
    });
  } catch (error) {
    console.error("Delete person:", error.code || error.name);

    res.status(500).json({
      message: "Could not delete person.",
    });
  }
});

// Folders
app.get("/api/folders", async (req, res) => {
  try {
    const personId = req.query.personId || DEFAULT_PERSON_ID;

    const folders = await Folder.find({
      ownerId: OWNER_ID,
      personId,
    }).sort({ createdAt: 1 });

    res.json(folders);
  } catch (error) {
    console.error("Load folders:", error.message);

    res.status(500).json({
      message: "Could not load folders.",
    });
  }
});

app.post("/api/folders", async (req, res) => {
  try {
    const body = req.body || {};
    const name = body.name?.trim();
    const personId = body.personId || DEFAULT_PERSON_ID;
    const parentId = body.parentId || null;

    if (!name) {
      return res.status(400).json({
        message: "Folder name is required.",
      });
    }

    const person = await Person.findOne({
      _id: personId,
      ownerId: OWNER_ID,
    });

    if (!person) {
      return res.status(404).json({
        message: "Person not found.",
      });
    }

    if (
      parentId &&
      !(await Folder.exists({
        _id: parentId,
        personId,
        ownerId: OWNER_ID,
      }))
    ) {
      return res.status(400).json({
        message: "Parent folder not found.",
      });
    }

    const folder = await Folder.create({
      _id: body.id || randomUUID(),
      name,
      personId,
      ownerId: OWNER_ID,
      parentId,
    });

    res.status(201).json(folder);
  } catch (error) {
    console.error("Create folder:", error.message);

    res.status(500).json({
      message: "Could not save folder.",
    });
  }
});

app.put("/api/folders/:id", async (req, res) => {
  try {
    const name = typeof req.body?.name === "string"
      ? req.body.name.trim()
      : "";

    if (!name || name.length > 100) {
      return res.status(400).json({
        message: "Folder name must be between 1 and 100 characters.",
      });
    }

    const folder = await Folder.findOneAndUpdate(
      { _id: req.params.id, ownerId: OWNER_ID },
      { $set: { name } },
      { new: true, runValidators: true }
    );

    if (!folder) {
      return res.status(404).json({
        message: "Folder not found.",
      });
    }

    res.json(folder);
  } catch (error) {
    console.error("Rename folder:", error.message);

    res.status(500).json({
      message: "Could not rename folder.",
    });
  }
});

app.delete("/api/folders/:id", async (req, res) => {
  try {
    const folder = await Folder.findOne({
      _id: req.params.id,
      ownerId: OWNER_ID,
    });

    if (!folder) {
      return res.status(404).json({
        message: "Folder not found.",
      });
    }

    const folderIds = new Set([folder._id]);
    let changed = true;

    while (changed) {
      changed = false;

      const children = await Folder.find({
        ownerId: OWNER_ID,
        personId: folder.personId,
        parentId: { $in: [...folderIds] },
      }).select("_id");

      for (const child of children) {
        if (!folderIds.has(child._id)) {
          folderIds.add(child._id);
          changed = true;
        }
      }
    }

    const documents = await Document.find({
      ownerId: OWNER_ID,
      personId: folder.personId,
      folderId: { $in: [...folderIds] },
    });

    for (const document of documents) {
      await deleteStoredFile(document);
    }

    await Promise.all([
      Document.deleteMany({
        _id: { $in: documents.map((item) => item._id) },
      }),
      Folder.deleteMany({
        _id: { $in: [...folderIds] },
        ownerId: OWNER_ID,
      }),
    ]);

    res.json({
      message: "Folder and its contents deleted successfully.",
    });
  } catch (error) {
    console.error("Delete folder:", error.code || error.name);

    res.status(500).json({
      message: "Could not delete folder.",
    });
  }
});
// Upload a document
app.post("/api/documents", limitUploadRequests, limitConcurrentUploads, beginTrackedUpload, requireMegaStorageReady, upload.single("file"), async (req, res) => {
  let uploadedFile;
  let fileId;

  try {
    if (!req.file) {
      finishTrackedUpload(req, "failed", "Please select a file.");
      return res.status(400).json({
        message: "Please select a file.",
      });
    }
    const fileMetadata = validateFileMetadata(req.file);
    if (!fileMetadata.valid) {
      finishTrackedUpload(req, "failed", fileMetadata.message);
      return res.status(400).json({ message: fileMetadata.message });
    }

    const documentDate = req.body.documentDate
      ? new Date(req.body.documentDate)
      : new Date();

    if (Number.isNaN(documentDate.getTime())) {
      finishTrackedUpload(req, "failed", "Please provide a valid document date.");
      return res.status(400).json({
        message: "Please provide a valid document date.",
      });
    }

    const ownerId = OWNER_ID;
    const personId = req.body.personId || DEFAULT_PERSON_ID;

    if (!(await Person.exists({ _id: personId, ownerId }))) {
      finishTrackedUpload(req, "failed", "Person not found.");
      return res.status(404).json({
        message: "Person not found.",
      });
    }

    const folderId = req.body.folderId || null;

    if (
      folderId &&
      !(await Folder.exists({
        _id: folderId,
        personId,
        ownerId,
      }))
    ) {
      finishTrackedUpload(req, "failed", "Folder not found for this person.");
      return res.status(400).json({
        message: "Folder not found for this person.",
      });
    }

    fileId = randomUUID();
    uploadedFile = await uploadManagedFile(req, req.file, {
      ownerId,
      personId,
      category: "document",
      fileId,
    });

    const document = await Document.create({
      name: sanitizeOriginalFilename(req.body.name || req.file.originalname),
      originalFilename: sanitizeOriginalFilename(req.file.originalname),
      storageFilename: uploadedFile.storageFilename,
      megaNodeId: uploadedFile.nodeId,
      storageProvider: "mega",
      mimeType: fileMetadata.mimeType,
      format: fileMetadata.extension,
      fileUrl: "",
      size: req.file.size,
      category: ["document", "application", "hall-ticket", "other"].includes(req.body.category)
        ? req.body.category
        : "document",
      ownerId,
      personId,
      folderId,
      documentDate,
    });

    finishTrackedUpload(req, "complete");
    res.status(201).json(serializeDocument(document));
  } catch (error) {
    finishTrackedUpload(req, "failed", "Could not upload the document.");
    console.error("Upload failed:", error.code || error.name);

    if (uploadedFile?.nodeId) {
      try {
        await deleteFromMega(uploadedFile.nodeId);
      } catch (cleanupError) {
        console.error("Uploaded file cleanup failed:", cleanupError.code || cleanupError.name);
      }
    }

    const status = getUploadFailureStatus(error);
    res.status(status).json({
      message: status === 503
        ? "MEGA storage is not configured. Contact the workspace administrator."
        : status === 502
          ? "MEGA could not store the document. Please try again."
          : "Could not upload the document.",
    });
  }
});

// List documents
app.get("/api/documents", async (req, res) => {
  try {
    const personId = req.query.personId || DEFAULT_PERSON_ID;
    const filter = personRecordFilter(personId);
    const query = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
    const type = typeof req.query.type === "string" ? req.query.type : "all";
    const clauses = [filter];

    if (query) {
      const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      clauses.push({ name: { $regex: escapedQuery, $options: "i" } });
    }
    if (type === "pdf") clauses.push({ mimeType: "application/pdf" });
    else if (type === "image") clauses.push({ mimeType: /^image\// });
    else if (type === "word") clauses.push({ mimeType: /msword|wordprocessingml|opendocument\.text/ });
    else if (type === "text") clauses.push({ mimeType: /^text\// });
    else if (type === "excel") clauses.push({ mimeType: /spreadsheet|excel/ });
    else if (type === "slides") clauses.push({ mimeType: /presentation|powerpoint/ });
    else if (type === "video") clauses.push({ mimeType: /^video\// });
    else if (type === "audio") clauses.push({ mimeType: /^audio\// });

    const documents = await Document.find({ $and: clauses }).sort({ createdAt: -1 });
    res.json(documents.map(serializeDocument));
  } catch (error) {
    console.error("Load documents:", error.message);

    res.status(500).json({
      message: "Could not load documents.",
    });
  }
});

app.get("/api/documents/:id", async (req, res) => {
  try {
    const document = await Document.findOne({ _id: req.params.id, ownerId: OWNER_ID });
    if (!document) return res.status(404).json({ message: "Document not found." });
    res.json(serializeDocument(document));
  } catch {
    res.status(400).json({ message: "Invalid document ID." });
  }
});

app.get("/api/documents/:id/content", async (req, res) => {
  try {
    const document = await Document.findOne({ _id: req.params.id, ownerId: OWNER_ID });
    if (!document) return res.status(404).json({ message: "Document not found." });
    const disposition = req.query.disposition === "attachment" ? "attachment" : "inline";
    await streamManagedFile(document, res, disposition, document.name || document.originalFilename);
  } catch (error) {
    sendFileError(res, error);
  }
});

app.put("/api/documents/:id", async (req, res) => {
  try {
    const name = typeof req.body?.name === "string"
      ? sanitizeOriginalFilename(req.body.name)
      : "";

    if (!name || name.length > 255) {
      return res.status(400).json({
        message: "File name must be between 1 and 255 characters.",
      });
    }

    const document = await Document.findOne({ _id: req.params.id, ownerId: OWNER_ID });

    if (!document) {
      return res.status(404).json({
        message: "Document not found.",
      });
    }

    if (document.megaNodeId) {
      const storageFilename = createStorageFilename(document._id, name);
      await renameInMega(document.megaNodeId, storageFilename);
      document.storageFilename = storageFilename;
    }
    document.name = name;
    await document.save();
    res.json(serializeDocument(document));
  } catch (error) {
    console.error("Rename document:", error.code || error.name);

    res.status(500).json({
      message: "Could not rename document.",
    });
  }
});

// Delete a document
app.delete("/api/documents/:id", async (req, res) => {
  try {
    const document = await Document.findOne({
      _id: req.params.id,
      ownerId: OWNER_ID,
    });

    if (!document) {
      return res.status(404).json({
        message: "Document not found.",
      });
    }

    await deleteStoredFile(document);
    await document.deleteOne();

    res.json({
      message: "Document deleted successfully.",
    });
  } catch (error) {
    console.error("Delete failed:", error.code || error.name);

    res.status(500).json({
      message: "Could not delete the document.",
    });
  }
});

// Calendar events
app.get("/api/calendar-events", async (req, res) => {
  try {
    const events = await CalendarEvent.find({
      ownerId: OWNER_ID,
    }).sort({
      date: 1,
      time: 1,
    });

    res.json(events);
  } catch (error) {
    console.error("Load calendar events:", error.message);

    res.status(500).json({
      message: "Could not load calendar events.",
    });
  }
});

app.post("/api/calendar-events", async (req, res) => {
  try {
    const body = req.body || {};
    const { title, date, time, endTime, type, notes } = body;
    const personId = body.personId || DEFAULT_PERSON_ID;

    if (
      !title?.trim() ||
      !isValidDate(date) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime)
    ) {
      return res.status(400).json({
        message:
          "Please provide a title, valid date, and valid start and end times.",
      });
    }

    if (endTime < time) {
      return res.status(400).json({
        message: "End time must be after the start time.",
      });
    }

    if (!(await Person.exists({ _id: personId, ownerId: OWNER_ID }))) {
      return res.status(404).json({
        message: "Person not found.",
      });
    }

    const event = await CalendarEvent.create({
      title: title.trim(),
      date,
      time,
      endTime,
      type,
      notes: notes || "",
      personId,
      ownerId: OWNER_ID,
    });

    res.status(201).json(event);
  } catch (error) {
    console.error("Create calendar event:", error.message);

    res.status(500).json({
      message: "Could not save calendar event.",
    });
  }
});

app.put("/api/calendar-events/:id", async (req, res) => {
  try {
    const body = req.body || {};
    const { title, date, time, endTime, type, notes } = body;
    const personId = body.personId || DEFAULT_PERSON_ID;

    if (
      !title?.trim() ||
      !isValidDate(date) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime)
    ) {
      return res.status(400).json({
        message:
          "Please provide a title, valid date, and valid start and end times.",
      });
    }

    if (endTime < time) {
      return res.status(400).json({
        message: "End time must be after the start time.",
      });
    }

    if (!(await Person.exists({ _id: personId, ownerId: OWNER_ID }))) {
      return res.status(404).json({
        message: "Person not found.",
      });
    }

    const event = await CalendarEvent.findOneAndUpdate(
      { _id: req.params.id, ownerId: OWNER_ID },
      {
        title: title.trim(),
        date,
        time,
        endTime,
        type,
        notes: notes || "",
        personId,
      },
      { new: true, runValidators: true }
    );

    if (!event) {
      return res.status(404).json({
        message: "Calendar event not found.",
      });
    }

    res.json(event);
  } catch (error) {
    console.error("Update calendar event:", error.message);

    res.status(500).json({
      message: "Could not update calendar event.",
    });
  }
});

app.delete("/api/calendar-events/:id", async (req, res) => {
  try {
    const event = await CalendarEvent.findOneAndDelete({
      _id: req.params.id,
      ownerId: OWNER_ID,
    });

    if (!event) {
      return res.status(404).json({
        message: "Calendar event not found.",
      });
    }

    res.json({
      message: "Calendar event deleted successfully.",
    });
  } catch (error) {
    console.error("Delete calendar event:", error.message);

    res.status(500).json({
      message: "Could not delete calendar event.",
    });
  }
});const PORT = Number(process.env.PORT) || 5000;

function connectToDatabase() {
  if (!process.env.MONGODB_URI) {
    console.error(
      "MONGODB_URI is missing; database connection will be retried."
    );
  }

  async function connect() {
    while (mongoose.connection.readyState !== 1) {
      try {
        if (!process.env.MONGODB_URI) {
          throw new Error("MONGODB_URI is not configured.");
        }

        await mongoose.connect(process.env.MONGODB_URI, {
          serverSelectionTimeoutMS: 10000,
        });

        console.log("Connected to MongoDB");
      } catch (error) {
        console.error(
          "MongoDB connection failed; retrying in 5 seconds:",
          error.message
        );

        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  }

  void connect();
}

const applicationUpload = upload;

// Get all saved applications
app.get("/api/applications", async (req, res) => {
  try {
    const personId = req.query.personId;

    const filter = personId
      ? personRecordFilter(personId)
      : { ownerId: OWNER_ID };

    const applications = await Application.find(filter).sort({
      createdAt: -1,
    });

    res.json(applications.map(serializeApplication));
  } catch (error) {
    console.error("Load applications:", error.message);

    res.status(500).json({
      message: "Could not load applications.",
    });
  }
});

app.get("/api/applications/:id", async (req, res) => {
  try {
    const application = await Application.findOne({ _id: req.params.id, ownerId: OWNER_ID });
    if (!application) return res.status(404).json({ message: "Application not found." });
    res.json(serializeApplication(application));
  } catch {
    res.status(400).json({ message: "Invalid application ID." });
  }
});

app.get("/api/applications/:id/content", async (req, res) => {
  try {
    const application = await Application.findOne({ _id: req.params.id, ownerId: OWNER_ID });
    if (!application) return res.status(404).json({ message: "Application not found." });
    if (!application.megaNodeId && !application.cloudinaryPublicId && !application.fileUrl) {
      return res.status(404).json({ message: "This application has no attached file." });
    }
    const disposition = req.query.disposition === "attachment" ? "attachment" : "inline";
    await streamManagedFile(application, res, disposition, application.fileName || application.originalFilename || application.name);
  } catch (error) {
    sendFileError(res, error);
  }
});

// Create an application, with an optional file
app.post(
  "/api/applications",
  limitUploadRequests,
  limitConcurrentUploads,
  beginTrackedUpload,
  requireMegaStorageReady,
  applicationUpload.single("file"),
  async (req, res) => {
    let uploadedFile;
    let fileId;

    try {
      const body = req.body || {};

      const {
        name,
        category,
        examDate,
        deadline,
        resultDate,
        notes,
      } = body;

      const personId = body.personId || DEFAULT_PERSON_ID;

      if (!name?.trim()) {
        finishTrackedUpload(req, "failed", "Application name is required.");
        return res.status(400).json({
          message: "Application name is required.",
        });
      }

      if (!(await Person.exists({ _id: personId, ownerId: OWNER_ID }))) {
        finishTrackedUpload(req, "failed", "Person not found.");
        return res.status(404).json({
          message: "Person not found.",
        });
      }

      if (req.file) {
        const metadata = validateFileMetadata(req.file);
        if (!metadata.valid) {
          finishTrackedUpload(req, "failed", metadata.message);
          return res.status(400).json({ message: metadata.message });
        }
        fileId = randomUUID();
        uploadedFile = await uploadManagedFile(req, req.file, {
          ownerId: OWNER_ID,
          personId,
          category: "application",
          fileId,
        });
      } else {
        updateUploadProgress(req.uploadTrackingId, 70, "saving metadata");
      }

      const application = await Application.create({
        _id: fileId,
        name: name.trim(),
        category: category || "Application",
        examDate: examDate || "",
        deadline: deadline || "",
        resultDate: resultDate || "",
        notes: notes || "",
        ownerId: OWNER_ID,
        personId,
        originalFilename: req.file ? sanitizeOriginalFilename(req.file.originalname) : "",
        storageFilename: uploadedFile?.storageFilename || "",
        megaNodeId: uploadedFile?.nodeId || "",
        storageProvider: "mega",
        mimeType: req.file ? validateFileMetadata(req.file).mimeType : "",
        cloudinaryPublicId: "",
        fileUrl: "",
        resourceType: "",
        fileName: req.file ? sanitizeOriginalFilename(req.file.originalname) : "",
        format: req.file ? validateFileMetadata(req.file).extension : "",
        size: req.file?.size || 0,
      });

      finishTrackedUpload(req, "complete");
      res.status(201).json(serializeApplication(application));
    } catch (error) {
      finishTrackedUpload(req, "failed", "Could not save application.");
      console.error("Create application:", error.code || error.name);

      if (uploadedFile?.nodeId) {
        await deleteFromMega(uploadedFile.nodeId).catch(() => {});
      }

      const status = getUploadFailureStatus(error);
      res.status(status).json({
        message: status === 503
          ? "MEGA storage is not configured. Contact the workspace administrator."
          : status === 502
            ? "MEGA could not store the application file. Please try again."
            : "Could not save application.",
      });
    }
  }
);

// Edit application details; optionally replace its file
app.put(
  "/api/applications/:id",
  limitUploadRequests,
  limitConcurrentUploads,
  beginTrackedUpload,
  requireMegaStorageReady,
  applicationUpload.single("file"),
  async (req, res) => {
    let newUpload;
    let newFileId;

    try {
      const application = await Application.findOne({
        _id: req.params.id,
        ownerId: OWNER_ID,
      });

      if (!application) {
        finishTrackedUpload(req, "failed", "Application not found.");
        return res.status(404).json({
          message: "Application not found.",
        });
      }

      const body = req.body || {};
      const {
        name,
        category,
        examDate,
        deadline,
        resultDate,
        notes,
      } = body;

      if (name !== undefined) application.name = name.trim();
      if (category !== undefined) application.category = category;

      if (body.personId !== undefined) {
        if (!(await Person.exists({
          _id: body.personId,
          ownerId: OWNER_ID,
        }))) {
          finishTrackedUpload(req, "failed", "Person not found.");
          return res.status(404).json({
            message: "Person not found.",
          });
        }

        application.personId = body.personId;
      }

      if (examDate !== undefined) application.examDate = examDate;
      if (deadline !== undefined) application.deadline = deadline;
      if (resultDate !== undefined) application.resultDate = resultDate;
      if (notes !== undefined) application.notes = notes;

      if (req.file) {
        const metadata = validateFileMetadata(req.file);
        if (!metadata.valid) {
          finishTrackedUpload(req, "failed", metadata.message);
          return res.status(400).json({ message: metadata.message });
        }
        newFileId = randomUUID();
        newUpload = await uploadManagedFile(req, req.file, {
          ownerId: OWNER_ID,
          personId: application.personId,
          category: "application",
          fileId: newFileId,
        });

        const previousStorage = {
          megaNodeId: application.megaNodeId,
          cloudinaryPublicId: application.cloudinaryPublicId,
          resourceType: application.resourceType,
          fileUrl: application.fileUrl,
        };

        application.originalFilename = sanitizeOriginalFilename(req.file.originalname);
        application.storageFilename = newUpload.storageFilename;
        application.megaNodeId = newUpload.nodeId;
        application.storageProvider = "mega";
        application.mimeType = metadata.mimeType;
        application.cloudinaryPublicId = "";
        application.fileUrl = "";
        application.resourceType = "";
        application.fileName = sanitizeOriginalFilename(req.file.originalname);
        application.format = metadata.extension;
        application.size = req.file.size;

        await application.save();
        await deleteStoredFile(previousStorage).catch((error) => {
          console.error("Previous application attachment cleanup failed:", error.code || error.name);
        });
        finishTrackedUpload(req, "complete");
        return res.json(serializeApplication(application));
      }

      await application.save();
      finishTrackedUpload(req, "complete");
      res.json(serializeApplication(application));
    } catch (error) {
      finishTrackedUpload(req, "failed", "Could not update application.");
      console.error("Update application:", error.code || error.name);

      if (newUpload?.nodeId) {
        await deleteFromMega(newUpload.nodeId).catch(() => {});
      }

      const status = getUploadFailureStatus(error);
      res.status(status).json({
        message: status === 503
          ? "MEGA storage is not configured. Contact the workspace administrator."
          : status === 502
            ? "MEGA could not store the replacement file. Please try again."
            : "Could not update application.",
      });
    }
  }
);

// Delete application and its stored attachment.
app.delete("/api/applications/:id", async (req, res) => {
  try {
    const application = await Application.findOne({
      _id: req.params.id,
      ownerId: OWNER_ID,
    });

    if (!application) {
      return res.status(404).json({
        message: "Application not found.",
      });
    }

    await deleteStoredFile(application);
    await application.deleteOne();

    res.json({
      message: "Application deleted successfully.",
    });
  } catch (error) {
    console.error("Delete application:", error.code || error.name);

    res.status(500).json({
      message: "Could not delete application.",
    });
  }
});

const EXAM_UPLOAD_FIELDS = [
  { name: "hallTicket", maxCount: 1 },
  { name: "applicationPdf", maxCount: 1 },
];

function requestedExamId(value) {
  return /^[a-zA-Z0-9_-]{1,80}$/.test(value || "") ? value : randomUUID();
}

async function uploadRequestedExamFiles(req, examId, uploadedNodes) {
  const files = req.files || {};
  const selected = EXAM_FILE_FIELDS.flatMap((field) =>
    files[field]?.[0] ? [{ field, file: files[field][0] }] : []
  );
  const stored = {};
  for (const [index, item] of selected.entries()) {
    const saved = await uploadExamAttachment(
      req,
      item.file,
      examId,
      item.field,
      index,
      selected.length
    );
    uploadedNodes.push(saved.megaNodeId);
    stored[item.field] = saved;
  }
  return stored;
}

app.get("/api/exams", async (_req, res) => {
  try {
    const exams = await Exam.find({ ownerId: OWNER_ID }).sort({ examDate: 1, createdAt: -1 });
    res.json(exams.map(serializeExam));
  } catch (error) {
    console.error("Load exams:", error.code || error.name);
    res.status(500).json({ message: "Could not load exams." });
  }
});

app.get("/api/exams/:id", async (req, res) => {
  try {
    const exam = await Exam.findOne({ _id: req.params.id, ownerId: OWNER_ID });
    if (!exam) return res.status(404).json({ message: "Exam not found." });
    res.json(serializeExam(exam));
  } catch {
    res.status(400).json({ message: "Invalid exam ID." });
  }
});

app.post(
  "/api/exams",
  limitUploadRequests,
  limitConcurrentUploads,
  beginTrackedUpload,
  requireMegaStorageReady,
  examUpload.fields(EXAM_UPLOAD_FIELDS),
  async (req, res) => {
    const uploadedNodes = [];
    try {
      const payload = parseExamPayload(req.body?.exam);
      const id = requestedExamId(payload.id);
      if (await Exam.exists({ _id: id, ownerId: OWNER_ID })) {
        finishTrackedUpload(req, "failed", "This exam already exists.");
        return res.status(409).json({ message: "This exam already exists." });
      }

      const storedFiles = await uploadRequestedExamFiles(req, id, uploadedNodes);
      if (!Object.keys(storedFiles).length) updateUploadProgress(req.uploadTrackingId, 80, "saving exam details");
      const exam = await Exam.create({
        ...payload,
        _id: id,
        ownerId: OWNER_ID,
        hallTicket: storedFiles.hallTicket || null,
        applicationPdf: storedFiles.applicationPdf || null,
      });
      finishTrackedUpload(req, "complete");
      res.status(201).json(serializeExam(exam));
    } catch (error) {
      finishTrackedUpload(req, "failed", "Could not save the exam.");
      for (const nodeId of uploadedNodes) await deleteFromMega(nodeId).catch(() => {});
      const status = getUploadFailureStatus(error);
      console.error("Create exam:", error.code || error.name);
      res.status(status).json({
        message: status === 503
          ? "MEGA storage is not configured. Contact the workspace administrator."
          : status === 502
            ? "MEGA could not store the exam document. Please try again."
            : status === 400
              ? error.message
              : "Could not save the exam.",
      });
    }
  }
);

app.put(
  "/api/exams/:id",
  limitUploadRequests,
  limitConcurrentUploads,
  beginTrackedUpload,
  requireMegaStorageReady,
  examUpload.fields(EXAM_UPLOAD_FIELDS),
  async (req, res) => {
    const uploadedNodes = [];
    try {
      const exam = await Exam.findOne({ _id: req.params.id, ownerId: OWNER_ID });
      if (!exam) {
        finishTrackedUpload(req, "failed", "Exam not found.");
        return res.status(404).json({ message: "Exam not found." });
      }
      const payload = parseExamPayload(req.body?.exam);
      const storedFiles = await uploadRequestedExamFiles(req, exam._id, uploadedNodes);
      const oldFilesToDelete = [];
      Object.assign(exam, payload);
      for (const field of EXAM_FILE_FIELDS) {
        if (storedFiles[field]) {
          if (exam[field]?.megaNodeId) oldFilesToDelete.push(exam[field].megaNodeId);
          exam[field] = storedFiles[field];
        } else if (req.body?.[`remove${field[0].toUpperCase()}${field.slice(1)}`] === "true") {
          if (exam[field]?.megaNodeId) oldFilesToDelete.push(exam[field].megaNodeId);
          exam[field] = null;
        }
      }
      if (!Object.keys(storedFiles).length) updateUploadProgress(req.uploadTrackingId, 80, "saving exam details");
      await exam.save();
      for (const nodeId of oldFilesToDelete) {
        await deleteFromMega(nodeId).catch((error) => {
          console.error("Previous exam attachment cleanup failed:", error.code || error.name);
        });
      }
      finishTrackedUpload(req, "complete");
      res.json(serializeExam(exam));
    } catch (error) {
      finishTrackedUpload(req, "failed", "Could not update the exam.");
      for (const nodeId of uploadedNodes) await deleteFromMega(nodeId).catch(() => {});
      const status = getUploadFailureStatus(error);
      console.error("Update exam:", error.code || error.name);
      res.status(status).json({
        message: status === 503
          ? "MEGA storage is not configured. Contact the workspace administrator."
          : status === 502
            ? "MEGA could not store the exam document. Please try again."
            : status === 400
              ? error.message
              : "Could not update the exam.",
      });
    }
  }
);

app.get("/api/exams/:id/files/:field/content", async (req, res) => {
  try {
    if (!EXAM_FILE_FIELDS.includes(req.params.field)) {
      return res.status(404).json({ message: "Exam attachment not found." });
    }
    const exam = await Exam.findOne({ _id: req.params.id, ownerId: OWNER_ID });
    const file = exam?.[req.params.field];
    if (!file?.megaNodeId) return res.status(404).json({ message: "Exam attachment not found." });
    const disposition = req.query.disposition === "attachment" ? "attachment" : "inline";
    await streamManagedFile(
      { ...file.toObject(), name: file.originalFilename },
      res,
      disposition,
      file.originalFilename
    );
  } catch (error) {
    sendFileError(res, error);
  }
});

app.delete("/api/exams/:id", async (req, res) => {
  try {
    const exam = await Exam.findOne({ _id: req.params.id, ownerId: OWNER_ID });
    if (!exam) return res.status(404).json({ message: "Exam not found." });
    for (const field of EXAM_FILE_FIELDS) {
      if (exam[field]?.megaNodeId) await deleteFromMega(exam[field].megaNodeId);
    }
    await exam.deleteOne();
    res.json({ message: "Exam and its attachments were deleted." });
  } catch (error) {
    console.error("Delete exam:", error.code || error.name);
    res.status(500).json({ message: "Could not delete the exam." });
  }
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  if (req.uploadTrackingId) {
    const message = error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE"
      ? "The selected file exceeds the upload size limit."
      : error.status === 400
        ? error.message
        : "The upload could not be processed.";
    finishTrackedUpload(req, "failed", message);
  }

  const status = getUploadFailureStatus(error);
  if (status >= 500) {
    console.error("Request failed:", error.code || error.name || "unknown error");
  }

  const message = status === 413
    ? "The selected file exceeds the upload size limit."
    : status === 400
      ? error.message || "The request is invalid."
      : "The request could not be completed.";
  res.status(status).json({ message });
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`DocSpace API listening on port ${PORT}`);

  if (!process.env.AUTH_PASSWORD) {
    console.error(
      "AUTH_PASSWORD is missing; configure it in the server environment."
    );
  }

  connectToDatabase();
});

function shutdown() {
  server.close(() => {
    Promise.allSettled([mongoose.disconnect(), closeMegaStorage()]).finally(() => process.exit(0));
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
