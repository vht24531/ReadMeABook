/**
 * Component: In-place update / backup bridge (fork)
 * Documentation: documentation/features/self-update.md
 *
 * The app runs unprivileged and can't replace its own files. The root helper (rmab-maint, supervisord
 * program "maintenance") does the work; the app asks for it by writing a request file into
 * /app/config/maintenance and reads the helper's status from /app/.update/status.json.
 */

import { promises as fs } from 'fs';
import path from 'path';

export const MAINTENANCE_DIR = process.env.RMAB_MAINTENANCE_DIR || '/app/config/maintenance';
export const UPDATE_STATE_DIR = process.env.RMAB_UPDATE_STATE_DIR || '/app/.update';
export const BUILD_MANIFEST = process.env.RMAB_BUILD_MANIFEST || '/app/build-manifest.json';
export const UPDATE_REPO = process.env.RMAB_UPDATE_REPO || 'vht24531/ReadMeABook';
const GITHUB_API = (process.env.RMAB_UPDATE_API || 'https://api.github.com').replace(/\/+$/, '');

export const REQUEST_FILE = path.join(MAINTENANCE_DIR, 'request.json');
export const BACKUP_FILE = path.join(MAINTENANCE_DIR, 'backup.tar.gz');
export const RESTORE_FILE = path.join(MAINTENANCE_DIR, 'restore.tar.gz');
export const MAX_RESTORE_BYTES = 4 * 1024 ** 3;

/** The helper writes a heartbeat every minute; older than this = not running */
const HELPER_STALE_MS = 3 * 60_000;
const RELEASE_TAG_RE = /^build-\d{8}-[0-9a-f]{7,40}$/;

export type MaintenanceAction = 'update' | 'rollback' | 'backup' | 'restore';

export interface BuildInfo {
  appVersion?: string;
  commit?: string;
  buildDate?: string;
  components?: Record<string, string>;
}

export interface HelperStatus {
  state?: 'idle' | 'running' | 'done' | 'failed';
  action?: MaintenanceAction;
  step?: string | null;
  message?: string | null;
  error?: string | null;
  progress?: { done: number; total: number } | null;
  log?: string[];
  from?: { commit?: string; appVersion?: string };
  to?: { commit?: string; appVersion?: string };
  rollbackAvailable?: boolean;
  backupReadyAt?: string;
  heartbeat?: string;
  updatedAt?: string;
}

export interface LatestRelease {
  tag: string;
  commit: string;
  buildDate: string;
  appVersion?: string;
  url: string;
  notes: string;
}

export class MaintenanceError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Docker loses an in-place update when the container is recreated from its image */
export async function runningInDocker(): Promise<boolean> {
  try {
    await fs.access(process.env.RMAB_DOCKERENV || '/.dockerenv');
    return true;
  } catch {
    return false;
  }
}

export async function getInstalledBuild(): Promise<BuildInfo | null> {
  return readJson<BuildInfo>(BUILD_MANIFEST);
}

export async function getHelperStatus(): Promise<HelperStatus> {
  return (await readJson<HelperStatus>(path.join(UPDATE_STATE_DIR, 'status.json'))) ?? { state: 'idle' };
}

/** True when the root helper is running (it refreshes its heartbeat every minute) */
export function helperAlive(status: HelperStatus, now = Date.now()): boolean {
  const beat = Date.parse(status.heartbeat || status.updatedAt || '');
  return Number.isFinite(beat) && now - beat < HELPER_STALE_MS;
}

/** The fork's newest update build (a GitHub release tagged build-YYYYMMDD-<commit>) */
export async function getLatestRelease(fetchImpl: typeof fetch = fetch): Promise<LatestRelease | null> {
  const res = await fetchImpl(`${GITHUB_API}/repos/${UPDATE_REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'readmeabook' },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new MaintenanceError(`GitHub answered HTTP ${res.status}`, 502);
  const rel = (await res.json()) as { tag_name?: string; html_url?: string; body?: string; published_at?: string; name?: string };
  const tag = rel.tag_name || '';
  if (!RELEASE_TAG_RE.test(tag)) return null;
  const meta = /<!--\s*rmab-build\s+(\{[^]*?\})\s*-->/.exec(rel.body || '')?.[1];
  let parsed: { commit?: string; buildDate?: string; appVersion?: string } = {};
  try {
    parsed = meta ? JSON.parse(meta) : {};
  } catch {
    parsed = {};
  }
  const notes = (rel.body || '').replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 4000);
  return {
    tag,
    commit: parsed.commit || tag.split('-').at(-1)!,
    buildDate: parsed.buildDate || rel.published_at || '',
    appVersion: parsed.appVersion,
    url: rel.html_url || `https://github.com/${UPDATE_REPO}/releases/tag/${tag}`,
    notes,
  };
}

/** A newer build than the installed one? (by build date; same commit = not newer) */
export function isNewer(installed: BuildInfo | null, latest: LatestRelease | null): boolean {
  if (!installed?.commit || !latest) return false;
  if (latest.commit.startsWith(installed.commit) || installed.commit.startsWith(latest.commit)) return false;
  const a = Date.parse(installed.buildDate || '');
  const b = Date.parse(latest.buildDate);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return true;
  return b > a;
}

/** Hands an action to the root helper. Refused while another one runs or the helper isn't there. */
export async function requestAction(action: MaintenanceAction): Promise<void> {
  const status = await getHelperStatus();
  if (!helperAlive(status)) {
    throw new MaintenanceError('The update helper is not running in this container (images before the self-update feature lack it)', 409);
  }
  if (status.state === 'running') throw new MaintenanceError(`Another task is running (${status.action})`, 409);
  try {
    await fs.access(REQUEST_FILE);
    throw new MaintenanceError('A task was already requested and is about to start', 409);
  } catch (error) {
    if (error instanceof MaintenanceError) throw error;
  }
  await fs.mkdir(MAINTENANCE_DIR, { recursive: true });
  const tmp = `${REQUEST_FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ action, at: new Date().toISOString() }), { mode: 0o600 });
  await fs.rename(tmp, REQUEST_FILE);
}
