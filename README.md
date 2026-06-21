# FF Sales Cockpit — geteiltes Live-Dashboard

Ein kleines Node/Express-Tool, das das Sales-Cockpit als **echte, geteilte Web-App** bereitstellt:
Daten live aus GoHighLevel, **Login per Google** (nur `@fortune-family.com`), tägliche Lead-Snapshots zentral gespeichert. Läuft auf Railway.

## Was es tut
- Hält den GHL-Token **serverseitig** (nie im Browser) und proxyt die GHL-API.
- Schützt alles per Google-Login, beschränkt auf eure Domain.
- Schreibt **1× täglich** den Gesamt-Kontaktstand in eine Datei (`/data/snapshots.json`) → daraus exakte, deduplizierte 7/30/90-Tage-Lead-Zahlen, automatisch, ohne dass jemand etwas offen halten muss.
- Liefert das Dashboard-Frontend aus `public/index.html`.

## Architektur
```
Browser (Team) ── Google-Login ──> Railway-App ── GHL-Token ──> GHL API
                                        │
                                        └── /data/snapshots.json (Volume, tägl. Cron)
```

---

## Deploy auf Railway (einmalig, ~30 Min)

### 1. GHL Private Integration Token
GHL → **Settings → Private Integrations → New**. Scopes (read):
`opportunities.readonly`, `contacts.readonly`, `calendars.readonly`, `calendars/events.readonly`.
(Optional `users.readonly`, falls echte Nutzernamen statt Termin-Titel-Ableitung gewünscht.)
Token kopieren → später als `GHL_TOKEN`.

### 2. Google OAuth Client
[Google Cloud Console](https://console.cloud.google.com/) → APIs & Services → **Credentials** → *Create Credentials → OAuth client ID* → Typ **Web application**.
- **Authorized redirect URI:** `https://DEINE-RAILWAY-DOMAIN.up.railway.app/auth/callback`
  (die genaue Domain bekommst du in Schritt 3 — danach hier eintragen)
- Client ID + Secret kopieren → `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.

### 3. Railway-Service
- Neues Service aus diesem Ordner (Repo pushen oder `railway up`). Railway erkennt Node automatisch (`npm start`).
- **Volume** anlegen und unter `/data` mounten (Settings → Volumes) — sonst geht die Snapshot-Historie bei jedem Deploy verloren.
- Unter **Variables** die Werte aus `.env.example` setzen:
  - `GHL_TOKEN`, `GHL_LOCATION_ID`
  - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ALLOWED_DOMAIN=fortune-family.com`
  - `BASE_URL` = die öffentliche Railway-Domain (ohne `/` am Ende)
  - `SESSION_SECRET` = `openssl rand -hex 32`
  - `DATA_DIR=/data`
- Die `BASE_URL`-Domain in Schritt 2 als Redirect-URI hinterlegen (falls noch nicht).

### 4. Fertig
`https://DEINE-RAILWAY-DOMAIN.up.railway.app` aufrufen → Google-Login → Cockpit. Link ans Team geben — jede meldet sich mit ihrem FF-Google-Account an.

---

## Lokal testen
```bash
cp .env.example .env   # ausfüllen; BASE_URL=http://localhost:8080
npm install
npm start
```
Für lokalen Google-Login zusätzlich `http://localhost:8080/auth/callback` als Redirect-URI im Google-Client erlauben.

---

## Wichtig / ehrlich
- **Endpoint-Versionen prüfen:** GHL nutzt pro API-Familie unterschiedliche `Version`-Header (in `server.js`: Kalender `2021-04-15`, Opportunities/Kontakte `2021-07-28`). Falls ein Endpoint 4xx wirft, steht die GHL-Fehlermeldung im Railway-Log — dort die Version/Pfad angleichen. Das ist der einzige Punkt, der beim ersten Deploy evtl. nachjustiert werden muss.
- **Leads sind ab dem ersten Aufruf exakt.** Der Server zieht via `/api/leads-history` alle Kontakte der letzten ~95 Tage (paginiert nach `dateAdded`) und liefert ein Tages-Histogramm — daraus sind 7/30/90-Tage und alle Periodenblöcke sofort punktgenau, ohne Wartezeit. Der tägliche Snapshot läuft weiter als Backup/Langzeitreihe.
- **Abschlüsse** = Zugehörigkeit zu den Bezahl-/Zusage-Stages (Status „won" wird im CRM nicht gepflegt). Stage-IDs stehen oben in `public/index.html` (`CLOSE_STAGES`) — dort anpassen, wenn sich Pipelines ändern.
- **Cashflow** (60K/Woche) ist nur als Ø-Ticket-Schätzung drin; echte Beträge bräuchten die Zahlungs-/Rechnungs-Endpoints.
