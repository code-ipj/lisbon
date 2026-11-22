import { mkdtemp, mkdir, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installService, launchdPlist, systemdUnit, uninstallService } from '../../server/service';

const opts = { nodePath: '/usr/bin/node', entry: '/opt/lisbon/dist/server/lisbon-server.mjs', configDir: '/home/u/.config/lisbon' };

describe('systemdUnit', () => {
  it('has absolute quoted ExecStart, restart policy and hardening', () => {
    const u = systemdUnit(opts);
    expect(u).toContain('Description=');
    expect(u).toContain('ExecStart="/usr/bin/node" "/opt/lisbon/dist/server/lisbon-server.mjs" serve --config-dir "/home/u/.config/lisbon"');
    expect(u).toContain('Restart=on-failure');
    expect(u).toContain('RestartSec=5');
    expect(u).toContain('WantedBy=default.target');
    expect(u).toContain('NoNewPrivileges=true');
    expect(u).not.toContain('PrivateTmp');
    expect(u).not.toContain('After=');
    expect(u).not.toContain('ProtectHome');
    expect(u).not.toContain('--port');
  });
  it('quotes paths with spaces and escapes specials; adds port', () => {
    const u = systemdUnit({ ...opts, entry: '/my dir/a"b%c$d.mjs', port: 28000 });
    expect(u).toContain('"/my dir/a\\"b%%c$$d.mjs"');
    expect(u).toContain('--port 28000');
  });
});

describe('launchdPlist', () => {
  const p = launchdPlist({ ...opts, label: 'ch.lisbon.server', port: 28000 });
  it('is well-formed with required keys', () => {
    expect(p).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>/);
    expect(p).toContain('<key>Label</key>\n  <string>ch.lisbon.server</string>');
    expect(p).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(p).toContain('<key>KeepAlive</key>');
    expect(p).toContain('<string>/home/u/.config/lisbon/logs/server.out.log</string>');
    expect(p).toContain('<key>StandardErrorPath</key>');
    expect(p).toContain('<string>--port</string>');
    expect(p).toContain('<string>28000</string>');
  });
  it('XML-escapes values', () => {
    const q = launchdPlist({ ...opts, entry: `/a&b/<c>"d'e.mjs`, label: 'ch.lisbon.server' });
    expect(q).toContain('/a&amp;b/&lt;c&gt;&quot;d&apos;e.mjs');
    expect(q).not.toContain('/a&b/');
  });
});

async function setup(): Promise<{ home: string; calls: string[][]; out: string[]; exec: (f: string, a: string[]) => Promise<void> }> {
  const home = await mkdtemp(join(tmpdir(), 'lisbon-svc-'));
  const calls: string[][] = [];
  return { home, calls, out: [], exec: async (f, a) => { calls.push([f, ...a]); } };
}

