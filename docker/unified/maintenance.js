#!/usr/local/bin/node
/**
 * ReadMeABook maintenance helper (fork): in-place updates, rollback, backup and restore.
 * Documentation: documentation/features/self-update.md
 *
 * Runs as root under supervisord (program "maintenance", `rmab-maint daemon`). The app runs as the
 * unprivileged app user and cannot replace its own files, so it asks for work by writing
 * /app/config/maintenance/request.json ({ action: 'update' | 'rollback' | 'backup' | 'restore' })
 * and reads progress from /app/.update/status.json (root-owned, world-readable).
 *
 * The request is untrusted input: only the action is taken from it. An update installs the latest
 * release of the fork (never an older build than the installed one), every file sha256-checked
 * against the release manifest, and only into the fixed install units below. Backup and restore
 * use fixed files in the request folder; a restore archive is checked entry by entry.
 *
 * CLI (as root, e.g. `pct exec 120 -- rmab-maint status`):
 *   rmab-maint status | update [tag] | rollback | backup <file.tar.gz> | restore <file.tar.gz>
 */
'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- plain Node script run as root, outside the Next build */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { pipeline } = require('stream/promises');

const HELPER_VERSION = 1;
// LXC from the OCI image: the environment may lack /usr/local/bin (curl, pg tools and node live in the image PATH)
process.env.PATH = `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${process.env.PATH ? `:${process.env.PATH}` : ''}`;
const ROOT = process.env.RMAB_ROOT || '/';
const APP = path.join(ROOT, 'app');
const CHANNEL = path.join(APP, 'config/maintenance');
const REQUEST = path.join(CHANNEL, 'request.json');
const STATE = path.join(APP, '.update');
const STATUS = path.join(STATE, 'status.json');
const STAGE = path.join(STATE, 'stage');
const ROLLBACK = path.join(STATE, 'rollback');
const LOCK = path.join(STATE, 'lock');
const REPO = process.env.RMAB_UPDATE_REPO || 'vht24531/ReadMeABook';
const API = (process.env.RMAB_UPDATE_API || 'https://api.github.com').replace(/\/+$/, '');
const SUPERVISOR_CONF = '/etc/supervisor/conf.d/supervisord.conf';
const APP_URL = process.env.RMAB_APP_URL || 'http://127.0.0.1:3030';
const START_TIMEOUT_MS = Number(process.env.RMAB_UPDATE_START_TIMEOUT_MS) || 240_000;

const BACKUP_OUT = path.join(CHANNEL, 'backup.tar.gz');
const RESTORE_IN = path.join(CHANNEL, 'restore.tar.gz');
const HEARTBEAT_MS = 60_000;
const MAX_BACKUP_BYTES = 4 * 1024 ** 3;

const TAG_RE = /^build-\d{8}-[0-9a-f]{7,40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
/** Entries of /app that belong to the installation, not to a version */
const KEEP_IN_APP = new Set(['config', 'cache', '.update']);
/** Files outside /app that ship with every version (paths relative to /) */
const SYSTEM_UNITS = ['entrypoint.sh', 'etc/supervisor/conf.d/supervisord.conf', 'usr/local/bin/whisper-cli', 'usr/local/bin/rmab-maint'];
/** Big parts that ship as separate release assets, installed only when their version changes */
const COMPONENTS = {
  prowlarr: { units: ['opt/Prowlarr'], programs: ['prowlarr'] },
  ffmpeg: { units: ['usr/local/bin/ffmpeg', 'usr/local/bin/ffprobe', 'usr/local/share/ffmpeg/versions.json'], programs: [] },
};
/** The only paths a backup archive may contain */
const BACKUP_FILES = ['backup.json', 'db.dump', 'config/.secrets', 'config/prowlarr/config.xml', 'config/prowlarr/prowlarr.db'];
const SECRET_KEYS = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'CONFIG_ENCRYPTION_KEY'];

// ---------------------------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------------------------

const ACTIONS = ['update', 'rollback', 'backup', 'restore'];

/** Validates the app's request; returns { action } or throws. Nothing else is taken from it. */
function parseRequest(text) {
  let req;
  try { req = JSON.parse(text); } catch { throw new Error('request is not JSON'); }
  if (!req || typeof req !== 'object' || !ACTIONS.includes(req.action)) throw new Error('unknown action');
  return { action: req.action };
}

