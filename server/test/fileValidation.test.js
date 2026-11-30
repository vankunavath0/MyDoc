const test = require("node:test");
const assert = require("node:assert/strict");
const {
  mimeTypeForFilename,
  parseMaxFileSize,
  sanitizeOriginalFilename,
  validateFileMetadata,
} = require("../services/fileValidation");

test("parses configured upload sizes", () => {
  assert.equal(parseMaxFileSize("20mb"), 20 * 1024 * 1024);
  assert.equal(parseMaxFileSize("1.5 GB"), Math.floor(1.5 * 1024 ** 3));
  assert.throws(() => parseMaxFileSize("unlimited"), /MAX_FILE_SIZE/);
  assert.throws(() => parseMaxFileSize("0mb"), /positive/);
});

test("accepts supported documents and canonicalizes their MIME types", () => {
  assert.deepEqual(
    validateFileMetadata({
      originalname: "hall-ticket.PDF",
      mimetype: "application/pdf",
      buffer: Buffer.from("%PDF-1.7 sample"),
    }),
    { valid: true, extension: "pdf", mimeType: "application/pdf" }
  );
  assert.equal(
    validateFileMetadata({
      originalname: "application.docx",
      mimetype: "application/octet-stream",
    }).valid,
    true
  );
  assert.equal(mimeTypeForFilename("application.docx"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
});

test("rejects unsupported and extension/MIME-mismatched files", () => {
  assert.equal(
    validateFileMetadata({ originalname: "payload.exe", mimetype: "application/octet-stream" }).valid,
    false
  );
  assert.equal(
    validateFileMetadata({ originalname: "scan.pdf", mimetype: "image/png" }).valid,
    false
  );
  assert.equal(
    validateFileMetadata({
      originalname: "spoofed.pdf",
      mimetype: "application/pdf",
      buffer: Buffer.from("not a PDF"),
    }).valid,
    false
  );
});

test("sanitizes client filenames and removes path components", () => {
  assert.equal(sanitizeOriginalFilename("../../private\\hall-ticket?.pdf"), "hall-ticket_.pdf");
  assert.equal(sanitizeOriginalFilename("   "), "file");
});