describe('installService', () => {
  it('linux: writes the unit, prints commands, does not execute', async () => {
    const s = await setup();
    const r = await installService({ ...opts, home: s.home, platform: 'linux', exec: s.exec, log: (m) => s.out.push(m) });
    const file = join(s.home, '.config', 'systemd', 'user', 'lisbon.service');
    expect(r.file).toBe(file);
    expect(await readFile(file, 'utf8')).toContain('Restart=on-failure');
    expect(s.out.join('\n')).toContain('systemctl --user daemon-reload && systemctl --user enable --now lisbon.service');
    expect(s.calls).toEqual([]);
  });
  it('darwin: writes the plist, prints bootstrap', async () => {
    const s = await setup();
    const r = await installService({ ...opts, configDir: join(s.home, 'cfg'), home: s.home, platform: 'darwin', exec: s.exec, log: (m) => s.out.push(m), uid: 501 });
    expect(r.file).toBe(join(s.home, 'Library', 'LaunchAgents', 'ch.lisbon.server.plist'));
    expect(await readFile(r.file, 'utf8')).toContain('KeepAlive');
    expect(s.out.join('\n')).toContain(`launchctl bootstrap gui/$UID ${r.file}`);
    expect(s.calls).toEqual([]);
  });
  it('--enable executes via execFile without a shell', async () => {
    const s = await setup();
    await installService({ ...opts, home: s.home, platform: 'linux', enable: true, exec: s.exec, log: () => undefined });
    expect(s.calls).toEqual([
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', 'lisbon.service'],
    ]);
    const m = await setup();
    const r = await installService({ ...opts, configDir: join(m.home, 'cfg'), home: m.home, platform: 'darwin', enable: true, exec: m.exec, log: () => undefined, uid: 501 });
    expect(m.calls).toEqual([['launchctl', 'bootstrap', 'gui/501', r.file]]);
  });
  it('replaces an existing file, keeping a .bak', async () => {
    const s = await setup();
    const file = join(s.home, '.config', 'systemd', 'user', 'lisbon.service');
    await mkdir(join(s.home, '.config', 'systemd', 'user'), { recursive: true });
    await writeFile(file, 'OLD');
    await installService({ ...opts, home: s.home, platform: 'linux', exec: s.exec, log: (m) => s.out.push(m) });
    const r = await installService({ ...opts, home: s.home, platform: 'linux', exec: s.exec, log: () => undefined, now: () => new Date('2026-11-22T10:15:00Z') }).catch((e) => { throw e; });
    expect(r.backup).toBeUndefined();
    expect(s.out.join('\n')).toMatch(/replacing/i);
  });
  it('identical reinstall writes no backup; changed content makes timestamped backups without clobbering', async () => {
    const s = await setup();
    const dir = join(s.home, '.config', 'systemd', 'user');
    const file = join(dir, 'lisbon.service');
    const base = { ...opts, home: s.home, platform: 'linux', exec: s.exec, log: () => undefined };
    await installService(base);
    const same = await installService(base);
    expect(same.changed).toBe(false);
    expect((await readdir(dir)).sort()).toEqual(['lisbon.service']);
    await writeFile(file, 'HAND EDITED');
    const a = await installService({ ...base, now: () => new Date('2026-11-22T10:15:00Z') });
    expect(a.backup).toBe(`${file}.bak.20261122T101500Z`);
    expect(await readFile(a.backup!, 'utf8')).toBe('HAND EDITED');
    await writeFile(file, 'EDITED AGAIN');
    const b = await installService({ ...base, now: () => new Date('2026-11-22T10:15:00Z') });
    expect(b.backup).toBe(`${file}.bak.20261122T101500Z.1`);
    expect(await readFile(a.backup!, 'utf8')).toBe('HAND EDITED');
    expect(await readFile(b.backup!, 'utf8')).toBe('EDITED AGAIN');
  });
  it('--enable restarts on changed linux unit and boots out first on darwin reinstall', async () => {
    const s = await setup();
    const base = { ...opts, home: s.home, platform: 'linux', exec: s.exec, log: () => undefined, enable: true };
    await installService(base);
    s.calls.length = 0;
    await installService({ ...base, port: 28001 });
    expect(s.calls.at(-1)).toEqual(['systemctl', '--user', 'restart', 'lisbon.service']);
    const m = await setup();
    const d = { ...opts, configDir: join(m.home, 'cfg'), home: m.home, platform: 'darwin', exec: m.exec, log: () => undefined, enable: true, uid: 501 };
    await installService(d);
    expect(m.calls.map((c) => c[1])).toEqual(['bootstrap']);
    m.calls.length = 0;
    await installService({ ...d, port: 28001 });
    expect(m.calls.map((c) => c[1])).toEqual(['bootout', 'bootstrap']);
  });
  it('a failing exec under --enable rejects (file stays written)', async () => {
    const s = await setup();
    const exec = async (): Promise<void> => { throw new Error('boom'); };
    await expect(installService({ ...opts, home: s.home, platform: 'linux', exec, log: () => undefined, enable: true })).rejects.toThrow('boom');
    await stat(join(s.home, '.config', 'systemd', 'user', 'lisbon.service'));
  });
  it('rejects newlines and NUL in paths', () => {
    expect(() => systemdUnit({ ...opts, entry: '/a\nExecStartPre=/bin/x' })).toThrow(/newline/);
    expect(() => launchdPlist({ ...opts, configDir: '/a\0b', label: 'x' })).toThrow(/NUL/);
  });
  it('refuses other platforms and writes nothing', async () => {
    const s = await setup();
    await expect(installService({ ...opts, home: s.home, platform: 'win32', exec: s.exec, log: () => undefined })).rejects.toThrow(/README/);
    expect(await readdir(s.home)).toEqual([]);
  });
});

describe('uninstallService', () => {
  it('without --apply is a dry run: deletes nothing, prints ordered commands', async () => {
    const s = await setup();
    const inst = await installService({ ...opts, home: s.home, platform: 'linux', exec: s.exec, log: () => undefined });
    const r = await uninstallService({ home: s.home, platform: 'linux', exec: s.exec, log: (m) => s.out.push(m) });
    await stat(inst.file);
    expect(r.removed).toBe(false);
    const t = s.out.join('\n');
    expect(t.indexOf('disable --now lisbon.service')).toBeLessThan(t.indexOf('rm '));
    expect(t.indexOf('rm ')).toBeLessThan(t.indexOf('daemon-reload'));
    expect(s.calls).toEqual([]);
  });
  it('--apply runs stop, removes the file, then reloads', async () => {
    const s = await setup();
    const inst = await installService({ ...opts, home: s.home, platform: 'linux', exec: s.exec, log: () => undefined });
    const r = await uninstallService({ home: s.home, platform: 'linux', apply: true, exec: s.exec, log: () => undefined });
    await expect(stat(inst.file)).rejects.toThrow();
    expect(r).toMatchObject({ removed: true, failed: false });
    expect(s.calls).toEqual([
      ['systemctl', '--user', 'disable', '--now', 'lisbon.service'],
      ['systemctl', '--user', 'daemon-reload'],
    ]);
    const m = await setup();
    await installService({ ...opts, configDir: join(m.home, 'cfg'), home: m.home, platform: 'darwin', exec: m.exec, log: () => undefined, uid: 501 });
    await uninstallService({ home: m.home, platform: 'darwin', apply: true, exec: m.exec, log: () => undefined, uid: 501 });
    expect(m.calls).toEqual([['launchctl', 'bootout', 'gui/501/ch.lisbon.server']]);
  });
  it('--apply with a failing exec still removes the file, warns and reports failure', async () => {
    const s = await setup();
    const inst = await installService({ ...opts, home: s.home, platform: 'linux', exec: s.exec, log: () => undefined });
    const exec = async (): Promise<void> => { throw new Error('not loaded'); };
    const r = await uninstallService({ home: s.home, platform: 'linux', apply: true, exec, log: (m) => s.out.push(m) });
    await expect(stat(inst.file)).rejects.toThrow();
    expect(r.failed).toBe(true);
    expect(s.out.join('\n')).toMatch(/Warning: not loaded/);
  });
  it('is a no-op message when nothing is installed', async () => {
    const s = await setup();
    await uninstallService({ home: s.home, platform: 'linux', exec: s.exec, log: (m) => s.out.push(m) });
    expect(s.out.join('\n')).toMatch(/not installed|nothing/i);
  });
});
