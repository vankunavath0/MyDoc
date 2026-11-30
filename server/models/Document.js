
const mongoose = require("mongoose");

const documentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    originalFilename: { type: String, default: "" },
    storageFilename: { type: String, default: "" },
    megaNodeId: { type: String, default: "", index: true },
    storageProvider: {
      type: String,
      enum: ["mega", "cloudinary"],
      default: "mega",
    },
    mimeType: { type: String, default: "application/octet-stream" },
    cloudinaryPublicId: { type: String, default: "" },
    fileUrl: { type: String, default: "" },
    resourceType: { type: String, default: "raw" },
    format: String,
    size: Number,
    category: {
      type: String,
      enum: ["document", "application", "hall-ticket", "other"],
      default: "document",
    },
    ownerId: { type: String, required: true },
    personId: { type: String, default: "local-demo-user" },
    folderId: { type: String, default: null },
    documentDate: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

documentSchema.index({ ownerId: 1, personId: 1, createdAt: -1 });

module.exports = mongoose.model("Document", documentSchema);
