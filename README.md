# Hotel Front Desk

A simple front-desk website for a 20-room boutique hotel. Reception sees every room, its status colour and the guest's name on one screen, and can check guests in and out in one or two clicks.

**Stack:** Node.js 22 + Express, SQLite (built into Node, no database server to install), plain HTML/CSS/JS frontend (no build step). Live updates between screens use Server-Sent Events.

## Features

- **Homepage with all 20 rooms** (rooms 1–18, then Superior Suite and Family Suite) as colour-coded cards showing room number, status, guest name, check-in date, check-out date and time.
  - 🔴 Red: Occupied · 🟢 Green: Available · 🔵 Blue: Cleaning · ⚪ Grey: Maintenance
- **Dashboard boxes**: total rooms, occupied, available, cleaning/maintenance. Click a box to show only those rooms.
- **Today's check-in** (expected arrivals, with a one-click Check in button) and **Today's check-out** (guests due to leave, with check-out time and a Check out button). Late arrivals and overdue departures are highlighted.
- **Room details** (click any card): add a guest and check in now, or save a reservation for later; edit guest details; change room; check out; mark as clean; set or finish maintenance; see the room's history.
- **Automatic status changes**: check-in → red; check-out → blue; "Mark as clean" → green; maintenance → grey; maintenance done → green (or blue if it still needs cleaning). Changing an in-house guest's room sends the old room to cleaning.
- **Safety rules**: no double-booking (overlapping dates are refused), no check-in to a room that is not clean, no maintenance on an occupied room.
- **Staff accounts**: the admin creates Admin or Reception accounts, can reset passwords, change roles and disable accounts.
- **History**: every check-in, check-out, room change, guest edit, status change and account change is saved with the staff member who did it and the time.
- **Live updates**: when one desk changes a room, every other open screen updates within a second.
- **Responsive**: works on desktop, tablet and phone.

## Run it

Requires Node.js 22.13 or newer.

```bash
npm install
cp .env.example .env        # then edit ADMIN_PASSWORD and HOTEL_TZ
npm start
```

Open http://localhost:3000 and sign in with the admin username and password from `.env` (if you skip `.env`, it is `admin` / `admin123`, so change it right away from the Staff page).

Want to see it with sample guests first? Run `npm run seed-demo` on an empty database before `npm start`.

## Settings (`.env`)

| Variable | Meaning | Default |
|---|---|---|
| `PORT` | Web port | `3000` |
| `HOTEL_TZ` | Hotel time zone (decides what "today" is), e.g. `Africa/Cairo`, `Europe/London` | server's time zone |
| `DATABASE_FILE` | SQLite file path | `./data/hotel.db` |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | First admin account, created only on an empty database | `admin` / `admin123` |
| `NODE_ENV` | Set `production` when served over HTTPS | `development` |
| `TRUST_PROXY` | Set `1` behind nginx/Caddy/a hosting platform | `0` |

## Tests

```bash
npm test
```

Covers login, permissions, the full check-in → check-out → cleaning → available cycle, reservations and today's lists, room changes, maintenance rules, double-booking protection, and the history log.

## Deploy

**Docker (any server or NAS):**

```bash
docker build -t hotel-desk .
docker run -d --name hotel-desk -p 3000:3000 -v hotel-data:/app/data \
  -e HOTEL_TZ=Africa/Cairo -e ADMIN_PASSWORD='a-strong-password' hotel-desk
```

**Hosting platform** (Render, Railway, Fly.io): deploy the Dockerfile and attach a persistent disk mounted at `/app/data`, so the database survives restarts. Set `NODE_ENV=production`, `TRUST_PROXY=1`, `HOTEL_TZ` and `ADMIN_PASSWORD`.

**On a front-desk PC only:** `npm start` and open http://localhost:3000. Other devices on the hotel Wi-Fi can use `http://<that-pc's-IP>:3000`.

Always serve it over HTTPS if it is reachable from the internet.

**Backups:** everything is in one file, `data/hotel.db`. Copy it somewhere safe daily.

## Project layout

