const mongoose = require("mongoose");

const examFileSchema = new mongoose.Schema(
  {
    originalFilename: { type: String, required: true },
    storageFilename: { type: String, required: true },
    megaNodeId: { type: String, required: true },
    mimeType: { type: String, default: "application/pdf" },
    size: { type: Number, required: true },
  },
  { _id: false }
);

const examSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    body: { type: String, required: true, trim: true, maxlength: 180 },
    post: { type: String, default: "", maxlength: 160 },
    registration: { type: String, default: "", maxlength: 120 },
    examDate: { type: String, required: true },
    shift: { type: String, default: "", maxlength: 120 },
    center: { type: String, default: "", maxlength: 500 },
    status: {
      type: String,
      enum: ["Applied", "Admit Card Out", "Exam Completed", "Result Awaited"],
      default: "Applied",
    },
    admitDate: { type: String, default: "" },
    deadline: { type: String, default: "" },
    hallTicket: { type: examFileSchema, default: null },
    applicationPdf: { type: examFileSchema, default: null },
    ownerId: { type: String, required: true, index: true },
  },
  { timestamps: true }
);

examSchema.index({ ownerId: 1, examDate: 1 });

module.exports = mongoose.model("Exam", examSchema);
