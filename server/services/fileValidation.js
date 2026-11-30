const path = require("node:path");

const MIME_TYPES_BY_EXTENSION = {
  pdf: ["application/pdf"],
  doc: ["application/msword"],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  txt: ["text/plain"],
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  png: ["image/png"],
  webp: ["image/webp"],
  gif: ["image/gif"],
  bmp: ["image/bmp", "image/x-ms-bmp"],
  svg: ["image/svg+xml"],
  avif: ["image/avif"],
  csv: ["text/csv", "application/vnd.ms-excel"],
  json: ["application/json", "text/json"],
  md: ["text/markdown", "text/plain"],
  xml: ["application/xml", "text/xml"],
  odt: ["application/vnd.oasis.opendocument.text"],
  xls: ["application/vnd.ms-excel"],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ods: ["application/vnd.oasis.opendocument.spreadsheet"],
  ppt: ["application/vnd.ms-powerpoint"],
  pptx: ["application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  odp: ["application/vnd.oasis.opendocument.presentation"],
  mp4: ["video/mp4"],
  webm: ["video/webm"],
  mov: ["video/quicktime"],
  avi: ["video/x-msvideo"],
  mp3: ["audio/mpeg"],
  wav: ["audio/wav", "audio/x-wav"],
  ogg: ["audio/ogg", "application/ogg"],
  m4a: ["audio/mp4", "audio/x-m4a"],
};

function parseMaxFileSize(value = "20mb") {
  const match = String(value).trim().match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i);
  if (!match) throw new Error("MAX_FILE_SIZE must be a size such as 20mb.");
  const amount = Number(match[1]);
  const unit = (match[2] || "b").toLowerCase();
  const multiplier = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[unit];
  const bytes = Math.floor(amount * multiplier);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error("MAX_FILE_SIZE must be a positive byte size.");
  }
  return bytes;
}

function validateFileMetadata(file) {
  const extension = path.extname(file?.originalname || "")
    .slice(1)
    .toLowerCase();
  const allowedMimes = MIME_TYPES_BY_EXTENSION[extension];
  if (!allowedMimes) {
    return { valid: false, message: "This file type is not supported." };
  }

  const mimeType = String(file.mimetype || "").toLowerCase();
  if (
    mimeType &&
    mimeType !== "application/octet-stream" &&
    !allowedMimes.includes(mimeType)
  ) {
    return {
      valid: false,
      message: "The file extension and detected file type do not match.",
    };
  }

  if (
    extension === "pdf" &&
    Buffer.isBuffer(file.buffer) &&
    !file.buffer.subarray(0, 1024).includes("%PDF-")
  ) {
    return { valid: false, message: "The uploaded file is not a valid PDF." };
  }

  return {
    valid: true,
    extension,
    mimeType: allowedMimes[0],
  };
}

function mimeTypeForFilename(filename) {
  const extension = path.extname(String(filename || "")).slice(1).toLowerCase();
  return MIME_TYPES_BY_EXTENSION[extension]?.[0] || "application/octet-stream";
}

function stripControlCharacters(value) {
  return Array.from(String(value || ""))
    .filter((character) => {
      const code = character.codePointAt(0);
      return code >= 32 && code !== 127;
    })
    .join("");
}

function sanitizeOriginalFilename(value) {
  return stripControlCharacters(value || "file")
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .replace(/[<>:"|?*]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 255) || "file";
}

module.exports = {
  parseMaxFileSize,
  mimeTypeForFilename,
  stripControlCharacters,
  sanitizeOriginalFilename,
  validateFileMetadata,
};
