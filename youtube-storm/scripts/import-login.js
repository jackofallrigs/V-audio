// Login handoff: lift the YouTube/Google session out of the user's real browser
// (Brave first, Edge as fallback) and print it as JSON for the app to inject.
// Google refuses sign-in inside embedded Chromium, so the app borrows a session
// it cannot build itself.
//
//   node scripts/import-login.js            -> {"ok":true,"count":N,"cookies":[...]}
//   node scripts/import-login.js --debug    -> diagnostics only, no cookie values
//
// Works while the browser is running when the cookie DB can be copied; if the
// file is exclusively locked, close the browser and run again.
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DEBUG = process.argv.includes('--debug');
// --source=brave|edge forces one browser (useful when both are installed).
const sourceArg = process.argv.find((a) => a.startsWith('--source='));
const FORCED = sourceArg ? sourceArg.split('=')[1].toLowerCase() : null;
// --profile=<dir> reads any Chromium user-data dir directly (e.g. this app's
// own Electron profile under %APPDATA%, which already holds the imported
// session and is unlocked whenever the app is closed).
const profileArg = process.argv.find((a) => a.startsWith('--profile='));
const PROFILE_OVERRIDE = profileArg ? profileArg.split('=').slice(1).join('=') : null;

// Prefer Brave (the user's default browser); fall back to Edge. Both are
// Chromium, so the cookie DB layout and encryption are identical.
const CANDIDATES = PROFILE_OVERRIDE
  ? [path.resolve(PROFILE_OVERRIDE)]
  : [
      path.join(process.env.LOCALAPPDATA, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'User Data'),
      path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data'),
      path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome SxS', 'User Data'),
    ].filter((d) => (FORCED ? d.toLowerCase().includes(FORCED) : true));
// The first candidate whose cookie DB exists wins; a browser that is installed
// but never used simply has no DB and is skipped by the loop below.
const PROFILE_ROOT =
  CANDIDATES.find((d) => fs.existsSync(path.join(d, 'Default', 'Network', 'Cookies'))) ?? CANDIDATES[0];
if (!PROFILE_ROOT) fail('no-profile', { detail: `source=${FORCED}` });
const LOCAL_STATE = path.join(PROFILE_ROOT, 'Local State');
// Chromium user-data dirs normally nest the cookie DB under "Default", but an
// Electron app's own profile keeps it at the root.
const DB = fs.existsSync(path.join(PROFILE_ROOT, 'Default', 'Network', 'Cookies'))
  ? path.join(PROFILE_ROOT, 'Default', 'Network', 'Cookies')
  : path.join(PROFILE_ROOT, 'Network', 'Cookies');
const BROWSER = path.basename(path.dirname(PROFILE_ROOT));

function fail(msg, extra = {}) {
  console.log(JSON.stringify({ ok: false, error: msg, browser: BROWSER, ...extra }));
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 1) Get a readable copy of the cookie DB.
//    Chromium keeps the DB open while running, but usually allows a share-read
//    copy; if that is refused the browser has to be closed.
// ---------------------------------------------------------------------------
const tmpDb = path.join(os.tmpdir(), `ys-cookies-${process.pid}.sqlite`);
let dbPath = DB;
let opened = false;
let lastError = '';

function copySidecars() {
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(DB + suffix)) {
      try {
        fs.copyFileSync(DB + suffix, tmpDb + suffix);
      } catch {
        /* a stale sidecar is better than none */
      }
    }
  }
}