```
src/db.js         schema + seed (20 rooms, first admin)
src/services.js   all business rules (check-in/out, room moves, status, staff, history)
src/app.js        HTTP API, sign-in sessions, live updates
src/server.js     entry point
public/           the website (index.html, app.css, app.js)
scripts/seed-demo.js  sample guests for trying it out
test/             automated tests
```

## API (for reference)

All endpoints need a signed-in session except login and health.

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/auth/login`, `/api/auth/logout` | Sign in / out |
| GET | `/api/board` | Summary, all rooms, today's check-ins and check-outs |
| GET | `/api/rooms/:id` | Room detail, open stays, recent history |
| POST | `/api/rooms/:id/status` | `{action: mark_clean \| needs_cleaning \| start_maintenance \| end_maintenance}` |
| POST | `/api/stays` | Add guest (`checkInNow: true`) or reservation |
| PATCH | `/api/stays/:id` | Edit guest details / dates |
| POST | `/api/stays/:id/check-in` \| `check-out` \| `cancel` \| `move` | Guest actions |
| GET | `/api/history` | Transaction log (`roomId`, `limit`, `offset`) |
| GET/POST/PATCH | `/api/users` | Staff accounts (admin only) |
| GET | `/api/events` | Live update stream |

## Website on GitHub Pages (shared database)

`index.html` at the repository root is the live site. It talks to a Supabase database, so every employee can sign in from any computer, tablet or phone and see the same rooms. Screens refresh within a few seconds when anything changes.

- Database setup is in `supabase/schema.sql`. All rules (permissions, room status changes, double-booking checks, history) run inside the database, and the tables can't be read directly with the public key.
- First sign-in: `admin` / `admin123`. Change it right away with **My password**.
- The Supabase URL and publishable key are at the top of `standalone/supabase-backend.js`.

## Reservations, amounts and payments

- **Check-in list → + Add expected guest**: add a guest for any date with the reservation amount in USD. The room can be picked now or left as "Assign at check-in".
- **Check in** (from the Check-in list, Today's check-in, or a room): pick the room, see the total in USD, and record what was paid. Add as many payment lines as needed in USD, EUR, EGP, GBP, Card or Other.
- More payments can be added later from the room window. Every payment is saved in the history with the employee's name.

## Import from Booking.com

On the Check-in list, **Import from Booking.com** reads the reservations file downloaded from the Booking.com extranet (Reservations → Download, as Excel or CSV). It shows a preview and then adds each guest as an expected arrival with their booking number, dates, price and notes. The room is assigned at check-in. Cancelled and no-show bookings are skipped, and so are bookings already imported (matched by booking number), so the same file can be imported again safely. Prices in other currencies are saved as the number, with the original price kept in the notes.

The Excel reader (`vendor/xlsx.full.min.js`, SheetJS, Apache-2.0) loads only when an Excel file is chosen.

## No-shows

- From **23:55 hotel time** on the check-in date (and after it), a **No show** button appears next to **Check in** (Check-in list and Today's check-in).
- At **23:59 hotel time**, every guest still waiting is marked as a no-show automatically and moves to the **No-Show** page, so the day's check-in list is cleared. On the live site this runs in the database every minute (`pg_cron` job `pms-no-shows`), even when no one has the site open; the Node server does the same with a timer.
- The **No-Show** page shows one day at a time (arrows or date picker, like the Check-in list; it opens on today if anyone was marked today, otherwise yesterday) with each no-show's amount, room, booking number and who marked it (or *Automatic*). **Restore** puts a guest back on today's check-in list if they turn up late and their stay has not ended; a restored reservation shows the No show button at any time, so it can be marked again if needed.
- Hotel time zone: `Africa/Cairo` (column `pms.meta.tz` on Supabase, `HOTEL_TZ` for the Node server).

## Single-file offline version

`standalone/Index.html` (older version without payments and room assignment) is the whole site in one file with data kept in that browser only (use **Staff → Download backup** regularly). Use it on a single front-desk computer with no internet.

To rebuild both files after changing `public/`: `python3 scripts/build_standalone.py`

## Staff accounts and permissions

The admin adds employees on the **Staff** page and can change their name, job title, username, password and role, disable them, or remove them. Removed staff stay visible in the history. For each Reception account the admin picks what they can do: check in, check out, edit guests or change rooms, housekeeping, maintenance, and view history.
