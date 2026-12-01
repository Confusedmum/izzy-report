require('dotenv').config();
const https   = require('https');
const ExcelJS = require('exceljs');
const express = require('express');
const session = require('express-session');
const { google } = require('googleapis');
const path = require('path');
const PDFDocument = require('pdfkit');
const sharp = require('sharp');

const app = express();
const PORT = process.env.PORT || 3000;
const FOLDER_NAME = 'Izzy Report Tool';
const TIMEOUT_MS = 30_000;

// ─── OAuth client ──────────────────────────────────────────────────────────────
// oauthClient is used only for the /auth/login + /auth/callback flows.
// Token refresh for Drive API calls is handled by _refreshTokenHttps() below,
// which uses Node's built-in https module (HTTP/1.1) to avoid the Undici
// HTTP/2 "Premature close" issue with oauth2.googleapis.com on Render.
function makeOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}

const oauthClient = makeOAuthClient();
let googleReady = false;

if (process.env.GOOGLE_REFRESH_TOKEN) {
  const rt = process.env.GOOGLE_REFRESH_TOKEN.trim();
  if (rt !== process.env.GOOGLE_REFRESH_TOKEN) {
    console.warn('⚠ GOOGLE_REFRESH_TOKEN has leading/trailing whitespace — trimming automatically');
    process.env.GOOGLE_REFRESH_TOKEN = rt;
  }
  oauthClient.setCredentials({ refresh_token: rt });
  googleReady = true;
}

// Token cache — populated by _refreshTokenHttps(), kept until 60 s before expiry.
let _cachedToken = null;
let _tokenExpiry = 0;

async function getToken() {
  if (_cachedToken && Date.now() < _tokenExpiry - 60_000) return _cachedToken;
  try {
    const data = await _refreshTokenHttps();
    _cachedToken = data.access_token;
    _tokenExpiry = Date.now() + (data.expires_in * 1000);
    console.log(`Access token refreshed (expires in ${data.expires_in}s)`);
    return _cachedToken;
  } catch (e) {
    if (e._oauthError === 'invalid_grant' || (e.message || '').includes('Token has been expired or revoked')) {
      googleReady = false;
      driveInitPromise = null;
      console.error('Refresh token is invalid — admin must reconnect at /auth/login');
      throw new Error('Google Drive authorization has expired. An admin must visit /auth/login to reconnect.');
    }
    throw e;
  }
}

// Call the token endpoint directly using Node's built-in https.request().
// This bypasses gaxios/Undici entirely, which is the root cause of the
// "Premature close" errors seen on Render with Node 18 native fetch.
function _refreshTokenHttps() {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams({
      client_id:     process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
      grant_type:    'refresh_token',
    }).toString();

    const req = https.request({
      hostname: 'oauth2.googleapis.com',
      path:     '/token',
      method:   'POST',
      headers:  {
        'Content-Type':   'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(raw); }
        catch { return reject(new Error(`Token endpoint returned non-JSON: ${raw.slice(0, 120)}`)); }
        if (parsed.error) {
          const err = new Error(parsed.error_description || parsed.error);
          err._oauthError = parsed.error;
          return reject(err);
        }
        resolve(parsed);
      });
    });
    req.setTimeout(30_000, () => req.destroy(new Error('Token request timed out after 30s')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// Drive fetch helper — uses fetch() with a timeout. On 401 clears the token
// cache and retries once so an expired token is transparently refreshed.
async function driveFetch(url, opts = {}, _retried = false) {
  const token = await getToken();
  const res = await fetch(url, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token}`,
      ...opts.headers,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (res.status === 401 && !_retried) {
    console.log('Drive API returned 401 — clearing token cache and retrying...');
    _cachedToken = null;
    _tokenExpiry = 0;
    return driveFetch(url, opts, true);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => res.status.toString());
    throw new Error(`Drive API ${res.status}: ${text}`);
  }
  return res;
}

async function driveFetchJson(url, opts = {}) {
  const res = await driveFetch(url, opts);
  return res.json();
}

// ─── Server-side Drive state ────────────────────────────────────────────────────
let driveFolderId    = null;
let driveStateFileId = null;
let driveAppState    = { reportedTxIds: {}, categoryPrefs: null, receipts: {} };
let driveInitPromise = null;

// ─── Receipt folder cache ─────────────────────────────────────────────────────
const RECEIPTS_FOLDER_NAME = 'Izzy Report Receipts';
let driveReceiptsFolderId = null;
const driveMonthFolderIds = {}; // { 'June 2026': 'folder-id', ... }

const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const MIME_EXT    = { 'image/jpeg':'.jpg','image/png':'.png','image/gif':'.gif','image/webp':'.webp','image/heic':'.heic','image/heif':'.heif','application/pdf':'.pdf' };
const DECLARATION_SUFFIX = ' MISSING RECEIPT';

function getMonthLabel(txDate) {
  if (!txDate || !/^\d{4}-\d{2}-\d{2}$/.test(txDate)) return 'Unknown';
  const [year, month] = txDate.split('-');
  return `${MONTH_NAMES[parseInt(month, 10) - 1]} ${year}`;
}

function formatReceiptFilename(payee, txDate, mime, suffix = '') {
  const clean = (payee || 'Unknown').replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim() || 'Unknown';
  let datePart = '';
  if (txDate && /^\d{4}-\d{2}-\d{2}$/.test(txDate)) {
    const [year, month, day] = txDate.split('-');
    datePart = `${day}${month}${year}`;
  }
  const ext = MIME_EXT[mime] || '';
  return datePart ? `${clean} ${datePart}${suffix}${ext}` : `${clean}${suffix}${ext}`;
}

async function getOrCreateReceiptsFolder() {
  if (driveReceiptsFolderId) return driveReceiptsFolderId;
  const q = encodeURIComponent(
    `name='${RECEIPTS_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const data = await driveFetchJson(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&orderBy=createdTime+asc`);
  if (data.files?.length > 0) {
    driveReceiptsFolderId = data.files[0].id;
    console.log('Found receipts folder:', driveReceiptsFolderId);
  } else {
    const created = await driveFetchJson('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: RECEIPTS_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    });
    driveReceiptsFolderId = created.id;
    console.log('Created receipts folder:', driveReceiptsFolderId);
  }
  return driveReceiptsFolderId;
}

async function getOrCreateMonthFolder(parentId, monthLabel) {
  if (driveMonthFolderIds[monthLabel]) return driveMonthFolderIds[monthLabel];
  const q = encodeURIComponent(
    `name='${monthLabel}' and '${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const data = await driveFetchJson(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&orderBy=createdTime+asc`);
  if (data.files?.length > 0) {
    driveMonthFolderIds[monthLabel] = data.files[0].id;
    console.log(`Found month folder "${monthLabel}":`, driveMonthFolderIds[monthLabel]);
  } else {
    const created = await driveFetchJson('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: monthLabel, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
    });
    driveMonthFolderIds[monthLabel] = created.id;
    console.log(`Created month folder "${monthLabel}":`, driveMonthFolderIds[monthLabel]);
  }
  return driveMonthFolderIds[monthLabel];
}

// ─── Revolut Excel file ────────────────────────────────────────────────────────
const REVOLUT_XLSX_NAME = 'Revolut Reimbursement 2026.xlsx';
let revolutXlsxId = null; // cached Drive file ID

// Find the xlsx in the receipts folder by name. Returns Drive file ID or null.
async function findRevolutXlsx() {
  if (revolutXlsxId) return revolutXlsxId;
  const receiptsFolderId = await getOrCreateReceiptsFolder();
  const q = encodeURIComponent(
    `name='${REVOLUT_XLSX_NAME}' and '${receiptsFolderId}' in parents and trashed=false`
  );
  const data = await driveFetchJson(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`
  );
  if (data.files?.length > 0) {
    revolutXlsxId = data.files[0].id;
    console.log('Found Revolut xlsx:', revolutXlsxId);
  }
  return revolutXlsxId || null;
}

// Upload (create or overwrite) the xlsx buffer to Drive.
// If fileId is provided, patches the existing file. Otherwise creates a new one.
async function uploadRevolutXlsx(buf, folderId, fileId) {
  const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const boundary = '-------RevolutXlsxBoundary';
  const metadata = fileId
    ? JSON.stringify({ name: REVOLUT_XLSX_NAME })
    : JSON.stringify({ name: REVOLUT_XLSX_NAME, parents: [folderId] });

  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`
    ),
    buf,
    Buffer.from(`\r\n--${boundary}--`),
  ]);

  const url = fileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=multipart&fields=id,webViewLink`
    : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink`;

  const res = await driveFetch(url, {
    method: fileId ? 'PATCH' : 'POST',
    headers: {
      'Content-Type': `multipart/related; boundary="${boundary}"`,
      'Content-Length': body.length,
    },
    body,
  });
  return res.json();
}

