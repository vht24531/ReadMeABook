/**
 * In-place updater (docker/unified/maintenance.js): request parsing, manifest checks, compatibility,
 * backup archive checks, secrets handling and the journaled file swap with rollback.
 * Documentation: documentation/features/self-update.md
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

type Maint = {
  parseRequest(text: string): { action: string };
  validateManifest(m: unknown): unknown;
  checkCompat(requires: Record<string, unknown>, sys: Record<string, unknown>): string[];
  changedComponents(installed: unknown, manifest: unknown): string[];
  parseSecrets(text: string): Record<string, string>;
  replaceEnvValues(text: string, values: Record<string, string>, quote: boolean): string;
  validateBackupListing(verbose: string): string[];
  installUnits(units: (string | { remove: string })[], newRoot: string, backupRoot: string, journal: { units: unknown[] }, save: () => void): void;
  revertUnits(journal: { units: unknown[] }, backupRoot: string): void;
  appUnits(newRoot: string): (string | { remove: string })[];
};

let tmp: string;
let maint: Maint;

function load(root: string): Maint {
  process.env.RMAB_ROOT = root;
  const p = require.resolve('../../docker/unified/maintenance.js');
  delete require.cache[p];
  return require(p) as Maint;
}

const sha = 'a'.repeat(64);
const manifest = (over: Record<string, unknown> = {}) => ({
  schema: 1,
  commit: 'abc1234',
  buildDate: '2026-12-03T10:00:00Z',
  appVersion: '1.3.0-fork',
  requires: { arch: 'x64', os: 'bookworm', node: '24', postgres: ['16'], helper: 1, packages: ['postgresql-16'] },
  assets: { app: { name: 'app.tar.gz', sha256: sha, size: 10 } },
  components: { prowlarr: { version: '3.1.0', asset: { name: 'prowlarr.tar.gz', sha256: sha, size: 5 } } },
  ...over,
});
const sys = { arch: 'x64', os: 'bookworm', node: '24', postgres: ['16'], helper: 1, packages: ['postgresql-16', 'redis-server'] };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rmab-maint-'));
  maint = load(tmp);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  delete process.env.RMAB_ROOT;
});

describe('parseRequest', () => {
  it('accepts the four actions and keeps nothing else from the request', () => {
    for (const action of ['update', 'rollback', 'backup', 'restore']) {
      expect(maint.parseRequest(JSON.stringify({ action, tag: 'build-20200101-deadbee', url: 'http://evil' }))).toEqual({ action });
    }
  });

  it.each(['', 'null', '[]', '{"action":"shell"}', '{"action":"update; rm -rf /"}', 'not json'])('rejects %s', (text) => {
    expect(() => maint.parseRequest(text)).toThrow();
  });
});

describe('validateManifest', () => {
  it('accepts a well-formed manifest', () => {
    expect(() => maint.validateManifest(manifest())).not.toThrow();
  });

  it.each([
    ['unknown schema', { schema: 2 }],
    ['a bad commit', { commit: '../../etc' }],
    ['a bad build date', { buildDate: 'yesterday' }],
    ['an asset name with a path', { assets: { app: { name: '../app.tar.gz', sha256: sha, size: 1 } } }],
    ['a short checksum', { assets: { app: { name: 'app.tar.gz', sha256: 'abc', size: 1 } } }],
    ['an unknown component', { components: { node: { version: '1', asset: { name: 'n.tar.gz', sha256: sha, size: 1 } } } }],
    ['no requirements', { requires: null }],
  ])('rejects %s', (_label, over) => {
    expect(() => maint.validateManifest(manifest(over))).toThrow(/release manifest/);
  });
});

describe('checkCompat', () => {
  it('is empty when the container has what the release needs', () => {
    expect(maint.checkCompat(manifest().requires, sys)).toEqual([]);
  });

  it('names each thing that differs', () => {
    const problems = maint.checkCompat(
      { arch: 'arm64', os: 'trixie', node: '26', postgres: ['17'], helper: 2, packages: ['postgresql-17', 'libfoo'] },
      sys,
    );
    expect(problems.join(' | ')).toMatch(/arm64.*trixie.*Node.js 26.*PostgreSQL 17.*newer updater.*postgresql-17, libfoo/);
  });
});

describe('changedComponents', () => {
  it('lists only components whose version changed', () => {
    expect(maint.changedComponents({ components: { prowlarr: '3.1.0' } }, manifest())).toEqual([]);
    expect(maint.changedComponents({ components: { prowlarr: '3.0.0' } }, manifest())).toEqual(['prowlarr']);
    expect(maint.changedComponents({}, manifest())).toEqual(['prowlarr']);
  });
});

describe('secrets', () => {
  const good = 'JWT_SECRET="aaaaaaaaaaaaaaaaaaaa"\nJWT_REFRESH_SECRET="bbbbbbbbbbbbbbbbbbbb"\nCONFIG_ENCRYPTION_KEY="cccccccccccccccc+/=="\n';

  it('reads only the three app keys', () => {
    expect(maint.parseSecrets(`POSTGRES_PASSWORD="x"\n${good}PATH=/evil\n`)).toEqual({
      JWT_SECRET: 'aaaaaaaaaaaaaaaaaaaa',
      JWT_REFRESH_SECRET: 'bbbbbbbbbbbbbbbbbbbb',
      CONFIG_ENCRYPTION_KEY: 'cccccccccccccccc+/==',
    });
  });

  it('rejects values that could break out of the env file', () => {
    expect(() => maint.parseSecrets(good.replace('aaaaaaaaaaaaaaaaaaaa', 'aaaaaaaaaaaaaaaa$(reboot)'))).toThrow(/JWT_SECRET/);
    expect(() => maint.parseSecrets('JWT_SECRET="aaaaaaaaaaaaaaaaaaaa"\n')).toThrow(/JWT_REFRESH_SECRET/);
  });

  it('replaces values and keeps the rest (database password stays)', () => {
    const out = maint.replaceEnvValues('# x\nPOSTGRES_PASSWORD="keep"\nJWT_SECRET="old"\n', { JWT_SECRET: 'new', CONFIG_ENCRYPTION_KEY: 'k' }, true);
    expect(out).toBe('# x\nPOSTGRES_PASSWORD="keep"\nJWT_SECRET="new"\nCONFIG_ENCRYPTION_KEY="k"\n');
    expect(maint.replaceEnvValues('A=1\nJWT_SECRET=old', { JWT_SECRET: 'n' }, false)).toBe('A=1\nJWT_SECRET=n');
  });
});

describe('validateBackupListing', () => {
  const row = (type: string, name: string, size = 10) => `${type}rw------- root/root ${size} 2026-12-03 10:00 ${name}`;
  const ok = [row('-', 'db.dump'), row('-', 'backup.json'), row('-', 'config/.secrets'), row('-', 'config/prowlarr/prowlarr.db')].join('\n');

  it('accepts a backup made by rmab-maint', () => {
    expect(maint.validateBackupListing(ok)).toEqual(['db.dump', 'backup.json', 'config/.secrets', 'config/prowlarr/prowlarr.db']);
  });

  it.each([
    ['a symlink', row('l', 'config/.secrets -> /etc/shadow')],
    ['a path outside the list', row('-', '../../etc/passwd')],
    ['an absolute path', row('-', '/etc/environment')],
    ['a hard link', row('h', 'config/prowlarr/config.xml link to db.dump')],
    ['a directory', row('d', 'config/')],
  ])('rejects %s', (_label, extra) => {
    expect(() => maint.validateBackupListing(`${ok}\n${extra}`)).toThrow(/unexpected entry/);
  });

  it('rejects a duplicate, a missing database and an oversized archive', () => {
    expect(() => maint.validateBackupListing(`${ok}\n${row('-', 'db.dump')}`)).toThrow(/twice/);
    expect(() => maint.validateBackupListing([row('-', 'backup.json'), row('-', 'config/.secrets')].join('\n'))).toThrow(/db.dump/);
    expect(() => maint.validateBackupListing(ok.replace(' 10 2026', ` ${5 * 1024 ** 3} 2026`))).toThrow(/too large/);
  });
});

describe('installUnits / revertUnits', () => {
  function write(root: string, rel: string, text: string) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  const read = (rel: string) => fs.readFileSync(path.join(tmp, rel), 'utf8');

  beforeEach(() => {
    write(tmp, 'app/server.js', 'old server');
    write(tmp, 'app/.next/BUILD_ID', 'old');
    write(tmp, 'app/old-only.js', 'gone in new');
    write(tmp, 'app/config/.secrets', 'keep');
    write(tmp, 'app/cache/x', 'keep');
    write(tmp, 'entrypoint.sh', 'old entry');
    write(tmp, 'stage/app/server.js', 'new server');
    write(tmp, 'stage/app/.next/BUILD_ID', 'new');
    write(tmp, 'stage/app/new-only.js', 'added');
    write(tmp, 'stage/entrypoint.sh', 'new entry');
  });

  it('swaps the version, keeps config and cache, and reverts exactly', () => {
    const units = [...maint.appUnits(path.join(tmp, 'stage')), 'entrypoint.sh'];
    expect(units).toContainEqual({ remove: 'app/old-only.js' });
    expect(units).not.toContain('app/config');
    const journal = { units: [] as unknown[] };
    const backupRoot = path.join(tmp, 'bak');
    maint.installUnits(units, path.join(tmp, 'stage'), backupRoot, journal, () => {});

    expect(read('app/server.js')).toBe('new server');
    expect(read('app/.next/BUILD_ID')).toBe('new');
    expect(read('app/new-only.js')).toBe('added');
    expect(fs.existsSync(path.join(tmp, 'app/old-only.js'))).toBe(false);
    expect(read('entrypoint.sh')).toBe('new entry');
    expect(read('app/config/.secrets')).toBe('keep');
    expect(read('app/cache/x')).toBe('keep');

    maint.revertUnits(journal, backupRoot);
    expect(read('app/server.js')).toBe('old server');
    expect(read('app/.next/BUILD_ID')).toBe('old');
    expect(read('app/old-only.js')).toBe('gone in new');
    expect(fs.existsSync(path.join(tmp, 'app/new-only.js'))).toBe(false);
    expect(read('entrypoint.sh')).toBe('old entry');
    expect(read('app/config/.secrets')).toBe('keep');
  });

  it('reverts a swap that stopped halfway (crash after moving the old file away)', () => {
    const journal = { units: [] as unknown[] };
    const backupRoot = path.join(tmp, 'bak');
    maint.installUnits(['app/server.js'], path.join(tmp, 'stage'), backupRoot, journal, () => {});
    // Simulate a crash in the next unit: old moved to backup, new not yet in place
    fs.mkdirSync(path.join(backupRoot, 'app/.next'), { recursive: true });
    fs.renameSync(path.join(tmp, 'app/.next'), path.join(backupRoot, 'app/.next'));
    journal.units.push({ rel: 'app/.next', hadOld: true, removeOnly: false, done: false });

    maint.revertUnits(journal, backupRoot);
    expect(read('app/server.js')).toBe('old server');
    expect(read('app/.next/BUILD_ID')).toBe('old');
  });
});
