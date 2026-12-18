# Temporary File Storage

A public file and text sharing site built with JavaScript. Files are visible and downloadable to anyone who can access the site, and uploads expire 48 hours after creation. The browser that made an upload keeps a private deletion token so only that browser can delete it.

Uploads are stored on disk. For Railway, attach a persistent Volume to the service at `/data`; without a volume, uploads may be lost when the service restarts or is redeployed.

## Run locally

Requires Node.js 20 or later.

```sh
npm install
npm start
```

Open `http://localhost:3000`.

## Deploy on Railway

1. Push this repository to GitHub and create a Railway project from that GitHub repository.
2. Add a Railway Volume to the service and set its mount path to `/data`.
3. Deploy. Railway uses `npm start` and `/api/health` from `railway.json`.
4. Optionally set `MAX_UPLOAD_BYTES` to a different file size limit. The default is 2 GiB. Railway, the service plan, and available volume space may impose additional limits.

Text entries are limited to 10 MB. Expired uploads are removed by a periodic cleanup task and when the public listing is requested.

**Public access warning:** Anyone who can reach the deployed site can see and download uploads. Do not upload sensitive or private data. Deletion tokens are returned only to the uploading browser and are not included in the public listing.

Run the API tests with `npm test`.
