/* FF Sales Cockpit — shared live dashboard server
 * Node 18+ (global fetch). Express + Google OAuth (domain-restricted) + GHL proxy + daily snapshot.
 * See README.md for deployment on Railway.
 */
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');

const {
  PORT = 8080,
  GHL_TOKEN,                                   // GHL Private Integration token (Bearer)
  GHL_LOCATION_ID = '24V4wTKklvtrl8WLZviY',
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  SESSION_SECRET = 'change-me',
  ALLOWED_DOMAIN = 'fortune-family.com',       // only Google accounts of this domain may log in
  ALLOWED_EMAILS = '',                          // optional comma-separated allow-list (in addition to domain)
  BASE_URL,                                     // e.g. https://cockpit.up.railway.app  (no trailing slash)
  DATA_DIR = path.join(__dirname, 'data'),      // mount a Railway Volume here for persistence
  SNAPSHOT_HOUR = '6',                          // local server hour for the daily snapshot
} = process.env;

const GHL_BASE = 'https://services.leadconnectorhq.com';
const SNAP_FILE = path.join(DATA_DIR, 'snapshots.json');

// ---------- GHL API versions differ per family ----------
const V_CAL = '2021-04-15';   // calendars
const V_OPP = '2021-07-28';   // opportunities
const V_CON = '2021-07-28';   // contacts

function ghlHeaders(version) {
  return { Authorization: `Bearer ${GHL_TOKEN}`, Version: version, Accept: 'application/json' };
}
async function ghlGet(pathname, version) {
  const r = await fetch(GHL_BASE + pathname, { headers: ghlHeaders(version) });
  if (!r.ok) throw new Error(`GHL ${r.status} ${pathname} :: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
async function ghlPost(pathname, version, body) {
  const r = await fetch(GHL_BASE + pathname, {
    method: 'POST',
    headers: { ...ghlHeaders(version), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`GHL ${r.status} ${pathname} :: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

// ---------- snapshot store (daily cumulative contact count) ----------
function readSnaps() {
  try { return JSON.parse(fs.readFileSync(SNAP_FILE, 'utf8')); } catch { return {}; }
}
function writeSnaps(obj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SNAP_FILE, JSON.stringify(obj, null, 2));
}
async function contactsTotal() {
  // POST /contacts/search returns { contacts:[...], total }
  const j = await ghlPost('/contacts/search', V_CON, { locationId: GHL_LOCATION_ID, pageLimit: 1 });
  return j.total ?? j.meta?.total ?? (Array.isArray(j.contacts) ? j.contacts.length : 0);
}
async function recordDailySnapshot() {
  try {
    const total = await contactsTotal();
    if (!total) return;
    const m = readSnaps();
    const today = new Date().toISOString().slice(0, 10);
    m[today] = total;
    // prune > 200 days
    const cut = Date.now() - 200 * 86400000;
    for (const d of Object.keys(m)) if (new Date(d).getTime() < cut) delete m[d];
    writeSnaps(m);
    console.log(`[snapshot] ${today} = ${total}`);
  } catch (e) { console.error('[snapshot] failed:', e.message); }
}

// ---------- app ----------
const app = express();
app.use(cookieParser());

function signSession(email) { return jwt.sign({ email }, SESSION_SECRET, { expiresIn: '12h' }); }
function requireAuth(req, res, next) {
  const t = req.cookies.ff_session;
  if (t) { try { req.user = jwt.verify(t, SESSION_SECRET); return next(); } catch {} }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'auth required' });
  return res.redirect('/auth/login');
}

// ---- Google OAuth (Authorization Code flow) ----
app.get('/auth/login', (req, res) => {
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.searchParams.set('client_id', GOOGLE_CLIENT_ID);
  u.searchParams.set('redirect_uri', `${BASE_URL}/auth/callback`);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'openid email profile');
  u.searchParams.set('hd', ALLOWED_DOMAIN);           // hint: restrict to workspace domain
  u.searchParams.set('prompt', 'select_account');
  res.redirect(u.toString());
});