async function getDriveFolder() {
  if (driveFolderId) return driveFolderId;

  const q = encodeURIComponent(
    `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const data = await driveFetchJson(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&orderBy=createdTime+asc`
  );

  if (data.files?.length > 0) {
    driveFolderId = data.files[0].id;
    console.log('Found Drive folder:', driveFolderId);
  } else {
    const created = await driveFetchJson('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    });
    driveFolderId = created.id;
    console.log('Created Drive folder:', driveFolderId);
  }
  return driveFolderId;
}

async function loadState() {
  const folderId = await getDriveFolder();
  const q = encodeURIComponent(`name='state.json' and '${folderId}' in parents and trashed=false`);
  const data = await driveFetchJson(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&orderBy=modifiedTime+desc`
  );

  if (!data.files?.length) { driveStateFileId = null; return; }

  driveStateFileId = data.files[0].id;
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${driveStateFileId}?alt=media`
  );
  const loaded = await res.json().catch(() => ({}));
  driveAppState = { reportedTxIds: {}, categoryPrefs: null, receipts: {}, ...loaded };
  console.log('Loaded state.json, receipts:', Object.keys(driveAppState.receipts || {}).length);
}

async function saveState() {
  const folderId = await getDriveFolder();
  const body = JSON.stringify(driveAppState);

  if (driveStateFileId) {
    await driveFetch(
      `https://www.googleapis.com/upload/drive/v3/files/${driveStateFileId}?uploadType=media`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body }
    );
  } else {
    const form = new FormData();
    form.append('metadata', new Blob(
      [JSON.stringify({ name: 'state.json', parents: [folderId] })],
      { type: 'application/json' }
    ));
    form.append('file', new Blob([body], { type: 'application/json' }));
    const created = await driveFetchJson(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      { method: 'POST', body: form }
    );
    driveStateFileId = created.id;
    console.log('Created state.json:', driveStateFileId);
  }
}

// Initialize once; reset on error so the next request retries
async function ensureDriveReady() {
  if (!driveInitPromise) {
    driveInitPromise = getDriveFolder()
      .then(() => loadState())
      .catch(err => {
        driveInitPromise = null;
        throw err;
      });
  }
  return driveInitPromise;
}

// ─── Middleware ────────────────────────────────────────────────────────────────
app.use(session({
  secret: process.env.SESSION_SECRET || 'izzy-report-dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    maxAge: 24 * 60 * 60 * 1000,
  },
}));

app.use(express.json({ limit: '15mb' }));

// Persists the refresh token to Render's environment so it survives restarts.
// Fires in the background after a successful OAuth callback.
async function saveTokenToRender(refreshToken) {
  const apiKey     = process.env.RENDER_API_KEY;
  const serviceId  = process.env.RENDER_SERVICE_ID;
  if (!apiKey || !serviceId) return; // env vars not configured — skip silently

  // Fetch current env vars for this service
  const listRes = await fetch(
    `https://api.render.com/v1/services/${serviceId}/env-vars`,
    { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } }
  );
  if (!listRes.ok) throw new Error(`Render API list failed: ${listRes.status}`);
  const existing = await listRes.json();

  // Build updated list — replace GOOGLE_REFRESH_TOKEN, keep everything else
  const updated = existing.map(({ envVar }) =>
    envVar.key === 'GOOGLE_REFRESH_TOKEN'
      ? { key: 'GOOGLE_REFRESH_TOKEN', value: refreshToken }
      : { key: envVar.key, value: envVar.value }
  );
  if (!updated.find(e => e.key === 'GOOGLE_REFRESH_TOKEN')) {
    updated.push({ key: 'GOOGLE_REFRESH_TOKEN', value: refreshToken });
  }

  const putRes = await fetch(
    `https://api.render.com/v1/services/${serviceId}/env-vars`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(updated),
    }
  );
  if (!putRes.ok) throw new Error(`Render API update failed: ${putRes.status}`);
  console.log('Refresh token auto-saved to Render env vars');
}

// ─── Auth routes ───────────────────────────────────────────────────────────────
// drive.file is the only scope needed — receipts and the Revolut xlsx file
// are both stored in Drive. The spreadsheets scope has been removed entirely.
const SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
];

app.get('/auth/login', (req, res) => {
  const client = makeOAuthClient();
  res.redirect(client.generateAuthUrl({ access_type: 'offline', scope: SCOPES, prompt: 'consent' }));
});

