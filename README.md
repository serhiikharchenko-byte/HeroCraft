# Hero Craft — Telegram Mini App on Railway

```
server.js              HTTP server, Telegram webhook, /healthz
src/                   game logic (api, combat, afk, items, perks, market...), content/*.json = bosses, items, economy
public/
  index.html           the whole client (PixiJS v7) - Russian/English UI
  i18n.js              RU/EN dictionary: Russian string = key; language from localStorage `hc_lang` or the Telegram/browser locale
  rig.js, rigmanifest.js   skeleton (cc2d-rig) player
  assets/male|female/rig/  Unity export (rig.json, atlas, packed tracks)
unity/Assets/Editor/CC2DRigExporter.cs   the exporter
tools/                 rig validation / packing helpers (used by tests)
```

## 1. Put the export in place
Unity: run the **CC2D rig exporter** (`CC2DRigExporter.cs`, see `docs/RIG_FORMAT.md`) for both genders and copy the
`.../male/rig` and `.../female/rig` folders into `public/assets/<gender>/`. Check: `node tools/validate-rig.js public/assets/male/rig`.

Run locally:
```bash
npm install && DEV_AUTH=1 npm start      # http://localhost:3000/?du=1  (any numeric id; DEV_AUTH is for local tests only)
npm test
```
Game modes: boss fights, arena (PvP), AFK income, and the **tunnel dungeon** (`src/dungeon.js`, `src/content/dungeon.json`): a run of floors with carried-over HP, loot banked on the server and paid once when the run ends.

**Paint:** rare *paint parts* drop while collecting AFK income; 100 parts craft 1 paint (`POST /api/paint/craft`). Recolouring an item burns 1 paint, and the paints on the item (max 3) boost all its stats by +3% / +7% / +11% (`economy.json` → `paint`).

**Item stats:** main stats roll randomly inside the range of the item family × grade; the grade also sets how many *bonus stats* an item gets (`grades.json` → `bonus.count`, ranges per stat in `bonus.ranges`; pool: crit, dodge, vamp, critdmg). Every item shows its own БМ and a green ▲ when it beats what you wear.

**Enemy lines:** bosses and dungeon enemies have their own phrases (`lines` in `bosses.json` / `dungeon.json`: intro, hit, low, win, die) shown as speech bubbles in battles.

**Dungeon events:** after a cleared floor a chest (bonus coins, sometimes an item or a consumable) or a healing spring may appear on the path.

**Dungeon consumables:** potion (heal), rage / ward (attack / defense boost for the next 2 fights) are stackable inventory materials (`economy.currencies`), dropped by floors, chests and the boss (`dungeon.json` → `consumables`); new heroes start with 2 potions. They are used between fights from quick slots (`POST /api/dungeon/use`, limit per run).

Language: the RU|EN chip on the home screen switches the UI (the choice is stored in the browser). To add a string, write it in Russian
in the code and add its English text to `EN` in `public/i18n.js`; unknown strings fall back to Russian and are listed in `I18n.missing`.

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
* rigs are small (bones + packed tracks); keep atlas textures at the exporter's default size
* static files are cached; after re-exporting a rig, bump the query string used to load it or hard-reload

### Weapon styles (classes.json `style`)
- **Duelist (two swords):** 2 blows per turn at 60% damage each; every blow rolls its own damage and crit, and armor is subtracted from each blow, so it shines against light armor.
- **Guardian (sword + shield):** block chance = 12% + 0.12 × defense (cap 45%); a block cuts the blow by 55% and triggers a counter-blow (40% attack).
- **Berserker (two-hander):** ignores 40% of enemy armor, +25% crit damage, but acts later (speed ×0.85 for turn order).

### Active grades
`grades.json` → `active` lists the grades in the game now: **NG** (first minutes), **D** and **C** (first weeks). B/A/S stay defined as future content: they never drop, are stripped from drop tables and reward items (clamped to the top active grade) and are hidden from client grade lists. Add a grade to `active` to launch it.

### Progression targets (balance)
Full gear set adds flat power: NG ≈ +64 (≈ 6 levels), D ≈ +129 (≈ 12 levels), C ≈ +232 (≈ 22 levels); a level is ≈ 10 power. Intended path: NG kit for the first minutes (boss 1–2), D by week 1 (skeleton / dark mage), C by weeks 2–3 (fire giant, dungeon boss). Grade multipliers: D ×1.8, C ×3.2; C rolls 2 bonus stats. Bosses and dungeon floors are tuned to that ladder (dungeon: NG ≈ floor 6, D ≈ floor 9, C clears the boss).

### Character creation wizard
Four steps with a progress bar: **1 Hero** (pick screen: gender + class) → **2 Look** (skin / face incl. eye and brow colours / hair, with a camera zoom on the face) → **3 Build** (four presets – slim, average, athletic, stocky – plus a collapsible "fine tuning" with the per-segment sliders) → **4 Name** (class summary card, nickname with a random-name button and live availability check, "To battle!"). The nickname is asked only at the end. The unfinished look is kept in `localStorage` (`hc_draft`) and restored on the next launch; it is cleared when the hero is created or reset.

### Hero pick screen
New players first see a cartoon "Choose your hero" screen: three class cards (portrait rendered from the real rig with the class' starter weapon, bar ratings for damage / armor / health from `classes.json` → `rating`, 1–6 segments) and a START button; then the looks editor (gender, skin, face, hair, nickname). "← Change class" returns to the cards.

### Chat
One global room (`GET /api/chat?after=<id>`, `POST /api/chat`). The server keeps the last 500 messages (`chat_messages`), accepts text only from players with a created hero, strips control characters, limits a message to 200 characters, rejects links / `@mentions` / obscenity (same stop-lists as nicknames) and rate limits each player (2 s cooldown, 15 messages per minute, no identical message within 30 s). The client polls every 3 s while the chat is open and every 12 s on the home screen for the unread badge on the side-menu button.

## Profile screen

The «Профиль» tab (bottom bar) holds language (RU/EN), sound, battle speed and a support button. The button opens the link from the `SUPPORT_URL` environment variable (for example `https://t.me/your_support_bot`); without it the button says that support is coming soon.