const attempts = [
  () => {
    dbPath = DB;
  },
  () => {
    fs.copyFileSync(DB, tmpDb);
    copySidecars();
    dbPath = tmpDb;
  },
  () => {
    // libuv's copyFileSync gets EBUSY on some locked Chromium DBs even though
    // the file is share-readable; .NET File.Copy (what PowerShell uses) gets
    // through. One extra process, and login works with the browser open.
    const q = (s) => `'${s.replace(/'/g, "''")}'`;
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Copy-Item -LiteralPath ${q(DB)} -Destination ${q(tmpDb)} -Force; ` +
          `foreach ($s in @('-wal','-shm')) { $p = ${q(DB)} + $s; if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination (${q(tmpDb)} + $s) -Force } }`,
      ],
      { stdio: 'ignore', timeout: 20000, windowsHide: true }
    );
    dbPath = tmpDb;
  },
];

let db = null;
for (const attempt of attempts) {
  try {
    attempt();
    db = new DatabaseSync(dbPath, { readOnly: true });
    opened = true;
    break;
  } catch (e) {
    lastError = e.message;
  }
}
if (!opened) fail('browser-running', { detail: lastError });

// ---------------------------------------------------------------------------
// 2) Recover the AES-256-GCM key: Local State -> base64 -> strip "DPAPI"
//    -> DPAPI (current user) -> 32-byte os_crypt key.
// ---------------------------------------------------------------------------
let key = null;
let keyError = '';
let keyShape = '';
try {
  const ls = JSON.parse(fs.readFileSync(LOCAL_STATE, 'utf8'));
  const b64 = ls && ls.os_crypt && ls.os_crypt.encrypted_key;
  if (!b64) throw new Error('Local State has no os_crypt.encrypted_key');
  const enc = Buffer.from(b64, 'base64');
  keyShape = `${enc.length} bytes, tag=${enc.subarray(0, 5).toString('latin1')}`;
  key = dpapi([enc.subarray(5)])[0] ?? null; // skip the leading "DPAPI" tag
  if (!key || key.length !== 32) {
    keyError = `unexpected key length ${key ? key.length : 0}`;
    key = null;
  }
} catch (e) {
  keyError = e.message;
}

// One PowerShell round trip for an arbitrary number of DPAPI blobs.
// The script is written to a .ps1 file instead of -Command: command-line
// quoting around the JSON/regex fragments is what broke earlier attempts.
// Failures come back as "ERR:<message>" so the caller can report *why* DPAPI
// refused instead of silently returning null.
function dpapi(blobs) {
  const dir = os.tmpdir();
  const tag = `ys-dpapi-${process.pid}`;
  const inPath = path.join(dir, `${tag}-in.json`);
  const outPath = path.join(dir, `${tag}-out.json`);
  const errPath = path.join(dir, `${tag}-err.txt`);
  const psPath = path.join(dir, `${tag}.ps1`);

  fs.writeFileSync(inPath, JSON.stringify(blobs.map((b) => b.toString('base64'))));
  const ps = [
    'Add-Type -AssemblyName System.Security',
    `$list = @(Get-Content -Raw -LiteralPath '${inPath}' | ConvertFrom-Json)`,
    '$out = @()',
    'foreach ($b in $list) {',
    '  try {',
    '    $r = [Convert]::FromBase64String($b)',
    "    $u = [System.Security.Cryptography.ProtectedData]::Unprotect($r, $null, 'CurrentUser')",
    '    $out += [Convert]::ToBase64String($u)',
    '  } catch {',
    '    $m = ($_.Exception.Message -replace "[\\r\\n]+", " ")',
    '    $out += ("ERR:" + $m)',
    '  }',
    '}',
    `$items = $out | ForEach-Object { if ($null -eq $_) { 'null' } else { ('"' + $_ + '"') } }`,
    `$json = '[' + ($items -join ',') + ']'`,
    `Set-Content -NoNewline -LiteralPath '${outPath}' -Value $json`,
  ].join('\r\n');
  fs.writeFileSync(psPath, ps, 'utf8');

  const errFd = fs.openSync(errPath, 'w');
  let failure = null;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath], {
      // stderr goes to a file, never a pipe: a piped child is blocked in some
      // sandboxed contexts.
      stdio: ['ignore', 'ignore', errFd],
    });
  } catch (e) {
    failure = e.message;
  } finally {
    fs.closeSync(errFd);
  }

  if (!fs.existsSync(outPath)) {
    const stderr = fs.existsSync(errPath) ? fs.readFileSync(errPath, 'utf8').trim() : '';
    throw new Error(`powershell dpapi step produced nothing: ${failure ?? 'unknown'}${stderr ? ' | ' + stderr : ''}`);
  }
  const out = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  for (const f of [inPath, outPath, errPath, psPath]) fs.rmSync(f, { force: true });

  const list = Array.isArray(out) ? out : [out];
  return list.map((v) => {
    if (typeof v === 'string' && v.startsWith('ERR:')) throw new Error(v.slice(4));
    return v ? Buffer.from(v, 'base64') : null;
  });
}

// ---------------------------------------------------------------------------
// 3) Decrypt cookie values.
//    Modern Chromium stores "v10"/"v11" + 12-byte nonce + ciphertext + 16-byte
//    GCM tag. A leading 0x01 means a legacy DPAPI blob. Anything else is plain.
//
//    Current Chromium also prefixes the *plaintext* with a 32-byte SHA-256 of
//    the cookie's host_key (domain binding). That hash is what made every value
//    look like binary junk and get rejected by Electron's cookie parser.
// ---------------------------------------------------------------------------
const hostHashCache = new Map();
function hostHash(hostKey) {
  let h = hostHashCache.get(hostKey);
  if (!h) {
    h = crypto.createHash('sha256').update(hostKey, 'utf8').digest();
    hostHashCache.set(hostKey, h);
  }
  return h;
}

function decrypt(buf, hostKey) {
  if (!buf || buf.length === 0) return { value: '', kind: 'empty' };
  const prefix = buf.subarray(0, 3).toString('latin1');
  if ((prefix === 'v10' || prefix === 'v11' || prefix === 'v20') && key) {
    const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(3, 15));
    d.setAuthTag(buf.subarray(buf.length - 16));
    const plain = Buffer.concat([d.update(buf.subarray(15, buf.length - 16)), d.final()]);
    let value = plain;
    let kind = prefix;
    if (plain.length >= 32) {
      if (hostHash(hostKey).equals(plain.subarray(0, 32))) {
        value = plain.subarray(32); // verified domain hash
        kind = `${prefix}+domainhash`;
      } else {
        value = plain.subarray(32); // trust the fixed-size prefix anyway
        kind = `${prefix}+stripped32`;
      }
    }
    return { value: value.toString('utf8'), kind };
  }
  if (prefix === 'v10' || prefix === 'v11') return { value: null, kind: 'encrypted-no-key' };
  if (buf[0] === 0x01 && buf.length > 32) return { value: null, kind: 'dpapi-blob' }; // handled in batch pass
  if (/^[\x20-\x7e]*$/.test(buf.toString('latin1'))) return { value: buf.toString('utf8'), kind: 'plain' };
  return { value: null, kind: 'unknown' };
}

// expires_utc is cast to TEXT: Chromium's 64-bit timestamps overflow JS numbers.
const rows = db
  .prepare(
    `SELECT host_key, path, name, value, encrypted_value,
            CAST(expires_utc AS TEXT) AS expires_utc,
            is_secure, is_httponly, samesite, has_expires
     FROM cookies
     WHERE host_key LIKE '%youtube.com%' OR host_key LIKE '%google.com%'`
  )
  .all();
db.close();
for (const suffix of ['', '-wal', '-shm']) fs.rmSync(tmpDb + suffix, { force: true });

const asBuffer = (v) => (Buffer.isBuffer(v) ? v : v instanceof Uint8Array ? Buffer.from(v) : Buffer.from(String(v), 'latin1'));

// First pass: everything that is not a raw DPAPI blob.
const pendingDpapi = [];
const prepared = rows.map((r, i) => {
  const buf = asBuffer(r.encrypted_value);
  // Electron profiles (and some Chromium builds) leave encrypted_value empty
  // and keep the plaintext in the `value` column.
  if (buf.length === 0 && typeof r.value === 'string' && r.value.length > 0) {
    return { row: r, value: r.value, kind: 'plain' };
  }
  const out = decrypt(buf, r.host_key);
  if (out.kind === 'dpapi-blob') pendingDpapi.push({ index: i, buf });
  return { row: r, value: out.value, kind: out.kind };
});

// Second pass: legacy DPAPI cookies, in one batch.
if (pendingDpapi.length) {
  const decrypted = dpapi(pendingDpapi.map((p) => p.buf));
  pendingDpapi.forEach((p, j) => {
    if (decrypted[j]) {
      prepared[p.index].value = decrypted[j].toString('utf8');
      prepared[p.index].kind = 'dpapi';
    }
  });
}

// Chromium's samesite enum: 0 unspecified, 1 no_restriction, 2 lax, 3 strict.
const SAMESITE = ['unspecified', 'no_restriction', 'lax', 'strict'];

const cookies = [];
const bad = [];
for (const p of prepared) {
  const v = p.value;
  // Chromium refuses NUL/CR/LF inside a cookie value, so those are the only
  // hard rejects. High-bit bytes (0x80+) are legitimate in Google cookies and
  // must be passed through untouched.
  if (v == null || /[\x00\r\n]/.test(v)) {
    bad.push(`${p.row.name}@${p.row.host_key}:${p.kind}${v != null ? '(NUL/CRLF)' : ''}`);
    continue;
  }
  if (/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v)) {
    // Kept, but worth knowing about: Electron may still refuse these.
    p.row.__odd = true;
  }
  let expires;
  try {
    const us = BigInt(p.row.expires_utc || '0');
    const unix = Number(us / 1000000n) - 11638443200; // Chromium epoch (1601) -> Unix
    if (p.row.has_expires && unix > 0) expires = unix;
  } catch {
    /* leave session-scoped */
  }
  const sameSite = SAMESITE[p.row.samesite] ?? 'unspecified';
  cookies.push({
    domain: p.row.host_key,
    path: p.row.path || '/',
    name: p.row.name,
    value: v,
    // SameSite=None can only exist over TLS; Electron rejects the combination.
    secure: !!p.row.is_secure || sameSite === 'no_restriction',
    httpOnly: !!p.row.is_httponly,
    sameSite,
    expires,
  });
}

const yt = cookies.filter((c) => c.domain.includes('youtube.com'));
const authCookies = cookies.filter(
  (c) => c.name === 'LOGIN_INFO' || c.name === 'SAPISID' || c.name === '__Secure-LOGIN_INFO'
);

// Structure-only diagnostics (no secret material in the output): blob length,
// nonce, plaintext length and how much of it is printable.
function sampleStats(row) {
  const buf = asBuffer(row.encrypted_value);
  const info = {
    name: row.name,
    host: row.host_key,
    blobLen: buf.length,
    prefix: buf.subarray(0, 3).toString('latin1'),
    nonce: Buffer.from(buf.subarray(3, 15)).toString('hex'),
    hasValueCol: false,
  };
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(3, 15));
    d.setAuthTag(buf.subarray(buf.length - 16));
    const plain = Buffer.concat([d.update(buf.subarray(15, buf.length - 16)), d.final()]);
    info.gcm = 'ok';
    info.plainLen = plain.length;
    info.printable = plain.filter((b) => b >= 0x20 && b <= 0x7e).length;
    info.zerosEven = plain.filter((b, i) => b === 0 && i % 2 === 0).length;
    info.zerosOdd = plain.filter((b, i) => b === 0 && i % 2 === 1).length;
    info.plainSha = crypto.createHash('sha256').update(plain).digest('hex').slice(0, 10);
  } catch (e) {
    info.gcm = 'failed: ' + e.message;
  }
  return info;
}

// Structure-only diagnostics for NON-secret cookies: shows what the decrypted
// bytes actually look like (Google session cookies are never dumped).
const SAFE_TO_SHOW = ['VISITOR_INFO1_LIVE', 'PREF'];
function hexPeek(row) {
  if (!SAFE_TO_SHOW.includes(row.name) || !key) return null;
  const buf = asBuffer(row.encrypted_value);
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(3, 15));
    d.setAuthTag(buf.subarray(buf.length - 16));
    const plain = Buffer.concat([d.update(buf.subarray(15, buf.length - 16)), d.final()]);
    return { name: row.name, host: row.host_key, hex: plain.subarray(0, 48).toString('hex'), text: plain.subarray(0, 48).toString('latin1').replace(/[^\x20-\x7e]/g, '.') };
  } catch {
    return null;
  }
}

if (DEBUG) {
  console.log(
    JSON.stringify(
      {
        ok: cookies.length > 0,
        browser: BROWSER,
        db: dbPath,
        keyOk: !!key,
        keyError,
        keyShape,
        rows: rows.length,
        cookies: cookies.length,
        youtubeCookies: yt.length,
        authCookies: authCookies.map((c) => `${c.name}@${c.domain}`).sort(),
        undecryptable: bad,
        kindCounts: prepared.reduce((m, p) => ((m[p.kind] = (m[p.kind] ?? 0) + 1), m), {}),
        samples: rows.slice(0, 3).map(sampleStats),
        peek: rows.map(hexPeek).filter(Boolean).slice(0, 3),
      },
      null,
      2
    )
  );
  process.exit(0);
}

if (yt.length === 0) {
  fail(key ? 'not-logged-in' : 'key-decrypt-failed', {
    detail: keyError || `rows=${rows.length}, undecryptable=${bad.length}`,
  });
}

console.log(JSON.stringify({ ok: true, browser: BROWSER, count: cookies.length, youtubeCookies: yt.length, cookies }));