/** Checks a release manifest's shape; returns it or throws */
function validateManifest(m) {
  const fail = (why) => { throw new Error(`release manifest: ${why}`); };
  if (!m || m.schema !== 1) fail('unsupported schema');
  if (typeof m.commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(m.commit)) fail('bad commit');
  if (typeof m.buildDate !== 'string' || Number.isNaN(Date.parse(m.buildDate))) fail('bad build date');
  const asset = (a, what) => {
    if (!a || typeof a.name !== 'string' || !/^[\w.-]+\.tar\.gz$/.test(a.name)) fail(`bad ${what} asset name`);
    if (!SHA256_RE.test(a.sha256 || '')) fail(`bad ${what} sha256`);
    if (!Number.isFinite(a.size) || a.size <= 0) fail(`bad ${what} size`);
  };
  asset(m.assets?.app, 'app');
  for (const [name, c] of Object.entries(m.components || {})) {
    if (!COMPONENTS[name]) fail(`unknown component ${name}`);
    if (typeof c.version !== 'string' || !c.version) fail(`component ${name} has no version`);
    asset(c.asset, name);
  }
  if (!m.requires || typeof m.requires !== 'object') fail('no requirements');
  return m;
}

/** What this container provides, for checkCompat */
function systemInfo() {
  const osRelease = readText('/etc/os-release') || '';
  const pgDir = '/usr/lib/postgresql';
  return {
    arch: process.arch,
    os: /^VERSION_CODENAME=(.*)$/m.exec(osRelease)?.[1]?.trim() || 'unknown',
    node: process.versions.node.split('.')[0],
    postgres: fs.existsSync(pgDir) ? fs.readdirSync(pgDir) : [],
    helper: HELPER_VERSION,
    packages: installedPackages(),
  };
}

/** Names of the Debian packages in this container */
function installedPackages() {
  const r = spawnSync('dpkg-query', ['-W', '-f', '${Package}\\n'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split('\n').filter(Boolean).sort() : [];
}

/** Reasons the release can't be installed in place here (empty = compatible) */
function checkCompat(requires, sys) {
  const problems = [];
  if (requires.arch && requires.arch !== sys.arch) problems.push(`built for ${requires.arch}, this container is ${sys.arch}`);
  if (requires.os && requires.os !== sys.os) problems.push(`needs Debian ${requires.os} (this container has ${sys.os})`);
  if (requires.node && String(requires.node) !== String(sys.node)) problems.push(`needs Node.js ${requires.node} (this container has ${sys.node})`);
  const pg = [].concat(requires.postgres || []).map(String);
  if (pg.length && !pg.some((v) => sys.postgres.includes(v))) problems.push(`needs PostgreSQL ${pg.join('/')} (this container has ${sys.postgres.join('/') || 'none'})`);
  if (Number(requires.helper) > sys.helper) problems.push(`needs a newer updater (${requires.helper}, this container has ${sys.helper})`);
  const have = new Set(sys.packages || []);
  const missing = (requires.packages || []).filter((p) => !have.has(p));
  if (missing.length) problems.push(`needs system packages this container doesn't have (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''})`);
  return problems;
}

/** Components whose version differs between the installed build and the release */
function changedComponents(installed, manifest) {
  return Object.keys(manifest.components || {}).filter((n) => manifest.components[n].version !== installed?.components?.[n]);
}

/** Reads the three app secrets from a .secrets file; ignores anything else, rejects odd values */
function parseSecrets(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Z_]+)="?([A-Za-z0-9+/=_-]{16,256})"?\s*$/.exec(line.trim());
    if (m && SECRET_KEYS.includes(m[1])) out[m[1]] = m[2];
  }
  for (const k of SECRET_KEYS) if (!out[k]) throw new Error(`backup: .secrets has no valid ${k}`);
  return out;
}

/** Rewrites KEY=... / KEY="..." lines of an env-style file; keys not present are appended */
function replaceEnvValues(text, values, quote) {
  const seen = new Set();
  const lines = text.split('\n').map((line) => {
    const m = /^([A-Z_]+)=/.exec(line);
    if (m && m[1] in values) { seen.add(m[1]); return quote ? `${m[1]}="${values[m[1]]}"` : `${m[1]}=${values[m[1]]}`; }
    return line;
  });
  for (const [k, v] of Object.entries(values)) if (!seen.has(k)) lines.splice(lines.length - (lines.at(-1) === '' ? 1 : 0), 0, quote ? `${k}="${v}"` : `${k}=${v}`);
  return lines.join('\n');
}

/** Checks `tar -tvzf` output: only the known backup files, regular files only, size capped */
function validateBackupListing(verbose) {
  const names = [];
  let bytes = 0;
  for (const line of verbose.split('\n').filter(Boolean)) {
    const fields = line.split(/\s+/);
    const name = fields.slice(5).join(' ').replace(/^\.\//, '');
    if (line[0] !== '-' || !BACKUP_FILES.includes(name)) throw new Error(`backup contains an unexpected entry: ${name || line}`);
    if (names.includes(name)) throw new Error(`backup contains ${name} twice`);
    bytes += Number(fields[2]) || 0;
    names.push(name);
  }
  if (bytes > MAX_BACKUP_BYTES) throw new Error('backup is too large');
  for (const need of ['backup.json', 'db.dump', 'config/.secrets']) if (!names.includes(need)) throw new Error(`backup has no ${need}`);
  return names;
}

// ---------------------------------------------------------------------------------------------
// Files: install units are swapped by rename (same filesystem), journaled for rollback
// ---------------------------------------------------------------------------------------------

function move(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    // Another filesystem (e.g. Docker overlay): copy with owners and modes, then remove
    execFileSync('cp', ['-a', src, dst]);
    fs.rmSync(src, { recursive: true, force: true });
  }
}