app.get('/auth/callback', async (req, res) => {
  const { code, error } = req.query;
  if (error) return res.redirect('/?setup_error=' + encodeURIComponent(error));
  try {
    const client = makeOAuthClient();
    const { tokens } = await client.getToken(code);
    oauthClient.setCredentials(tokens);
    // Update the in-memory env var immediately so _refreshTokenHttps() uses the
    // new token right away, without waiting for a Render redeploy.
    if (tokens.refresh_token) {
      process.env.GOOGLE_REFRESH_TOKEN = tokens.refresh_token;
      _cachedToken = null;
      _tokenExpiry = 0;
      // Auto-save to Render env var so the token survives server restarts.
      saveTokenToRender(tokens.refresh_token).catch(e =>
        console.warn('Could not auto-save token to Render:', e.message)
      );
    }
    googleReady = true;
    driveInitPromise = null;
    console.log('OAuth success. refresh_token present:', !!tokens.refresh_token);
    res.send(buildSetupDonePage(tokens.refresh_token || ''));
  } catch (e) {
    const googleError = e.response?.data;
    console.error('OAuth callback failed:', JSON.stringify(googleError || e.message));
    const detail = googleError?.error_description || googleError?.error || e.message;
    res.redirect('/?setup_error=' + encodeURIComponent(detail));
  }
});

