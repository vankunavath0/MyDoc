# MyDoc

MyDoc stores new Documents, Applications, and GovExam Tracker exam PDFs in private MEGA folders. MongoDB stores exam records and file metadata; MEGA stores uploaded file bytes. File access goes through authenticated MyDoc API routes, without public MEGA share links.

## Local setup

1. From the repository root, install the frontend and configure its API endpoint:

   ```powershell
   npm install
   Copy-Item .env.example .env
   ```

   The root `.env.example` points Vite to `http://localhost:5000`. This file contains only a backend URL, not credentials.

2. Configure the backend:

   ```powershell
   cd server
   npm install
   Copy-Item .env.example .env
   ```

   Set `MONGODB_URI`, `AUTH_PASSWORD`, `MEGA_EMAIL`, and `MEGA_PASSWORD` in `server/.env`. The example Mongo URI is for a local MongoDB service; use a hosted MongoDB connection string for deployment. Keep both `.env` files out of version control. Use a rotated MEGA password if a previous one was shared in chat.

3. Start the API and frontend in separate terminals:

   ```powershell
   cd server
   npm start
   ```

   ```powershell
   npm run dev
   ```

4. Sign in and add an exam or upload documents from Documents or Applications. Calendar imports existing IndexedDB exam records and PDFs to the API and MEGA on its first successful connection, then removes the migrated local copy. Upload size defaults to `20mb`; `MEGA_TIMEOUT_MS` defaults to `180000`.

## Environment variables

Backend settings belong in `server/.env` or the backend deployment's secret settings:

- `MONGODB_URI`: MongoDB connection URI.
- `AUTH_PASSWORD`: MyDoc workspace password.
- `MEGA_EMAIL`, `MEGA_PASSWORD`: MEGA account credentials. Keep these server-side only.
- `MEGA_STORAGE_FOLDER`: top-level MEGA folder (default `MyDoc`).
- `MAX_FILE_SIZE`: per-file upload limit (default `20mb`).
- `MEGA_TIMEOUT_MS`: cloud operation timeout in milliseconds (default `180000`).
- `PORT`: backend port (default `5000`).
- `CORS_ORIGINS`: comma-separated frontend origins. The example allows local Vite and the current deployed frontend.
- `NODE_ENV`: use `development` locally and `production` in deployment so secure session cookies are enabled.

Frontend `VITE_API_URL` belongs in the repository root `.env`. Set it to `http://localhost:5000` for local development or to the deployed API base URL for a deployed frontend. Vite variables are public, so never put credentials in them.

After sign-in, the workspace header shows live MongoDB and MEGA connection states. `GET /health` checks that the backend can establish a MEGA session and reports `uploadsReady`; file upload routes repeat the connection check before accepting the file. Set `MAX_FILE_SIZE` with a unit such as `20mb` because a bare number is interpreted as bytes.

Cloudinary variables in `server/.env.example` are optional and retained only to delete or read legacy Cloudinary files. New uploads go to MEGA.

## Checks

```powershell
npm --prefix server test
npm run lint
npm run build
```

For a live file check, upload a PDF, preview and download it, restart the backend, verify it still downloads, then delete it. Also try a DOCX or image, a multi-file Documents upload, a disallowed extension, and an oversized file.