/** Units of a new app tree: every /app entry it has, plus old entries it no longer has */
function appUnits(newRoot) {
  const fresh = fs.readdirSync(path.join(newRoot, 'app')).filter((e) => !KEEP_IN_APP.has(e));
  const old = fs.existsSync(APP) ? fs.readdirSync(APP).filter((e) => !KEEP_IN_APP.has(e) && !fresh.includes(e)) : [];
  return [...fresh.map((e) => `app/${e}`), ...old.map((e) => ({ remove: `app/${e}` }))];
}

/**
 * Installs units from newRoot into ROOT, moving what they replace into backupRoot. Every step is
 * appended to journal.units (and saved) before it happens, so a crash can be rolled back.
 */
function installUnits(units, newRoot, backupRoot, journal, save) {
  for (const unit of units) {
    const rel = typeof unit === 'string' ? unit : unit.remove;
    const dst = path.join(ROOT, rel);
    const bak = path.join(backupRoot, rel);
    const hadOld = fs.existsSync(dst) || isSymlink(dst);
    const entry = { rel, hadOld, removeOnly: typeof unit !== 'string', done: false };
    journal.units.push(entry);
    save();
    if (hadOld) move(dst, bak);
    if (!entry.removeOnly) move(path.join(newRoot, rel), dst);
    entry.done = true;
    save();
  }
}

/** Puts back what installUnits replaced, newest first */
function revertUnits(journal, backupRoot) {
  for (const entry of [...journal.units].reverse()) {
    const dst = path.join(ROOT, entry.rel);
    const bak = path.join(backupRoot, entry.rel);
    if (!entry.removeOnly && (fs.existsSync(bak) || !entry.hadOld)) fs.rmSync(dst, { recursive: true, force: true });
    if (entry.hadOld && (fs.existsSync(bak) || isSymlink(bak))) move(bak, dst);
  }
}

