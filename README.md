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

## 3. Telegram bot (login + menu button)
1. @BotFather -> `/newbot` -> copy the **token** (never commit it).
2. Railway -> your service -> **Variables**:
   * `BOT_TOKEN` = the token from BotFather
   * `DATA_DIR` = `/data` (optional but recommended: add a **Volume** mounted at `/data`, otherwise heroes are lost on redeploy)
3. Redeploy. On start the server by itself:
   * sets the bot **webhook** (`/tg/<secret>`), the **menu button "Играть"** and the `/start` command
   * `/start` answers with a "⚔️ Играть" button that opens the Mini App
4. Login: the Mini App sends Telegram `initData` to `/api/auth`; the server verifies the HMAC signature with `BOT_TOKEN`.
   The hero is stored per Telegram user id (`/api/hero`), so the same account gets the same hero on every device.
   Without `BOT_TOKEN` the game still opens in a normal browser (hero stays in localStorage).

## Size tips (mobile WebView)
* frame 256x256 is plenty on phones; 512x512 only if you need big close-ups
* limit "Items per slot" to what the game really has
* sheets are cached 24 h; if you re-export, rename `assets` -> `assets2` and use `?src=assets2`
