# Hero Craft — Telegram Mini App on Railway

```
herocraft-server/
  server.js            static server (no deps), /healthz
  package.json
  public/
    index.html         the PixiJS player (pixi_layered_player.html)
    assets/
      male/            Unity export, body type Male   (manifest.json, base/, items/)
      female/          Unity export, body type Female
```

## 1. Put the export in place
Unity: `Tools/CC2D/Export Layers for PixiJS`, leave **Export BOTH genders** ticked, output folder `PixiExport`.
Copy `<project>/PixiExport/male` and `.../female` into `public/assets/`.

Check locally:
```bash
node server.js          # http://localhost:3000
```
Developer panel: `http://localhost:3000/?dev=1`

## 2. Deploy to Railway
1. Push this folder to a GitHub repo.
2. Railway -> New Project -> Deploy from GitHub repo. Nixpacks detects `package.json` and runs `npm start`.
3. Settings -> Networking -> Generate Domain (HTTPS is required by Telegram).
4. Health check path: `/healthz`.

## 3. Database + Telegram bot
1. Railway -> **New -> Database -> PostgreSQL**. Railway adds `DATABASE_URL` to the service (link it if needed). Without it the server runs on an embedded dev DB (data is lost on restart).
2. @BotFather -> `/newbot` -> copy the **token** (never commit it).
3. Service **Variables**: `BOT_TOKEN` = token, optional `TOKEN_SECRET` = long random string (signs arena opponent tokens).
   **Never set `DEV_AUTH` on Railway.**
4. Redeploy. The server migrates the DB, sets the bot webhook, menu button and `/start`.
5. Login: the Mini App sends `initData`; the server verifies the HMAC. All game state (hero, items, money, battles) lives in PostgreSQL.

Local: `npm install && DEV_AUTH=1 npm start`, open `http://localhost:3000/?du=1` (any numeric id). Tests: `npm test`.
See `docs/ARCHITECTURE.md`.

## Size tips (mobile WebView)
* frame 256x256 is plenty on phones; 512x512 only if you need big close-ups
* limit "Items per slot" to what the game really has
* sheets are cached 24 h; if you re-export, rename `assets` -> `assets2` and use `?src=assets2`