function isSymlink(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/** Reads a regular file without following a symlink (the app user owns /app/config) */
function readNoFollow(p, maxBytes = MAX_BACKUP_BYTES) {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${p} is not a regular file`);
    if (st.size > maxBytes) throw new Error(`${p} is too large`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Replaces dst with data via a new file + rename, so a symlink planted at dst is replaced, not followed */
function writeReplace(dst, data, { uid, gid, mode = 0o600 } = {}) {
  const tmp = `${dst}.rmab-${crypto.randomBytes(6).toString('hex')}`;
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeFileSync(fd, data);
    if (uid !== undefined) fs.fchownSync(fd, uid, gid);
    fs.fchmodSync(fd, mode);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, dst);
}

/** A real directory owned by uid:gid at p (a symlink or file planted there is removed first) */
function ensureOwnedDir(p, uid, gid, mode) {
  let st = null;
  try { st = fs.lstatSync(p); } catch { /* absent */ }
  if (st && !st.isDirectory()) fs.rmSync(p, { force: true });
  fs.mkdirSync(p, { recursive: true });
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fchownSync(fd, uid, gid); fs.fchmodSync(fd, mode); } finally { fs.closeSync(fd); }
}

function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

function readJson(p) {
  const t = readText(p);
  return t === null ? null : JSON.parse(t);
}

function writeJsonAtomic(p, value, mode = 0o600) {
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode });
  fs.renameSync(tmp, p);
}

// ---------------------------------------------------------------------------------------------
// Status, lock, environment
// ---------------------------------------------------------------------------------------------

let status = null;

function ensureState() {
  fs.mkdirSync(STATE, { recursive: true, mode: 0o711 });
  fs.chmodSync(STATE, 0o711);
}

function loadStatus() {
  try { status = readJson(STATUS) || { state: 'idle' }; } catch { status = { state: 'idle' }; }
  return status;
}

function setStatus(patch) {
  status = { ...(status || loadStatus()), ...patch, updatedAt: new Date().toISOString() };
  ensureState();
  writeJsonAtomic(STATUS, status, 0o644);
}

function log(message) {
  const line = `${new Date().toISOString().slice(11, 19)} ${message}`;
  console.log(`[Maintenance] ${message}`);
  const lines = [...(status?.log || []), line].slice(-60);
  setStatus({ log: lines });
}

function step(name, message) {
  setStatus({ step: name });
  log(message);
}

function takeLock() {
  ensureState();
  try {
    const pid = Number(readText(LOCK));
    if (pid && pid !== process.pid) {
      try { process.kill(pid, 0); throw new Error(`another maintenance task is running (pid ${pid})`); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
  } catch (e) { if (e.message.startsWith('another')) throw e; }
  fs.writeFileSync(LOCK, String(process.pid));
}

function releaseLock() {
  try { if (Number(readText(LOCK)) === process.pid) fs.unlinkSync(LOCK); } catch { /* gone */ }
}

/** DATABASE_URL and friends, as the entrypoint wrote them */
function containerEnv() {
  const env = { ...process.env };
  for (const line of (readText('/etc/environment') || '').split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m && !(m[1] in process.env)) env[m[1]] = m[2];
  }
  return env;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', env: containerEnv(), maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.status !== 0) {
    const out = `${r.stderr || ''}${r.stdout || ''}`.trim().split('\n').slice(-5).join(' | ');
    throw new Error(`${path.basename(cmd)} ${args[0] || ''} failed (${r.status ?? r.signal}): ${out}`);
  }
  return r.stdout;
}

function supervisor(...args) {
  const r = spawnSync('supervisorctl', ['-c', SUPERVISOR_CONF, ...args], { encoding: 'utf8' });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  // "already started" / "not running" are the state we asked for, not a failure
  const bad = out.split('\n').filter((l) => /ERROR|refused|no such/i.test(l) && !/already started|not running/i.test(l));
  if (r.status !== 0 && bad.length) throw new Error(`supervisorctl ${args.join(' ')}: ${bad.join(' | ').trim()}`);
  if (r.error) throw r.error;
  return out;
}

// ---------------------------------------------------------------------------------------------
// GitHub release
// ---------------------------------------------------------------------------------------------

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'readmeabook-updater' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

async function getRelease(tag) {
  const rel = await getJson(`${API}/repos/${REPO}/releases/${tag ? `tags/${encodeURIComponent(tag)}` : 'latest'}`);
  if (!TAG_RE.test(rel.tag_name || '')) throw new Error(`release ${rel.tag_name} is not an update build`);
  const assets = new Map((rel.assets || []).map((a) => [a.name, a.browser_download_url]));
  const manifestUrl = assets.get('manifest.json');
  if (!manifestUrl) throw new Error(`release ${rel.tag_name} has no manifest.json`);
  const manifest = validateManifest(await getJson(manifestUrl));
  return { tag: rel.tag_name, assets, manifest };
}

/**
 * Downloads with curl (follows GitHub's redirect to its asset storage, retries) and checks the
 * sha256 and size afterwards. Node's fetch is avoided here: its stream can crash the whole process
 * when a server closes the connection while the download waits on the disk (undici assertion).
 */
async function download(url, dest, expect, onBytes) {
  const { spawn } = require('child_process');
  fs.rmSync(dest, { force: true });
  const curl = spawn('curl', ['-fsSL', '--retry', '3', '--retry-delay', '5', '--connect-timeout', '30', '--max-time', '3600', '-o', dest, url], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  curl.stderr.on('data', (d) => { stderr = `${stderr}${d}`.slice(-500); });
  let reported = 0;
  const timer = setInterval(() => {
    try {
      const size = fs.statSync(dest).size;
      if (size > reported) { onBytes(size - reported); reported = size; }
    } catch { /* not created yet */ }
  }, 1000);
  const code = await new Promise((resolve) => curl.on('close', resolve));
  clearInterval(timer);
  if (code !== 0) throw new Error(`download ${expect.name} failed (curl ${code}): ${stderr.trim() || 'no details'}`);
  fs.chmodSync(dest, 0o600);
  const size = fs.statSync(dest).size;
  if (size > reported) onBytes(size - reported);
  if (size !== expect.size) throw new Error(`${expect.name}: size ${size} instead of ${expect.size}`);
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(dest), hash);
  const got = hash.digest('hex');
  if (got !== expect.sha256) throw new Error(`${expect.name}: checksum mismatch (got ${got.slice(0, 12)}…, expected ${expect.sha256.slice(0, 12)}…)`);
}

// ---------------------------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------------------------

function dumpDatabase(file) {
  const url = containerEnv().DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  run('pg_dump', ['-Fc', '--no-owner', '-f', file, url]);
}

function restoreDatabase(file) {
  const url = containerEnv().DATABASE_URL;
  run('psql', [url, '-v', 'ON_ERROR_STOP=1', '-q', '-c', 'DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;']);
  run('pg_restore', ['--no-owner', '--single-transaction', '--exit-on-error', '-d', url, file]);
}

function migrateDatabase() {
  run(path.join(APP, 'db-migrate.sh'), [], { cwd: APP, env: { ...containerEnv(), DB_MIGRATE_STRICT: 'true' } });
}

// ---------------------------------------------------------------------------------------------
// App start check
// ---------------------------------------------------------------------------------------------

/** supervisord's state of the app program (RUNNING, STARTING, BACKOFF, FATAL, ...) */
function appProgramState() {
  const r = spawnSync('supervisorctl', ['-c', SUPERVISOR_CONF, 'status', 'app'], { encoding: 'utf8' });
  return /^app\s+(\w+)/m.exec(r.stdout || '')?.[1] ?? null;
}

/** PIDs of running app-start.sh wrappers (a new one each time supervisord restarts the app) */
function appWrapperPids() {
  const pids = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').includes('/app/app-start.sh')) pids.push(entry);
    } catch { /* gone */ }
  }
  return pids;
}

async function waitForApp(commit) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  let last = 'not answering';
  const wrappers = new Set();
  while (Date.now() < deadline) {
    // A version that can't start crash-loops: supervisord starts a new app-start.sh each time.
    // Give up after the third restart instead of waiting out the timeout.
    if (appProgramState() === 'FATAL') throw new Error('ReadMeABook exits right after starting (see the container log)');
    for (const pid of appWrapperPids()) wrappers.add(pid);
    if (wrappers.size >= 4) throw new Error('ReadMeABook keeps exiting right after starting (see the container log)');
    try {
      const health = await fetch(`${APP_URL}/api/health`, { signal: AbortSignal.timeout(5000) });
      if (health.ok) {
        const v = await (await fetch(`${APP_URL}/api/version`, { signal: AbortSignal.timeout(5000) })).json();
        if (!commit || String(v.commit || '').startsWith(commit.slice(0, 7))) return;
        last = `answers with version ${v.commit}`;
      } else last = `health HTTP ${health.status}`;
    } catch (e) { last = e.message; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`ReadMeABook did not come back within ${Math.round(START_TIMEOUT_MS / 1000)} s (${last})`);
}

// ---------------------------------------------------------------------------------------------
// Update / rollback
// ---------------------------------------------------------------------------------------------

function installed() {
  return readJson(path.join(APP, 'build-manifest.json'));
}

function short(commit) {
  return String(commit || 'unknown').slice(0, 7);
}

function saveJournal(journal) {
  writeJsonAtomic(path.join(ROLLBACK, 'journal.json'), journal);
}

async function update(tag) {
  const current = installed();
  if (!current) throw new Error('this build has no build-manifest.json (not an updatable build)');
  setStatus({ state: 'running', action: 'update', step: 'check', error: null, message: null, log: [], startedAt: new Date().toISOString(), progress: null });
  step('check', `Looking up ${tag ? `release ${tag}` : 'the latest release'} of ${REPO}`);
  const release = await getRelease(tag);
  const m = release.manifest;
  setStatus({ tag: release.tag, from: { commit: current.commit, appVersion: current.appVersion }, to: { commit: m.commit, appVersion: m.appVersion } });
  if (m.commit === current.commit) {
    setStatus({ state: 'done', step: null, message: `Already on the latest version (${short(m.commit)})` });
    return;
  }
  if (!tag && Date.parse(m.buildDate) <= Date.parse(current.buildDate)) {
    setStatus({ state: 'done', step: null, message: `The latest release (${short(m.commit)}) is not newer than this version (${short(current.commit)})` });
    return;
  }
  const problems = checkCompat(m.requires, systemInfo());
  if (problems.length) throw new Error(`can't update in place: ${problems.join('; ')}. Use Backup → new container → restore.`);
  const comps = changedComponents(current, m);
  const assets = [m.assets.app, ...comps.map((c) => m.components[c].asset)];
  const total = assets.reduce((s, a) => s + a.size, 0);
  const free = fs.statfsSync(APP);
  if (free.bavail * free.bsize < total * 4 + 512 * 1024 * 1024) throw new Error(`not enough disk space (need about ${Math.ceil((total * 4) / 1e9 + 0.5)} GB free)`);

  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(path.join(STAGE, 'dl'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(STAGE, 'new'), { recursive: true, mode: 0o755 });
  step('download', `Downloading ${short(m.commit)} (${(total / 1e6).toFixed(0)} MB${comps.length ? `, incl. ${comps.join(', ')}` : ''})`);
  let done = 0;
  let lastReport = 0;
  for (const a of assets) {
    const url = release.assets.get(a.name);
    if (!url) throw new Error(`release has no ${a.name}`);
    await download(url, path.join(STAGE, 'dl', a.name), a, (n) => {
      done += n;
      if (Date.now() - lastReport > 1000) { lastReport = Date.now(); setStatus({ progress: { done, total } }); }
    });
  }
  setStatus({ progress: { done: total, total } });

  step('extract', 'Unpacking and checking the files');
  for (const a of assets) run('tar', ['-xzf', path.join(STAGE, 'dl', a.name), '-C', path.join(STAGE, 'new')]);
  const fresh = readJson(path.join(STAGE, 'new/app/build-manifest.json'));
  if (fresh?.commit !== m.commit || !fs.existsSync(path.join(STAGE, 'new/app/server.js'))) throw new Error('the downloaded app does not match the release');
  for (const c of comps) for (const u of COMPONENTS[c].units) if (!fs.existsSync(path.join(STAGE, 'new', u))) throw new Error(`component ${c} is missing ${u}`);

  const programs = ['app', ...comps.flatMap((c) => COMPONENTS[c].programs)];
  step('backup', 'Stopping ReadMeABook and backing up the database');
  supervisor('stop', ...programs);
  fs.rmSync(ROLLBACK, { recursive: true, force: true });
  fs.mkdirSync(path.join(ROLLBACK, 'files'), { recursive: true, mode: 0o700 });
  try {
    dumpDatabase(path.join(ROLLBACK, 'db.dump'));
  } catch (error) {
    supervisor('start', ...programs);
    throw error;
  }
  const journal = { state: 'installing', from: current, to: { commit: m.commit, appVersion: m.appVersion, buildDate: m.buildDate }, tag: release.tag, units: [], programs, migrated: false, at: new Date().toISOString() };
  saveJournal(journal);

  try {
    step('install', 'Installing the new version');
    const units = [...appUnits(path.join(STAGE, 'new')), ...SYSTEM_UNITS.filter((u) => fs.existsSync(path.join(STAGE, 'new', u))), ...comps.flatMap((c) => COMPONENTS[c].units)];
    installUnits(units, path.join(STAGE, 'new'), path.join(ROLLBACK, 'files'), journal, () => saveJournal(journal));

    step('migrate', 'Updating the database');
    journal.migrated = true;
    saveJournal(journal);
    migrateDatabase();

    step('start', 'Starting the new version');
    supervisor('start', ...journal.programs);
    await waitForApp(m.commit);
  } catch (error) {
    log(`Update failed: ${error.message}`);
    step('rollback', `Going back to ${short(current.commit)}`);
    await revert(journal);
    throw new Error(`${error.message}. Rolled back to ${short(current.commit)}; nothing was lost.`);
  }

  journal.state = 'complete';
  saveJournal(journal);
  fs.rmSync(STAGE, { recursive: true, force: true });
  setStatus({ state: 'done', step: null, progress: null, message: `Updated from ${short(current.commit)} to ${short(m.commit)}`, rollbackAvailable: true, finishedAt: new Date().toISOString() });
  log('Update complete');
  try { supervisor('reread'); supervisor('update'); } catch (e) { log(`supervisor reload: ${e.message}`); }
}

/** Undo an installation from its journal: files, database, programs (offline: container start, no supervisord yet) */
async function revert(journal, { offline = false } = {}) {
  if (!offline) try { supervisor('stop', ...journal.programs); } catch { /* may already be stopped */ }
  revertUnits(journal, path.join(ROLLBACK, 'files'));
  if (journal.migrated) restoreDatabase(path.join(ROLLBACK, 'db.dump'));
  if (!offline) {
    supervisor('start', ...journal.programs);
    await waitForApp(journal.from.commit);
  }
  fs.rmSync(ROLLBACK, { recursive: true, force: true });
  fs.rmSync(STAGE, { recursive: true, force: true });
}

async function rollback() {
  const journal = readJson(path.join(ROLLBACK, 'journal.json'));
  if (!journal || journal.state !== 'complete') throw new Error('there is no previous version to go back to');
  setStatus({ state: 'running', action: 'rollback', step: 'rollback', error: null, message: null, log: [], progress: null, startedAt: new Date().toISOString() });
  log(`Going back from ${short(journal.to.commit)} to ${short(journal.from.commit)} (database as it was before the update)`);
  journal.migrated = true; // the previous version gets its own database back
  await revert(journal);
  setStatus({ state: 'done', step: null, message: `Back on ${short(journal.from.commit)}`, rollbackAvailable: false, finishedAt: new Date().toISOString() });
  log('Rollback complete');
  try { supervisor('reread'); supervisor('update'); } catch (e) { log(`supervisor reload: ${e.message}`); }
}

/** After a crash mid-install (power loss, container stop) put the old version back */
async function recoverInterrupted({ offline = false } = {}) {
  const journal = readJson(path.join(ROLLBACK, 'journal.json'));
  if (journal?.state !== 'installing') return;
  setStatus({ state: 'running', action: 'rollback', step: 'rollback', error: null });
  log('An update was interrupted: restoring the previous version');
  await revert(journal, { offline });
  setStatus({ state: 'failed', step: null, error: `The update to ${short(journal.to.commit)} was interrupted; the previous version was restored.`, rollbackAvailable: false });
}

// ---------------------------------------------------------------------------------------------
// Backup / restore (CLI; the app's own backup download writes the same format)
// ---------------------------------------------------------------------------------------------

/** Writes a backup archive: database dump, .secrets, Prowlarr's settings and indexers */
function backup(file, { owner } = {}) {
  ensureState();
  const tmp = fs.mkdtempSync(path.join(STATE, 'backup-'));
  try {
    dumpDatabase(path.join(tmp, 'db.dump'));
    const cur = installed();
    fs.writeFileSync(path.join(tmp, 'backup.json'), JSON.stringify({ schema: 1, createdAt: new Date().toISOString(), commit: cur?.commit, appVersion: cur?.appVersion }, null, 2));
    fs.mkdirSync(path.join(tmp, 'config/prowlarr'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'config/.secrets'), readNoFollow(path.join(APP, 'config/.secrets'), 64 * 1024));
    const prowlarr = path.join(APP, 'config/prowlarr');
    if (fs.existsSync(path.join(prowlarr, 'prowlarr.db'))) {
      // Prowlarr writes its SQLite database with a WAL: stop it for the copy so the file is whole
      let stopped = false;
      try { supervisor('stop', 'prowlarr'); stopped = true; } catch { /* not running under supervisord */ }
      try {
        for (const f of ['config.xml', 'prowlarr.db']) {
          if (fs.existsSync(path.join(prowlarr, f))) fs.writeFileSync(path.join(tmp, 'config/prowlarr', f), readNoFollow(path.join(prowlarr, f)));
        }
      } finally {
        if (stopped) supervisor('start', 'prowlarr');
      }
    }
    const files = ['db.dump', 'backup.json', ...BACKUP_FILES.filter((f) => f.startsWith('config/') && fs.existsSync(path.join(tmp, f)))];
    // Built in the root-only state folder, then renamed into place: the destination folder may be
    // writable by the app user, and a rename replaces a planted symlink instead of writing through it
    const out = path.join(STATE, `backup-${process.pid}.tar.gz`);
    run('tar', ['-czf', out, '--owner=0', '--group=0', '-C', tmp, ...files]);
    fs.chmodSync(out, 0o600);
    if (owner) fs.chownSync(out, owner.uid, owner.gid);
    fs.renameSync(out, file);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function restore(file) {
  ensureState();
  const tmp = fs.mkdtempSync(path.join(STATE, 'restore-'));
  try {
    // Work on our own copy, read without following links: the app user can write the request folder
    const archive = path.join(tmp, 'backup.tar.gz');
    fs.writeFileSync(archive, readNoFollow(file), { mode: 0o600 });
    const names = validateBackupListing(run('tar', ['-tvzf', archive]));
    run('tar', ['-xzf', archive, '-C', tmp, '--no-same-owner', '--no-same-permissions', ...names]);
    const meta = JSON.parse(fs.readFileSync(path.join(tmp, 'backup.json'), 'utf8'));
    if (meta.schema !== 1) throw new Error('unsupported backup format');
    const secrets = parseSecrets(fs.readFileSync(path.join(tmp, 'config/.secrets'), 'utf8'));
    log(`Restoring the backup from ${meta.createdAt} (version ${short(meta.commit)})`);

    const programs = ['app', 'prowlarr'];
    supervisor('stop', ...programs);
    const safety = path.join(STATE, 'before-restore.tar.gz');
    backup(safety);
    log(`The data it replaces is saved in ${safety}`);
    restoreDatabase(path.join(tmp, 'db.dump'));

    // Secrets: keep this container's database password, take the backup's app keys
    const owner = fs.statSync(path.join(APP, 'config'));
    const ids = { uid: owner.uid, gid: owner.gid };
    const secretsFile = path.join(APP, 'config/.secrets');
    let current = '';
    try { current = readNoFollow(secretsFile, 64 * 1024).toString('utf8'); } catch { /* none yet */ }
    writeReplace(secretsFile, replaceEnvValues(current, secrets, true), { mode: 0o600 });
    writeReplace('/etc/environment', replaceEnvValues(readText('/etc/environment') || '', secrets, false), { mode: 0o644 });
    const prowlarrFiles = names.filter((n) => n.startsWith('config/prowlarr/'));
    if (prowlarrFiles.length) {
      const prowlarrDir = path.join(APP, 'config/prowlarr');
      ensureOwnedDir(prowlarrDir, owner.uid, owner.gid, 0o755);
      if (prowlarrFiles.includes('config/prowlarr/prowlarr.db')) for (const f of ['prowlarr.db-wal', 'prowlarr.db-shm']) fs.rmSync(path.join(prowlarrDir, f), { force: true });
      for (const n of prowlarrFiles) writeReplace(path.join(APP, n), fs.readFileSync(path.join(tmp, n)), { ...ids, mode: 0o644 });
    }

    migrateDatabase();
    // The app reads its secrets at start from the environment supervisord passes on
    supervisor('start', ...programs);
    await waitForApp(null);
    log('Restore complete: ReadMeABook is running with the restored data.');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Build manifest (written at image build time)
// ---------------------------------------------------------------------------------------------

function writeBuildManifest(appVersion, commit, buildDate) {
  const sys = systemInfo();
  const ffmpeg = /ffmpeg version (\S+)/.exec(run('/usr/local/bin/ffmpeg', ['-version']))?.[1];
  const prowlarr = readText('/opt/Prowlarr/.rmab-version')?.trim();
  const manifest = {
    schema: 1,
    appVersion,
    commit,
    buildDate,
    requires: { arch: sys.arch, os: sys.os, node: sys.node, postgres: sys.postgres, helper: HELPER_VERSION, packages: sys.packages },
    components: { ...(prowlarr ? { prowlarr } : {}), ...(ffmpeg ? { ffmpeg } : {}) },
  };
  fs.writeFileSync(path.join(APP, 'build-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify(manifest));
}

// ---------------------------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------------------------

async function task(fn) {
  takeLock();
  try {
    await fn();
  } catch (error) {
    setStatus({ state: 'failed', step: null, progress: null, error: error.message, finishedAt: new Date().toISOString() });
    console.error(`[Maintenance] ${error.message}`);
    throw error;
  } finally {
    releaseLock();
  }
}

async function backupForApp() {
  setStatus({ state: 'running', action: 'backup', step: 'backup', error: null, message: null, log: [], progress: null, startedAt: new Date().toISOString() });
  const owner = fs.statSync(CHANNEL);
  backup(BACKUP_OUT, { owner });
  setStatus({ state: 'done', step: null, message: 'Backup ready', backupReadyAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
}

async function restoreForApp() {
  setStatus({ state: 'running', action: 'restore', step: 'restore', error: null, message: null, log: [], progress: null, startedAt: new Date().toISOString() });
  try {
    await restore(RESTORE_IN);
  } finally {
    fs.rmSync(RESTORE_IN, { force: true });
  }
  setStatus({ state: 'done', step: null, message: 'Backup restored', finishedAt: new Date().toISOString() });
}

function takeRequest() {
  let fd;
  try {
    fd = fs.openSync(REQUEST, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4096) throw new Error('request is not a small regular file');
    return parseRequest(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
    fs.rmSync(REQUEST, { force: true });
  }
}

async function daemon() {
  // A bug in a task must be visible on the System tab, not just a silent helper restart
  process.on('uncaughtException', (error) => {
    console.error('[Maintenance] crashed:', error);
    try { setStatus({ state: 'failed', step: null, error: `The update helper crashed: ${error.message}` }); } catch { /* nothing more to do */ }
    process.exit(1);
  });
  ensureState();
  const cfg = fs.statSync(path.join(APP, 'config'));
  ensureOwnedDir(CHANNEL, cfg.uid, cfg.gid, 0o700);
  loadStatus();
  if (status.state === 'running') setStatus({ state: 'failed', step: null, error: 'Interrupted (the container or the helper restarted)' });
  try { await task(recoverInterrupted); } catch { /* reported in status */ }
  console.log(`[Maintenance] ready (updates from github.com/${REPO})`);
  const handlers = { update: () => update(), rollback, backup: backupForApp, restore: restoreForApp };
  let beat = 0;
  for (;;) {
    if (Date.now() - beat > HEARTBEAT_MS) { beat = Date.now(); setStatus({ helper: HELPER_VERSION, heartbeat: new Date().toISOString() }); }
    let req = null;
    try { req = takeRequest(); } catch (error) { setStatus({ state: 'failed', error: `Bad request: ${error.message}` }); }
    if (req) {
      try {
        await task(handlers[req.action]);
      } catch { /* reported in status */ }
      beat = 0;
      // Pick up a new helper version (installed with the app) by letting supervisord restart us
      if (status.state === 'done' && req.action === 'update') process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function main(argv) {
  const [cmd, arg] = argv;
  switch (cmd) {
    case 'daemon': return daemon();
    case 'status': console.log(JSON.stringify({ installed: installed(), status: loadStatus() }, null, 2)); return;
    case 'update': if (arg && !TAG_RE.test(arg)) throw new Error('invalid tag'); return task(() => update(arg));
    case 'rollback': return task(rollback);
    case 'backup': if (!arg) throw new Error('usage: rmab-maint backup <file.tar.gz>'); backup(path.resolve(arg)); console.log(`Backup written to ${path.resolve(arg)}`); return;
    case 'restore': if (!arg) throw new Error('usage: rmab-maint restore <file.tar.gz>'); return task(async () => { setStatus({ state: 'running', action: 'restore', log: [] }); await restore(path.resolve(arg)); setStatus({ state: 'done', message: 'Backup restored' }); });
    case 'recover-offline': return task(() => recoverInterrupted({ offline: true }));
    case 'write-build-manifest': return writeBuildManifest(...argv.slice(1));
    default: throw new Error('usage: rmab-maint status | update [tag] | rollback | backup <file> | restore <file>');
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = {
  HELPER_VERSION, TAG_RE, COMPONENTS, SYSTEM_UNITS, BACKUP_FILES,
  parseRequest, validateManifest, checkCompat, changedComponents, parseSecrets, replaceEnvValues,
  validateBackupListing, appUnits, installUnits, revertUnits,
};