app.get('/auth/callback', async (req, res) => {
  try {
    const { code } = req.query;
    if (!code) return res.redirect('/auth/login');
    const tok = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: `${BASE_URL}/auth/callback`, grant_type: 'authorization_code',
      }),
    }).then(r => r.json());
    if (!tok.id_token) return res.status(401).send('Login fehlgeschlagen.');
    const claims = JSON.parse(Buffer.from(tok.id_token.split('.')[1], 'base64').toString());
    const email = (claims.email || '').toLowerCase();
    const allowList = ALLOWED_EMAILS.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const domainOk = claims.email_verified && email.endsWith('@' + ALLOWED_DOMAIN.toLowerCase());
    const listOk = allowList.length ? allowList.includes(email) : true;
    if (!domainOk || !listOk) {
      return res.status(403).send(`Kein Zugriff für ${email}. Nur @${ALLOWED_DOMAIN}.`);
    }
    res.cookie('ff_session', signSession(email), {
      httpOnly: true, secure: true, sameSite: 'lax', maxAge: 12 * 3600 * 1000,
    });
    res.redirect('/');
  } catch (e) { console.error(e); res.status(500).send('Auth-Fehler.'); }
});

app.get('/auth/logout', (req, res) => { res.clearCookie('ff_session'); res.redirect('/auth/login'); });

// ---- GHL proxy (auth-protected) ----
app.get('/api/calendar-events', requireAuth, async (req, res) => {
  try {
    const { groupId, startTime, endTime, calendarId, userId } = req.query;
    const toMs = v => (/^\d+$/.test(String(v)) ? v : String(new Date(v).getTime()));
    const q = new URLSearchParams({ locationId: GHL_LOCATION_ID, startTime: toMs(startTime), endTime: toMs(endTime) });
    if (groupId) q.set('groupId', groupId);
    if (calendarId) q.set('calendarId', calendarId);
    if (userId) q.set('userId', userId);
    const j = await ghlGet('/calendars/events?' + q.toString(), V_CAL);
    res.json({ events: j.events || [] });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.get('/api/opportunities', requireAuth, async (req, res) => {
  try {
    const { pipelineId, pipelineStageId, status = 'all', limit = '100' } = req.query;
    const q = new URLSearchParams({ location_id: GHL_LOCATION_ID, status, limit });
    if (pipelineId) q.set('pipeline_id', pipelineId);
    if (pipelineStageId) q.set('pipeline_stage_id', pipelineStageId);
    const j = await ghlGet('/opportunities/search?' + q.toString(), V_OPP);
    res.json({ opportunities: j.opportunities || [], meta: j.meta || { total: 0 } });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.get('/api/contacts-total', requireAuth, async (req, res) => {
  try {
    const j = await ghlPost('/contacts/search', V_CON, { locationId: GHL_LOCATION_ID, pageLimit: 100 });
    res.json({ contacts: j.contacts || [], total: j.total ?? j.meta?.total ?? 0 });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.get('/api/snapshots', requireAuth, (req, res) => res.json(readSnaps()));

// exact lead history: paginate contacts by dateAdded (newest first) -> daily histogram
app.get('/api/leads-history', requireAuth, async (req, res) => {
  try {
    const days = Math.min(parseInt(req.query.days || '95', 10), 200);
    const cutoff = Date.now() - days * 86400000;
    const hist = {}; let after = null, scanned = 0, complete = false;
    for (let page = 0; page < 60; page++) {            // hard cap = 6000 contacts
      const body = { locationId: GHL_LOCATION_ID, pageLimit: 100, sort: [{ field: 'dateAdded', direction: 'desc' }] };
      if (after) body.searchAfter = after;
      const j = await ghlPost('/contacts/search', V_CON, body);
      const cs = j.contacts || [];
      if (!cs.length) { complete = true; break; }
      let passed = false;
      for (const c of cs) {
        const t = new Date(c.dateAdded).getTime();
        if (t < cutoff) { passed = true; continue; }
        const day = new Date(c.dateAdded).toISOString().slice(0, 10);
        hist[day] = (hist[day] || 0) + 1;
      }
      scanned += cs.length;
      after = cs[cs.length - 1].searchAfter;
      if (passed || !after) { complete = true; break; }
    }
    res.json({ histogram: hist, complete, scanned });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// ---- static dashboard (auth-protected, serves public/index.html) ----
app.use('/', requireAuth, express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  console.log(`FF Cockpit on :${PORT}  (location ${GHL_LOCATION_ID})`);
  if (!GHL_TOKEN) console.warn('!! GHL_TOKEN missing');
  if (!GOOGLE_CLIENT_ID || !BASE_URL) console.warn('!! Google OAuth not fully configured');
  // snapshot on boot (so history starts immediately) + daily at SNAPSHOT_HOUR
  recordDailySnapshot();
  cron.schedule(`0 ${SNAPSHOT_HOUR} * * *`, recordDailySnapshot);
});
