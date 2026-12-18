"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { afterEach, beforeEach, test } = require("node:test");
const { createApp } = require("../server");

let storageRoot;
let server;
let baseUrl;

beforeEach(async () => {
  storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), "fileruploades-test-"));
  const app = await createApp(storageRoot);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await fs.rm(storageRoot, { recursive: true, force: true });
});

test("uploads are public to list and download, while deletion requires the upload token", async () => {
  const page = await fetch(baseUrl);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Shared uploads/);

  const form = new FormData();
  form.append("file", new Blob(["hello world"], { type: "text/plain" }), "hello.txt");
  const uploadResponse = await fetch(`${baseUrl}/api/uploads`, { method: "POST", body: form });
  assert.equal(uploadResponse.status, 201);
  const upload = await uploadResponse.json();
  assert.equal(upload.name, "hello.txt");
  assert.equal(upload.size, 11);

  const listingResponse = await fetch(`${baseUrl}/api/uploads`);
  const listing = await listingResponse.json();
  assert.equal(listing.length, 1);
  assert.equal(listing[0].id, upload.id);
  assert.equal("deleteToken" in listing[0], false);
  assert.equal("deleteTokenHash" in listing[0], false);

  const downloadResponse = await fetch(`${baseUrl}${listing[0].downloadUrl}`);
  assert.equal(await downloadResponse.text(), "hello world");

  const denied = await fetch(`${baseUrl}/api/uploads/${upload.id}`, { method: "DELETE" });
  assert.equal(denied.status, 403);
  const removed = await fetch(`${baseUrl}/api/uploads/${upload.id}`, {
    method: "DELETE",
    headers: { "x-delete-token": upload.deleteToken }
  });
  assert.equal(removed.status, 204);
  assert.deepEqual(await (await fetch(`${baseUrl}/api/uploads`)).json(), []);
});

test("text uploads are stored and expired records are removed", async () => {
  const response = await fetch(`${baseUrl}/api/text`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "shared note" })
  });
  assert.equal(response.status, 201);
  const upload = await response.json();
  assert.equal(upload.name, "shared-text.txt");
  assert.ok(upload.expiresAt > upload.uploadedAt);
  const download = await fetch(`${baseUrl}/api/uploads/${upload.id}/download`);
  assert.equal(await download.text(), "shared note");

  const recordPath = path.join(storageRoot, "records", `${upload.id}.json`);
  const record = JSON.parse(await fs.readFile(recordPath, "utf8"));
  record.expiresAt = Date.now() - 1;
  await fs.writeFile(recordPath, JSON.stringify(record));

  assert.deepEqual(await (await fetch(`${baseUrl}/api/uploads`)).json(), []);
  await assert.rejects(fs.stat(path.join(storageRoot, "uploads", upload.id)), { code: "ENOENT" });
});
