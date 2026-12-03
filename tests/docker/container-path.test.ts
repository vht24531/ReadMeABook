/**
 * Proxmox LXC from the OCI image: `pct set --env` replaces the image environment and LXC's default
 * PATH lacks /usr/local/bin, where node, ffmpeg and whisper-cli live. Every program the container
 * starts must set the image PATH itself, or the app crash-loops with `exec: "node": not found`.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const dir = path.resolve(__dirname, '../../docker/unified');
const SCRIPTS = ['entrypoint.sh', 'app-start.sh', 'redis-start.sh', 'postgres-start.sh', 'prowlarr-start.sh', 'db-migrate.sh'];

describe('container scripts set the image PATH', () => {
  it.each(SCRIPTS)('%s exports a PATH with /usr/local/bin before running anything', (name) => {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const exportLine = text.split('\n').findIndex((l) => /^export PATH="\/usr\/local\/sbin:\/usr\/local\/bin:/.test(l));
    expect(exportLine, `${name}: no export PATH="/usr/local/sbin:/usr/local/bin:..."`).toBeGreaterThan(-1);
    const firstCommand = text.split('\n').findIndex((l) => /\b(node|gosu|exec|su -|psql|redis-server|curl)\b/.test(l) && !l.trim().startsWith('#'));
    if (firstCommand > -1) expect(exportLine).toBeLessThan(firstCommand);
  });

  it('the update helper does not depend on PATH to find node or its tools', () => {
    const text = fs.readFileSync(path.join(dir, 'maintenance.js'), 'utf8');
    expect(text.split('\n')[0]).toBe('#!/usr/local/bin/node');
    expect(text).toMatch(/process\.env\.PATH = `\/usr\/local\/sbin:\/usr\/local\/bin:/);
  });

  it('the entrypoint passes PATH on to supervisord programs via /etc/environment', () => {
    const text = fs.readFileSync(path.join(dir, 'entrypoint.sh'), 'utf8');
    expect(text).toMatch(/cat > \/etc\/environment <<EOF\nPATH=\$PATH\n/);
  });
});
