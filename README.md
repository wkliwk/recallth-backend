# Recallth Backend

Express 5 + TypeScript + MongoDB API for the Recallth health advisor app.

📚 **Product docs & architecture:** [github.com/wkliwk/recallth-docs](https://github.com/wkliwk/recallth-docs)

## Local Development

```bash
# Install dependencies
npm install

# Copy env template and fill in values
cp .env.example .env

# Start dev server (hot reload)
npm run dev
```

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start dev server with ts-node-dev (hot reload) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run compiled JS from `dist/index.js` |
| `npm run typecheck` | Run tsc --noEmit (no output files) |

## Deployment (Fly.io)

### One-time setup

1. Install Fly CLI: `curl -L https://fly.io/install.sh | sh`
2. Login: `fly auth login`
3. Create app: `fly apps create recallth-backend`
4. Set secrets (do this once):
   ```
   fly secrets set MONGODB_URI="your-atlas-connection-string"
   fly secrets set JWT_SECRET="your-jwt-secret-min-32-chars"
   fly secrets set GOOGLE_GEMINI_API_KEY="your-gemini-api-key"
   fly secrets set GOOGLE_CLIENT_ID="your-client-id.apps.googleusercontent.com"
   ```
   Get a free Gemini API key at: aistudio.google.com → Get API Key (free tier: 15 RPM, 1M tokens/day)
5. Deploy: `fly deploy`

### MongoDB

Use MongoDB Atlas free tier (M0 cluster at cloud.mongodb.com). Set the connection string as MONGODB_URI secret above.

### Health Check

The `/health` endpoint is used as Fly.io's health check target. It must return HTTP 200 for the deployment to be considered healthy.

```
GET /health → 200 OK
```

### Get your backend URL

After deploy: `fly status` → the URL is `https://recallth-backend.fly.dev`

### Re-deploy after code changes

```
fly deploy
```

### CORS, headers and body limits

`src/middleware/security.ts`:

- **CORS allow-list.** Allowed origins = `https://recallth.app`, `https://www.recallth.app`, `https://recallth-web.vercel.app`,
  `https://recallth.vercel.app`, `FRONTEND_URL` (if set) and every entry of `CORS_ORIGINS` (comma separated, exact
  origins, e.g. a Vercel preview URL). `http://localhost:*` / `127.0.0.1` are allowed only when `NODE_ENV` is not
  `production`. Requests without an `Origin` header (the native mobile app, curl) are always served. Other origins get no
  `Access-Control-Allow-Origin` header.
- **helmet** default headers (cross-origin resource policy relaxed to `cross-origin` so `/img/image-proxy` works in `<img>`); `X-Powered-By` is removed.
- **JSON body limit** `JSON_BODY_LIMIT` (default `1mb`). Only authenticated `POST`s to `/cabinet/scan`, `/cabinet/identify`,
  `/cabinet/product-image`, `/chat` and `/nutrition/ocr` (base64 images) use `JSON_IMAGE_BODY_LIMIT` (default `10mb`).
- **Errors.** The error is logged server-side (redacted per #332); clients get `Internal Server Error` for 5xx and the real message only for
  explicit operational 4xx errors.

## CI

GitHub Actions runs on every push to `main` and on pull requests:
- `npx tsc --noEmit` — fails the build on any TypeScript error
- `npm test` — runs the test suite

Add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` to GitHub Actions secrets to enable Telegram notifications on CI pass/fail.