function buildSetupDonePage(rt) {
  const noToken = !rt;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"/>
<title>Google Drive connected</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: system-ui, sans-serif; background: #f5f4f0; color: #1a1916; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1rem; }
  .card { background: white; border-radius: 12px; padding: 2rem; max-width: 560px; width: 100%; box-shadow: 0 1px 4px rgba(0,0,0,.1); }
  h2 { font-size: 20px; margin-bottom: 0.5rem; }
  .green { color: #2d5a3d; }
  p { font-size: 14px; color: #444; line-height: 1.6; }
  .step { background: #fefce8; border: 1px solid #fde047; border-radius: 8px; padding: 1.25rem; margin: 1.25rem 0; }
  .step h3 { font-size: 14px; font-weight: 600; margin-bottom: 0.75rem; }
  .step ol { padding-left: 1.25rem; font-size: 13px; color: #333; line-height: 2; }
  .step code { background: #f5f4f0; border: 1px solid #ddd; border-radius: 4px; padding: 1px 5px; font-family: monospace; font-size: 12px; }
  .token-box { position: relative; margin: 0.5rem 0; }
  textarea { width: 100%; font-family: monospace; font-size: 12px; background: #f5f4f0; border: 1px solid #ccc; border-radius: 6px; padding: 8px; resize: none; }
  .copy-btn { position: absolute; top: 6px; right: 6px; font-size: 12px; padding: 3px 10px; border: 1px solid #ccc; border-radius: 4px; background: white; cursor: pointer; }
  .warn-box { background: #fef2f2; border: 1px solid #fca5a5; border-radius: 8px; padding: 1rem; margin: 1rem 0; font-size: 13px; }
  .btn { display: inline-block; margin-top: 1.25rem; padding: 10px 20px; background: #2d5a3d; color: white; border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: 500; }
</style>
</head><body><div class="card">
<h2><span class="green">✓</span> Google Drive connected</h2>
<p style="margin-top:0.5rem;">${noToken ? 'Sign-in worked but no refresh token was returned — see below.' : 'Sign-in worked. Save the refresh token so the app stays connected after restarts.'}</p>
${noToken ? `<div class="warn-box"><strong>No refresh token returned.</strong> Go to <a href="https://myaccount.google.com/permissions" target="_blank">myaccount.google.com/permissions</a>, remove <strong>Izzy Report Tool</strong>, then <a href="/auth/login">sign in again</a>.</div>` : `
<div class="step">
  <h3>Do this now — before navigating away</h3>
  <ol>
    <li>Copy the token below</li>
    <li>Render dashboard → your service → <strong>Environment</strong></li>
    <li>Add variable: <code>GOOGLE_REFRESH_TOKEN</code> = the token</li>
    <li>Save Changes → Render redeploys automatically</li>
  </ol>
  <div class="token-box" style="margin-top:0.75rem;">
    <textarea id="rt" rows="3" readonly onclick="this.select()">${rt}</textarea>
    <button class="copy-btn" onclick="navigator.clipboard.writeText(document.getElementById('rt').value).then(()=>{this.textContent='Copied!';setTimeout(()=>this.textContent='Copy',2000)})">Copy</button>
  </div>
</div>`}
<a href="/" class="btn">Open the app →</a>
</div></body></html>`;
}

app.get('/auth/logout', (req, res) => res.redirect('/'));

// Quick token health-check — visit /auth/token-check to verify the token works
app.get('/auth/token-check', async (req, res) => {
  const rt = process.env.GOOGLE_REFRESH_TOKEN;
  if (!rt) return res.json({ ok: false, error: 'GOOGLE_REFRESH_TOKEN not set', action: 'Visit /auth/login' });
  try {
    const token = await getToken();
    res.json({ ok: true, authMode: 'oauth', tokenLength: rt.length, accessTokenPresent: !!token });
  } catch (e) {
    res.json({ ok: false, authMode: 'oauth', error: e.message, tokenLength: rt.length, action: 'Visit /auth/login to reconnect' });
  }
});

// ─── Status + debug ────────────────────────────────────────────────────────────
app.get('/api/auth/status', (req, res) => {
  res.json({ configured: googleReady });
});

app.get('/auth/debug', (req, res) => {
  const cid = process.env.GOOGLE_CLIENT_ID;
  const cs  = process.env.GOOGLE_CLIENT_SECRET;
  const ru  = process.env.GOOGLE_REDIRECT_URI;
  res.json({
    GOOGLE_CLIENT_ID:     cid ? cid.slice(0, 24) + '…' : 'NOT SET',
    GOOGLE_CLIENT_SECRET: cs  ? `SET (length ${cs.length}, starts "${cs.slice(0,4)}")` : 'NOT SET',
    GOOGLE_REDIRECT_URI:  ru  || 'NOT SET',
    GOOGLE_REFRESH_TOKEN: process.env.GOOGLE_REFRESH_TOKEN ? 'SET' : 'NOT SET',
    googleReady,
  });
});

// ─── Drive middleware ──────────────────────────────────────────────────────────
function requireDrive(req, res, next) {
  if (!googleReady) return res.status(401).json({ error: 'Google Drive not configured — admin must sign in first' });
  next();
}

// ─── Drive endpoints ───────────────────────────────────────────────────────────

app.get('/api/drive/init', requireDrive, async (req, res) => {
  try {
    console.log('Drive init request');
    await ensureDriveReady();
    res.json({ state: driveAppState });
  } catch (e) {
    console.error('Drive init error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/drive/state', requireDrive, async (req, res) => {
  try {
    await ensureDriveReady();
    // Only accept reportedTxIds and categoryPrefs from the client.
    // Receipts are managed exclusively by the receipt upload/delete endpoints
    // and must not be overwritten by a client state-sync that may have a stale
    // view of receipts (e.g. loaded before a receipt was uploaded this session).
    const { reportedTxIds, categoryPrefs } = req.body;
    driveAppState = {
      ...driveAppState,
      ...(reportedTxIds !== undefined && { reportedTxIds }),
      ...(categoryPrefs !== undefined && { categoryPrefs }),
    };
    await saveState();
    res.json({ ok: true });
  } catch (e) {
    console.error('Save state error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/debug/state', (req, res) => {
  res.json({
    googleReady,
    driveFolderId,
    driveStateFileId,
    receiptsCount: Object.keys(driveAppState.receipts || {}).length,
    receiptTxIds: Object.keys(driveAppState.receipts || {}),
    reportedTxCount: Object.keys(driveAppState.reportedTxIds || {}).length,
    hasCategoryPrefs: !!driveAppState.categoryPrefs,
    categoryPrefCount: driveAppState.categoryPrefs?.length ?? 0,
  });
});

app.post('/api/drive/receipt/:txId', requireDrive, async (req, res) => {
  try {
    await ensureDriveReady();
    const { txId } = req.params;
    const { dataUrl, payee, txDate } = req.body;

    const [header, b64] = dataUrl.split(',');
    const mime = header.split(':')[1].split(';')[0];
    const buf  = Buffer.from(b64, 'base64');

    const receiptFilename = formatReceiptFilename(payee, txDate, mime);
    const monthLabel      = getMonthLabel(txDate);
    const receiptsFolderId = await getOrCreateReceiptsFolder();
    const monthFolderId    = await getOrCreateMonthFolder(receiptsFolderId, monthLabel);

    // If the existing entry is a missing-receipt declaration, don't overwrite
    // it — create a new file for the real receipt and leave the declaration in
    // Drive as a record that the receipt turned up later.
    const existingEntry = driveAppState.receipts?.[txId];
    const existingId = existingEntry && existingEntry.kind !== 'declaration' ? existingEntry.fileId : null;
    let fileId;
    if (existingId) {
      // Update file content
      await driveFetch(
        `https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=media`,
        { method: 'PATCH', headers: { 'Content-Type': mime }, body: buf }
      );
      // Update filename in metadata
      await driveFetchJson(
        `https://www.googleapis.com/drive/v3/files/${existingId}?fields=id`,
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: receiptFilename }) }
      );
      fileId = existingId;
    } else {
      const form = new FormData();
      form.append('metadata', new Blob(
        [JSON.stringify({ name: receiptFilename, parents: [monthFolderId] })],
        { type: 'application/json' }
      ));
      form.append('file', new Blob([buf], { type: mime }));
      const created = await driveFetchJson(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
        { method: 'POST', body: form }
      );
      fileId = created.id;
    }

    if (!driveAppState.receipts) driveAppState.receipts = {};
    driveAppState.receipts[txId] = { fileId, filename: receiptFilename, mime };
    await saveState();
    res.json({ fileId, filename: receiptFilename });
  } catch (e) {
    console.error('Receipt upload error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/drive/receipt/:txId', requireDrive, async (req, res) => {
  try {
    await ensureDriveReady();
    const entry = driveAppState.receipts?.[req.params.txId];
    if (!entry) return res.status(404).json({ error: 'No receipt for this transaction' });

    const fileRes = await driveFetch(
      `https://www.googleapis.com/drive/v3/files/${entry.fileId}?alt=media`
    );
    const buf = Buffer.from(await fileRes.arrayBuffer());
    const mime = entry.mime || 'image/jpeg';
    res.json({ dataUrl: `data:${mime};base64,${buf.toString('base64')}` });
  } catch (e) {
    console.error('Receipt get error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/drive/receipt/:txId', requireDrive, async (req, res) => {
  try {
    await ensureDriveReady();
    const entry = driveAppState.receipts?.[req.params.txId];
    if (entry) {
      try {
        await driveFetch(`https://www.googleapis.com/drive/v3/files/${entry.fileId}`, { method: 'DELETE' });
      } catch (_) {}
      delete driveAppState.receipts[req.params.txId];
      await saveState();
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('Receipt delete error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ─── Missing receipt declaration ──────────────────────────────────────────────
// A support worker who has lost (or never got) a receipt fills in a form; the
// answers are turned into a one-page PDF that is stored in Drive in place of
// the receipt, and the answers themselves are kept in state.json so the
// receipt bundle can print them as readable text.

const CURRENCY_SYMBOL = { GBP: '£', EUR: '€', USD: '$' };
const DECL_MIN = { vendor: 2, purpose: 10, itemDesc: 3, reason: 20 };

function money(n, currency) {
  return `${CURRENCY_SYMBOL[currency] || ''}${Number(n).toFixed(2)}${CURRENCY_SYMBOL[currency] ? '' : ' ' + (currency || '')}`;
}

function formatUkDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

// Returns { ok: true, decl } with a cleaned copy, or { ok: false, error }.
function validateDeclaration(input) {
  const d = input || {};
  const str = v => (typeof v === 'string' ? v.trim() : '');
  const errors = [];

  const expenseDate = str(d.expenseDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expenseDate)) errors.push('Date of expense is required.');
  else if (expenseDate > new Date().toISOString().slice(0, 10)) errors.push('Date of expense cannot be in the future.');

  const amount = Math.round(Number(d.amount) * 100) / 100;
  if (!(amount > 0)) errors.push('Expense amount must be more than zero.');

  const currency = ['GBP', 'EUR', 'USD'].includes(d.currency) ? d.currency : 'GBP';

  const vendor = str(d.vendor);
  if (vendor.length < DECL_MIN.vendor) errors.push('Name of vendor is required.');

  const purpose = str(d.purpose);
  if (purpose.length < DECL_MIN.purpose) errors.push(`Purpose of expense must be at least ${DECL_MIN.purpose} characters.`);

  const items = Array.isArray(d.items) ? d.items.map(it => ({
    description: str(it?.description),
    price: Math.round(Number(it?.price) * 100) / 100,
  })).filter(it => it.description || it.price) : [];
  if (!items.length) errors.push('List at least one item purchased.');
  items.forEach((it, i) => {
    if (it.description.length < DECL_MIN.itemDesc) errors.push(`Item ${i + 1}: describe what was bought.`);
    if (!(it.price > 0)) errors.push(`Item ${i + 1}: enter a price.`);
  });
  const itemsTotal = Math.round(items.reduce((s, it) => s + (it.price || 0), 0) * 100) / 100;
  if (items.length && amount > 0 && Math.abs(itemsTotal - amount) > 0.001) {
    errors.push(`Item prices add up to ${money(itemsTotal, currency)} but the expense amount is ${money(amount, currency)}.`);
  }

  const reason = str(d.reason);
  if (reason.length < DECL_MIN.reason) errors.push(`Reason why there is no receipt must be at least ${DECL_MIN.reason} characters.`);

  const declaredBy = str(d.declaredBy).replace(/\s+/g, ' ');
  if (!/\S+\s+\S+/.test(declaredBy)) errors.push('Enter your full name (first and last name).');

  if (d.confirmed !== true) errors.push('You must tick the declaration to confirm the information is accurate.');

  if (errors.length) return { ok: false, error: errors.join(' ') };
  return {
    ok: true,
    decl: { expenseDate, amount, currency, vendor, purpose, items, itemsTotal, reason, declaredBy, confirmed: true },
  };
}

// Builds the stand-alone A4 declaration PDF stored in Drive.
async function buildDeclarationPDF(decl) {
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  const chunks = [];
  doc.on('data', c => chunks.push(c));

  const W = doc.page.width - 100;
  const label = t => doc.font('Helvetica-Bold').fontSize(10).fillColor('#6b6860').text(t.toUpperCase(), { width: W });
  const value = t => { doc.font('Helvetica').fontSize(12).fillColor('#1a1916').text(t, { width: W }); doc.moveDown(0.8); };

  doc.rect(50, 45, W, 46).fill('#fef3c7');
  doc.font('Helvetica-Bold').fontSize(18).fillColor('#92400e').text('MISSING RECEIPT DECLARATION', 62, 55, { width: W - 24 });
  doc.font('Helvetica').fontSize(10).fillColor('#92400e').text('Submitted in place of a receipt or proof of purchase', 62, 76, { width: W - 24 });
  doc.y = 110; doc.x = 50;

  label('Date of expense');       value(formatUkDate(decl.expenseDate));
  label('Expense amount');        value(money(decl.amount, decl.currency));
  label('Name of vendor');        value(decl.vendor);
  label('Purpose of expense');    value(decl.purpose);

  label('Items purchased');
  doc.moveDown(0.3);
  const priceW = 90;
  decl.items.forEach(it => {
    const y = doc.y;
    doc.font('Helvetica').fontSize(11).fillColor('#1a1916').text(it.description, 50, y, { width: W - priceW - 10 });
    const yAfter = doc.y;
    doc.text(money(it.price, decl.currency), 50 + W - priceW, y, { width: priceW, align: 'right' });
    doc.y = Math.max(yAfter, doc.y) + 3; doc.x = 50;
  });
  doc.moveTo(50, doc.y).lineTo(50 + W, doc.y).strokeColor('#c8c5bb').lineWidth(0.5).stroke();
  doc.y += 4;
  const ty = doc.y;
  doc.font('Helvetica-Bold').fontSize(11).text('Total', 50, ty, { width: W - priceW - 10 });
  doc.text(money(decl.itemsTotal, decl.currency), 50 + W - priceW, ty, { width: priceW, align: 'right' });
  doc.x = 50; doc.moveDown(1.2);

  label('Reason why there is no receipt'); value(decl.reason);

  // Declaration box
  doc.moveDown(0.4);
  const boxY = doc.y;
  doc.rect(50, boxY, W, 70).strokeColor('#1a1916').lineWidth(0.8).stroke();
  doc.rect(62, boxY + 14, 12, 12).stroke();
  doc.moveTo(64.5, boxY + 20).lineTo(67.5, boxY + 23.5).lineTo(72, boxY + 16).lineWidth(1.6).stroke();
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#1a1916')
     .text('I confirm the information above is accurate.   YES', 84, boxY + 15, { width: W - 46 });
  doc.font('Helvetica').fontSize(10).fillColor('#1a1916')
     .text(`Declared by: ${decl.declaredBy}`, 62, boxY + 36, { width: W - 24 })
     .text(`Submitted: ${decl.submittedAtDisplay}`, 62, boxY + 50, { width: W - 24 });
  doc.y = boxY + 86; doc.x = 50;

  // Reference details from the bank record, for the reviewer
  const ref = decl.transaction || {};
  const refLines = [
    `Bank record (YNAB): ${ref.payee || '—'} · ${formatUkDate(ref.date) || '—'} · ${ref.amount != null ? money(ref.amount, ref.currency) : '—'}`,
  ];
  if (ref.amount != null && Math.abs(ref.amount - decl.amount) > 0.001) refLines.push('Note: the declared amount differs from the bank record.');
  if (ref.date && ref.date !== decl.expenseDate) refLines.push('Note: the declared date differs from the bank record date.');
  doc.font('Helvetica').fontSize(9).fillColor('#6b6860').text(refLines.join('\n'), { width: W });

  await new Promise((resolve, reject) => { doc.on('end', resolve); doc.on('error', reject); doc.end(); });
  return Buffer.concat(chunks);
}

// POST /api/drive/declaration/:txId
// Body: { payee, txDate, txAmount, txCurrency, declaration: {...form answers} }
app.post('/api/drive/declaration/:txId', requireDrive, async (req, res) => {
  try {
    await ensureDriveReady();
    const { txId } = req.params;
    const { payee, txDate, txAmount, txCurrency } = req.body || {};

    const existing = driveAppState.receipts?.[txId];
    if (existing && existing.kind !== 'declaration') {
      return res.status(409).json({ error: 'This transaction already has a receipt attached. Remove it first if it is wrong.' });
    }

    const result = validateDeclaration(req.body?.declaration);
    if (!result.ok) return res.status(400).json({ error: result.error });

    const now = new Date();
    const decl = {
      ...result.decl,
      submittedAt: now.toISOString(),
      submittedAtDisplay: now.toLocaleString('en-GB', { timeZone: 'Europe/Jersey', dateStyle: 'long', timeStyle: 'short' }),
      transaction: {
        payee: payee || '',
        date: txDate || '',
        amount: Number.isFinite(Number(txAmount)) ? Math.round(Number(txAmount) * 100) / 100 : null,
        currency: txCurrency || 'GBP',
      },
    };

    const pdfBuf   = await buildDeclarationPDF(decl);
    const mime     = 'application/pdf';
    const filename = formatReceiptFilename(payee, txDate, mime, DECLARATION_SUFFIX);
    const receiptsFolderId = await getOrCreateReceiptsFolder();
    const monthFolderId    = await getOrCreateMonthFolder(receiptsFolderId, getMonthLabel(txDate));

    const form = new FormData();
    form.append('metadata', new Blob(
      [JSON.stringify({ name: filename, parents: [monthFolderId], description: `Missing receipt declaration by ${decl.declaredBy}, submitted ${decl.submittedAt}` })],
      { type: 'application/json' }
    ));
    form.append('file', new Blob([pdfBuf], { type: mime }));
    const created = await driveFetchJson(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      { method: 'POST', body: form }
    );

    // Replacing an earlier declaration for the same transaction — remove the old file.
    if (existing?.kind === 'declaration' && existing.fileId) {
      try { await driveFetch(`https://www.googleapis.com/drive/v3/files/${existing.fileId}`, { method: 'DELETE' }); } catch (_) {}
    }

    if (!driveAppState.receipts) driveAppState.receipts = {};
    const entry = { fileId: created.id, filename, mime, kind: 'declaration', declaration: decl };
    driveAppState.receipts[txId] = entry;
    await saveState();
    console.log(`Declaration saved for ${txId} by ${decl.declaredBy}: ${filename}`);
    res.json(entry);
  } catch (e) {
    console.error('Declaration error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/drive/doc', requireDrive, async (req, res) => {
  try {
    await ensureDriveReady();
    const { title, htmlContent } = req.body;
    const folderId = await getDriveFolder();
    const form = new FormData();
    form.append('metadata', new Blob(
      [JSON.stringify({ name: title, parents: [folderId], mimeType: 'application/vnd.google-apps.document' })],
      { type: 'application/json' }
    ));
    form.append('file', new Blob([htmlContent], { type: 'text/html' }));
    const created = await driveFetchJson(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink',
      { method: 'POST', body: form }
    );
    res.json({ webViewLink: created.webViewLink });
  } catch (e) {
    console.error('Doc creation error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Connectivity check — same fetch() approach as everything else
app.get('/api/drive/test', requireDrive, async (req, res) => {
  try {
    const data = await driveFetchJson('https://www.googleapis.com/drive/v3/about?fields=user');
    res.json({ ok: true, user: data.user });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Revolut Summary → Excel (.xlsx) ──────────────────────────────────────────
// Body: { month: "June 2026", rows: [{ values: [...], bold: bool }, ...] }
// Finds or creates Revolut Reimbursement 2026.xlsx in the receipts Drive folder.
// Adds/replaces the month sheet inside the workbook and overwrites the file.
app.post('/api/sheets/revolut-summary', requireDrive, async (req, res) => {
  try {
    const { month, rows } = req.body;
    if (!month || !Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ error: 'month and rows are required' });
    }

    const receiptsFolderId = await getOrCreateReceiptsFolder();
    const existingId = await findRevolutXlsx();

    // Load existing workbook or create a fresh one
    const wb = new ExcelJS.Workbook();
    if (existingId) {
      // Download current file content
      const dlRes = await driveFetch(
        `https://www.googleapis.com/drive/v3/files/${existingId}?alt=media`
      );
      const arrayBuf = await dlRes.arrayBuffer();
      await wb.xlsx.load(Buffer.from(arrayBuf));
    }

    // Remove existing sheet for this month (if any) so we start clean
    const existing = wb.getWorksheet(month);
    if (existing) wb.removeWorksheet(existing.id);

    // Add fresh sheet for this month
    const ws = wb.addWorksheet(month);
    rows.forEach(({ values, bold }) => {
      const row = ws.addRow(values);
      if (bold) row.font = { bold: true };
    });

    // Auto-fit column widths based on content
    ws.columns.forEach(col => {
      let max = 10;
      col.eachCell({ includeEmpty: false }, cell => {
        const len = cell.value ? String(cell.value).length : 0;
        if (len > max) max = len;
      });
      col.width = Math.min(max + 2, 60);
    });

    // Write workbook to buffer and upload to Drive
    const buf = await wb.xlsx.writeBuffer();
    const uploaded = await uploadRevolutXlsx(Buffer.from(buf), receiptsFolderId, existingId);
    if (!existingId) revolutXlsxId = uploaded.id;

    const url = uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`;
    console.log(`Revolut summary written to "${month}" sheet in xlsx`);
    res.json({ ok: true, url });
  } catch (e) {
    console.error('Revolut summary error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ─── Receipt PDF ──────────────────────────────────────────────────────────────
// Resize to max 800px longest side and encode as JPEG 65%.
// Works for all input formats (HEIC/WebP/GIF/PNG/JPEG) via sharp.
async function compressImageForPDF(buf, mime) {
  try {
    return await sharp(buf)
      .rotate()  // honour EXIF orientation before resizing
      .resize({ width: 800, height: 800, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 65 })
      .toBuffer();
  } catch (e) {
    console.warn(`[PDF] Compression failed (${mime}):`, e.message);
    return null;
  }
}

// Prints a missing receipt declaration as text inside one grid cell.
function drawDeclarationCell(doc, receipt, x, y, w, h) {
  const d = receipt.declaration;
  const pad = 8;
  const innerW = w - pad * 2;
  const bottom = y + h;

  doc.rect(x + 4, y + 4, w - 8, 30).fill('#fef3c7');
  doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#92400e')
     .text('MISSING RECEIPT DECLARATION', x + pad, y + 9, { width: innerW, align: 'center' });
  doc.font('Helvetica').fontSize(7.5).fillColor('#92400e')
     .text('Submitted in place of a receipt', x + pad, y + 22, { width: innerW, align: 'center' });

  let cy = y + 42;
  if (!d) {
    doc.font('Helvetica').fontSize(9).fillColor('#444444')
       .text(`See declaration file in Drive: ${receipt.filename || ''}`, x + pad, cy, { width: innerW });
    return;
  }

  // Writes one block of text, cutting it off with an ellipsis if the cell is full.
  const write = (text, font, size, color, gapAfter = 3) => {
    const room = bottom - cy;
    if (room < size + 2) return false;
    doc.font(font).fontSize(size);
    const needed = doc.heightOfString(text, { width: innerW });
    doc.fillColor(color).text(text, x + pad, cy, { width: innerW, height: Math.min(needed, room), ellipsis: true });
    cy += Math.min(needed, room) + gapAfter;
    return needed <= room;
  };
  const field = (lbl, val) => {
    write(lbl.toUpperCase(), 'Helvetica-Bold', 7, '#6b6860', 0.5);
    write(val, 'Helvetica', 9.5, '#1a1916', 5);
  };

  field('Date · Amount · Vendor', `${formatUkDate(d.expenseDate)} · ${money(d.amount, d.currency)} · ${d.vendor}`);
  field('Purpose', d.purpose);
  write('ITEMS', 'Helvetica-Bold', 7, '#6b6860', 0.5);
  for (const it of d.items) {
    if (!write(`• ${it.description} — ${money(it.price, d.currency)}`, 'Helvetica', 9.5, '#1a1916', 1.5)) break;
  }
  cy += 3;
  field('Reason no receipt', d.reason);
  write(`[X] Confirmed accurate by ${d.declaredBy}, ${d.submittedAtDisplay || ''}`, 'Helvetica-Bold', 9, '#1a1916', 3);

  const ref = d.transaction || {};
  if (ref.amount != null && Math.abs(ref.amount - d.amount) > 0.001) {
    write(`Bank record shows ${money(ref.amount, ref.currency)} — differs from declared amount.`, 'Helvetica-Oblique', 8, '#991b1b', 1);
  }
  if (ref.date && ref.date !== d.expenseDate) {
    write(`Bank record date ${formatUkDate(ref.date)} — differs from declared date.`, 'Helvetica-Oblique', 8, '#991b1b', 1);
  }
}

// Generates an A4 PDF with a 2×2 receipt grid, page numbers, and a title on
// page 1.  Images are fetched and embedded one at a time to keep peak RAM low.
// entries : [{payee, date, receipt}] — only entries with receipt.fileId included
// fetchBuf: async (fileId) => Buffer — downloads raw bytes from Drive
async function buildReceiptPDF(period, entries, fetchBuf) {
  const doc = new PDFDocument({ size: 'A4', margin: 0, autoFirstPage: true });
  const chunks = [];
  doc.on('data', c => chunks.push(c));

  const W = 595.28, H = 841.89;
  const ML = 30, MR = 30;
  const MB = 36;
  const TITLE_H = 58;
  const MT_REST = 28;
  const GAP = 8;
  const LABEL_H = 26;
  const cellW       = (W - ML - MR - GAP) / 2;
  const gridTop1    = 30 + TITLE_H + 6;
  const cellH1      = (H - gridTop1 - MB - GAP) / 2;
  const gridTopRest = MT_REST;
  const cellHRest   = (H - gridTopRest - MB - GAP) / 2;
  const totalPages  = Math.ceil(entries.length / 4);
  const genDate     = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

  function drawPageChrome(pageNum, isFirst) {
    if (isFirst) {
      doc.font('Helvetica-Bold').fontSize(16).fillColor('#1a1916')
         .text(`Receipt Annex — ${period}`, ML, 30, { width: W - ML - MR });
      doc.font('Helvetica').fontSize(10).fillColor('#6b6860')
         .text(`Generated ${genDate}`, ML, 52, { width: W - ML - MR });
    }
    doc.font('Helvetica').fontSize(9).fillColor('#9c9a94')
       .text(`Page ${pageNum} of ${totalPages}`, ML, H - MB + 8, { width: W - ML - MR, align: 'center' });
  }

  for (let idx = 0; idx < entries.length; idx++) {
    const { payee, date, receipt } = entries[idx];
    const posInPage = idx % 4;
    const pageIdx   = Math.floor(idx / 4);
    const isFirst   = pageIdx === 0;

    if (posInPage === 0) {
      if (pageIdx > 0) doc.addPage();
      drawPageChrome(pageIdx + 1, isFirst);
    }

    const gridTop  = isFirst ? gridTop1    : gridTopRest;
    const cellH    = isFirst ? cellH1      : cellHRest;
    const col      = posInPage % 2;
    const row      = Math.floor(posInPage / 2);
    const x        = ML + col * (cellW + GAP);
    const y        = gridTop + row * (cellH + GAP);
    const imgAreaH = cellH - LABEL_H - 6;

    doc.rect(x, y, cellW, cellH).strokeColor('#d1d0c8').lineWidth(0.5).stroke();

    // Missing receipt declarations are printed as text, not embedded as images.
    if (receipt.kind === 'declaration' || receipt.mime === 'application/pdf') {
      drawDeclarationCell(doc, receipt, x, y, cellW, imgAreaH);
      const dLabel = `#${idx + 1} — ${payee} — ${date} — MISSING RECEIPT`;
      doc.font('Helvetica').fontSize(9).fillColor('#444444')
         .text(dLabel, x + 4, y + cellH - LABEL_H + 2, { width: cellW - 8, height: LABEL_H - 4, ellipsis: true });
      continue;
    }

    // Download → compress → embed → release (one image at a time)
    let imgBuf = null;
    try {
      const mem = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
      console.log(`[PDF] Image ${idx + 1}/${entries.length}: ${payee} (heap ${mem} MB)`);
      const rawBuf = await fetchBuf(receipt.fileId);
      imgBuf = await compressImageForPDF(rawBuf, receipt.mime || 'image/jpeg');
    } catch (e) {
      console.warn(`[PDF] Failed to load ${payee}:`, e.message);
    }

    if (imgBuf) {
      try {
        doc.image(imgBuf, x + 4, y + 4, { fit: [cellW - 8, imgAreaH], align: 'center', valign: 'center' });
      } catch (e) {
        console.warn(`[PDF] Could not embed image for ${payee}:`, e.message);
        doc.font('Helvetica').fontSize(9).fillColor('#9c9a94')
           .text('[Image unavailable]', x + 4, y + imgAreaH / 2, { width: cellW - 8, align: 'center' });
      }
      imgBuf = null; // release before next iteration
    } else {
      doc.font('Helvetica').fontSize(9).fillColor('#9c9a94')
         .text('[Image unavailable]', x + 4, y + imgAreaH / 2, { width: cellW - 8, align: 'center' });
    }

    const label = `#${idx + 1} — ${payee} — ${date}`;
    doc.font('Helvetica').fontSize(9).fillColor('#444444')
       .text(label, x + 4, y + cellH - LABEL_H + 2, { width: cellW - 8, height: LABEL_H - 4, ellipsis: true });
  }

  await new Promise((resolve, reject) => {
    doc.on('end', resolve);
    doc.on('error', reject);
    doc.end();
  });

  return Buffer.concat(chunks);
}

// POST /api/drive/receipt-pdf
// Body: { period: "June 2026", entries: [{txId, payee, date}, ...] }
// Fetches each receipt from Drive, generates an A4 PDF, uploads it to the
// monthly subfolder under Izzy Report Receipts, returns { webViewLink }.
app.post('/api/drive/receipt-pdf', requireDrive, async (req, res) => {
  try {
    await ensureDriveReady();
    const { period, entries } = req.body;
    if (!period || !Array.isArray(entries) || !entries.length) {
      return res.status(400).json({ error: 'period and entries are required' });
    }

    // Ensure the month folder exists (also warms the folder ID caches).
    const receiptsFolderId = await getOrCreateReceiptsFolder();
    const monthFolderId    = await getOrCreateMonthFolder(receiptsFolderId, period);

    // If any entries are missing from state, do ONE bulk Drive listing of the
    // month folder and match locally — far cheaper than one search API call per
    // receipt, which easily blows Render's 30-second request timeout.
    const missingEntries = entries.filter(({ txId }) => !driveAppState.receipts?.[txId]?.fileId);
    if (missingEntries.length > 0) {
      console.log(`${missingEntries.length} receipt(s) missing from state — scanning Drive folder "${period}"…`);
      const q = encodeURIComponent(
        `'${monthFolderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed=false`
      );
      const listing = await driveFetchJson(
        `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=200`
      );
      // Build a lookup map: "cleanPayee DDMMYYYY" (no ext, lowercase) → file info
      const driveFileMap = new Map();
      for (const f of listing.files || []) {
        const dot = f.name.lastIndexOf('.');
        const stem = (dot !== -1 ? f.name.slice(0, dot) : f.name).toLowerCase();
        const ext  = dot !== -1 ? f.name.slice(dot) : '';
        const mime = Object.entries(MIME_EXT).find(([, e]) => e === ext)?.[0] || 'image/jpeg';
        const declSuffix = DECLARATION_SUFFIX.toLowerCase();
        if (stem.endsWith(declSuffix)) {
          // A declaration file — only use it if there's no real receipt for the same key.
          const key = stem.slice(0, -declSuffix.length);
          if (!driveFileMap.has(key)) driveFileMap.set(key, { fileId: f.id, filename: f.name, mime, kind: 'declaration' });
        } else {
          driveFileMap.set(stem, { fileId: f.id, filename: f.name, mime });
        }
      }
      console.log(`Found ${driveFileMap.size} file(s) in Drive folder`);

      let stateUpdated = false;
      for (const { txId, payee, date } of missingEntries) {
        const clean = (payee || '').replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim();
        let dp = '';
        if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
          const [yr, mo, dy] = date.split('-');
          dp = `${dy}${mo}${yr}`;
        }
        if (!clean || !dp) continue;
        const key = `${clean} ${dp}`.toLowerCase();
        const found = driveFileMap.get(key);
        if (found) {
          console.log(`Recovered receipt for ${txId}: ${found.filename}`);
          if (!driveAppState.receipts) driveAppState.receipts = {};
          driveAppState.receipts[txId] = found;
          stateUpdated = true;
        } else {
          console.warn(`No Drive file matched key "${key}"`);
        }
      }
      if (stateUpdated) {
        await saveState().catch(e => console.warn('Could not persist recovered receipt state:', e.message));
      }
    }

    // Build the entry list — only entries where we have a fileId can be embedded.
    // Sort by date extracted from filename ("Payee DDMMYYYY.ext" → YYYYMMDD), then payee.
    const pdfEntries = entries.map(({ txId, payee, date }) => ({
      payee: payee || 'Unknown',
      date:  date  || '',
      receipt: driveAppState.receipts?.[txId] || null,
    })).filter(e => e.receipt?.fileId).sort((a, b) => {
      const dateSortKey = entry => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) return entry.date.replace(/-/g, '');
        const name = (entry.receipt.filename || '').replace(DECLARATION_SUFFIX, '');
        const stem = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name;
        const ddmmyyyy = stem.slice(-8); // last 8 chars of stem
        // Convert DDMMYYYY → YYYYMMDD for lexicographic sort
        if (/^\d{8}$/.test(ddmmyyyy)) return ddmmyyyy.slice(4) + ddmmyyyy.slice(2, 4) + ddmmyyyy.slice(0, 2);
        return '';
      };
      const da = dateSortKey(a), db = dateSortKey(b);
      if (da !== db) return da.localeCompare(db);
      return a.payee.localeCompare(b.payee);
    });

    const missing = entries
      .filter(({ txId }) => !driveAppState.receipts?.[txId]?.fileId)
      .map(e => e.payee).filter(Boolean);

    if (!pdfEntries.length) {
      const detail = missing.length ? ` Could not find: ${missing.join(', ')}.` : '';
      return res.status(400).json({ error: `No receipt images could be found in Drive.${detail} Check that files exist in "Izzy Report Receipts / ${period}".` });
    }

    const memBefore = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    console.log(`[PDF] Starting "${period}" — ${pdfEntries.length} image(s), heap ${memBefore} MB`);

    // fetchBuf downloads one image at a time; called sequentially inside buildReceiptPDF.
    async function fetchBuf(fileId) {
      const fileRes = await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`);
      return Buffer.from(await fileRes.arrayBuffer());
    }

    const pdfBuf = await buildReceiptPDF(period, pdfEntries, fetchBuf);
    const memAfter = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    console.log(`[PDF] Built — ${Math.round(pdfBuf.length / 1024)} KB, heap ${memAfter} MB`);
    const pdfName = `Izzy Receipts — ${period}.pdf`;

    const form = new FormData();
    form.append('metadata', new Blob(
      [JSON.stringify({ name: pdfName, parents: [monthFolderId] })],
      { type: 'application/json' }
    ));
    form.append('file', new Blob([pdfBuf], { type: 'application/pdf' }));
    const created = await driveFetchJson(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink',
      { method: 'POST', body: form }
    );

    console.log('Receipt PDF uploaded:', created.id);
    res.json({ webViewLink: created.webViewLink });
  } catch (e) {
    console.error('Receipt PDF error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ─── Static files ──────────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Izzy Report running on port ${PORT}`);
  const cid = process.env.GOOGLE_CLIENT_ID;
  const cs  = process.env.GOOGLE_CLIENT_SECRET;
  const ru  = process.env.GOOGLE_REDIRECT_URI;
  console.log(`  CLIENT_ID:     ${cid ? cid.slice(0, 24) + '…' : 'NOT SET ⚠'}`);
  console.log(`  CLIENT_SECRET: ${cs  ? `SET (length ${cs.length})` : 'NOT SET ⚠'}`);
  console.log(`  REDIRECT_URI:  ${ru  || 'NOT SET ⚠'}`);
  const rt = process.env.GOOGLE_REFRESH_TOKEN;
  if (rt) {
    console.log(`  REFRESH_TOKEN: SET (length ${rt.length}, starts "${rt.slice(0,6)}…")`);
  } else {
    console.log('  REFRESH_TOKEN: NOT SET ⚠ — visit /auth/login to connect.');
  }
});
