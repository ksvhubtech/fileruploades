"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const express = require("express");
const multer = require("multer");

const PORT = Number(process.env.PORT) || 3000;
const MAX_AGE_MS = 48 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES) || 2 * 1024 * 1024 * 1024;
const DEFAULT_STORAGE_ROOT = process.env.STORAGE_DIR || path.join(__dirname, "data");
const PUBLIC_DIRECTORY = path.join(__dirname, "public");
const ID_PATTERN = /^[0-9a-f-]{36}$/i;

function safeDisplayName(value) {
  const name = path.basename(String(value || "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "_")
    .trim()
    .slice(0, 255);
  return name || "untitled";
}

function tokenDigest(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function tokensMatch(token, digest) {
  if (typeof token !== "string" || typeof digest !== "string") return false;
  const supplied = Buffer.from(tokenDigest(token), "hex");
  const stored = Buffer.from(digest, "hex");
  return supplied.length === stored.length && crypto.timingSafeEqual(supplied, stored);
}

async function createApp(storageRoot = DEFAULT_STORAGE_ROOT) {
  const uploadsDirectory = path.join(storageRoot, "uploads");
  const recordsDirectory = path.join(storageRoot, "records");
  await fs.mkdir(uploadsDirectory, { recursive: true });
  await fs.mkdir(recordsDirectory, { recursive: true });

  async function readRecord(id) {
    if (!ID_PATTERN.test(id)) return null;
    try {
      return JSON.parse(await fs.readFile(path.join(recordsDirectory, `${id}.json`), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  async function removeRecord(record) {
    await Promise.all([
      fs.rm(path.join(uploadsDirectory, record.id), { force: true }),
      fs.rm(path.join(recordsDirectory, `${record.id}.json`), { force: true })
    ]);
  }

  async function cleanExpiredRecords() {
    const names = await fs.readdir(recordsDirectory);
    const now = Date.now();
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      try {
        const record = await readRecord(id);
        if (record && record.expiresAt <= now) await removeRecord(record);
      } catch (error) {
        console.error(`Could not clean upload record ${name}:`, error);
      }
    }
  }

  async function saveRecord(record) {
    const recordPath = path.join(recordsDirectory, `${record.id}.json`);
    const temporaryPath = `${recordPath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(record), { flag: "wx" });
    await fs.rename(temporaryPath, recordPath);
  }

  async function storeUpload({ name, mimeType, size, sourcePath }) {
    const id = crypto.randomUUID();
    const filePath = path.join(uploadsDirectory, id);
    const deleteToken = crypto.randomBytes(32).toString("hex");
    const record = {
      id,
      name: safeDisplayName(name),
      mimeType: mimeType || "application/octet-stream",
      size,
      uploadedAt: Date.now(),
      expiresAt: Date.now() + MAX_AGE_MS,
      deleteTokenHash: tokenDigest(deleteToken)
    };

    try {
      if (sourcePath) {
        await fs.rename(sourcePath, filePath);
      }
      await saveRecord(record);
    } catch (error) {
      await fs.rm(filePath, { force: true });
      throw error;
    }

    return { record, deleteToken };
  }

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_request, _file, callback) => callback(null, uploadsDirectory),
      filename: (_request, _file, callback) => callback(null, `${crypto.randomUUID()}.upload`)
    }),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 }
  });

  const app = express();
  app.disable("x-powered-by");
  app.disable("etag");
  app.use(express.static(PUBLIC_DIRECTORY));

  app.use("/api", (_request, response, next) => {
    response.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      "Pragma": "no-cache",
      "Expires": "0"
    });
    next();
  });

  app.get("/api/health", (_request, response) => response.json({ status: "ok" }));

  app.get("/api/uploads", async (_request, response) => {
    await cleanExpiredRecords();
    const names = await fs.readdir(recordsDirectory);
    const records = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const record = await readRecord(name.slice(0, -5));
      if (record) {
        const { deleteTokenHash: _secret, ...publicRecord } = record;
        records.push({
          ...publicRecord,
          downloadUrl: `/api/uploads/${encodeURIComponent(record.id)}/download`
        });
      }
    }
    records.sort((left, right) => right.uploadedAt - left.uploadedAt);
    response.json(records);
  });

  app.post("/api/uploads", upload.single("file"), async (request, response) => {
    if (!request.file) {
      return response.status(400).json({ error: "Choose a file to upload." });
    }

    const { record, deleteToken } = await storeUpload({
      name: request.file.originalname,
      mimeType: request.file.mimetype,
      size: request.file.size,
      sourcePath: request.file.path
    });
    response.status(201).json({ ...record, deleteTokenHash: undefined, deleteToken });
  });

  app.post("/api/text", express.json({ limit: "10mb" }), async (request, response) => {
    if (typeof request.body?.text !== "string" || request.body.text.length === 0) {
      return response.status(400).json({ error: "Enter some text to save." });
    }

    const text = request.body.text;
    const id = crypto.randomUUID();
    const temporaryPath = path.join(uploadsDirectory, `${id}.text`);
    await fs.writeFile(temporaryPath, text, { flag: "wx", encoding: "utf8" });
    try {
      const { record, deleteToken } = await storeUpload({
        name: safeDisplayName(request.body.name || "shared-text.txt"),
        mimeType: "text/plain; charset=utf-8",
        size: Buffer.byteLength(text, "utf8"),
        sourcePath: temporaryPath
      });
      response.status(201).json({ ...record, deleteTokenHash: undefined, deleteToken });
    } catch (error) {
      await fs.rm(temporaryPath, { force: true });
      throw error;
    }
  });

  app.get("/api/uploads/:id/download", async (request, response) => {
    const record = await readRecord(request.params.id);
    if (!record || record.expiresAt <= Date.now()) {
      if (record) await removeRecord(record);
      return response.status(404).json({ error: "This upload does not exist or has expired." });
    }
    response.download(path.join(uploadsDirectory, record.id), record.name, {
      headers: { "Content-Type": record.mimeType }
    });
  });

  app.delete("/api/uploads/:id", async (request, response) => {
    const record = await readRecord(request.params.id);
    if (!record || record.expiresAt <= Date.now()) {
      if (record) await removeRecord(record);
      return response.status(404).json({ error: "This upload does not exist or has expired." });
    }
    if (!tokensMatch(request.get("x-delete-token"), record.deleteTokenHash)) {
      return response.status(403).json({ error: "Only the uploader can delete this item from this browser." });
    }
    await removeRecord(record);
    response.status(204).end();
  });

  app.use((error, _request, response, _next) => {
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      return response.status(413).json({
        error: `File exceeds the configured limit of ${MAX_UPLOAD_BYTES} bytes.`
      });
    }
    if (error instanceof multer.MulterError) {
      return response.status(400).json({ error: error.message });
    }
    console.error("Request failed:", error);
    response.status(500).json({ error: "The request could not be completed." });
  });

  const cleanupTimer = setInterval(() => {
    cleanExpiredRecords().catch((error) => console.error("Expiry cleanup failed:", error));
  }, 60 * 1000);
  cleanupTimer.unref();
  app.locals.cleanupTimer = cleanupTimer;

  return app;
}

if (require.main === module) {
  createApp()
    .then((app) => {
      app.listen(PORT, "0.0.0.0", () => {
        console.log(`Temporary file storage listening on port ${PORT}`);
      });
    })
    .catch((error) => {
      console.error("Could not start the file storage server:", error);
      process.exitCode = 1;
    });
}

module.exports = { createApp, MAX_AGE_MS };
