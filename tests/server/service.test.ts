import { mkdtemp, mkdir, readFile, writeFile, stat } from 'node:fs/promises';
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
    expect(u).toContain('PrivateTmp=true');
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
    const q = launchdPlist({ ...opts, entry: '/a&b/<c>.mjs', label: 'ch.lisbon.server' });
    expect(q).toContain('/a&amp;b/&lt;c&gt;.mjs');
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
    expect(await readFile(`${file}.bak`, 'utf8')).toBe('OLD');
    expect(await readFile(file, 'utf8')).toContain('ExecStart=');
    expect(s.out.join('\n')).toMatch(/replacing/i);
  });
  it('refuses other platforms and writes nothing', async () => {
    const s = await setup();
    await expect(installService({ ...opts, home: s.home, platform: 'win32', exec: s.exec, log: () => undefined })).rejects.toThrow(/README/);
  });
});

describe('uninstallService', () => {
  it('removes the file and prints disable commands without executing', async () => {
    const s = await setup();
    const inst = await installService({ ...opts, home: s.home, platform: 'linux', exec: s.exec, log: () => undefined });
    await uninstallService({ home: s.home, platform: 'linux', exec: s.exec, log: (m) => s.out.push(m) });
    await expect(stat(inst.file)).rejects.toThrow();
    expect(s.out.join('\n')).toContain('systemctl --user disable --now lisbon.service');
    expect(s.calls).toEqual([]);
  });
  it('--apply executes the disable commands', async () => {
    const s = await setup();
    await installService({ ...opts, home: s.home, platform: 'linux', exec: s.exec, log: () => undefined });
    await uninstallService({ home: s.home, platform: 'linux', apply: true, exec: s.exec, log: () => undefined });
    expect(s.calls).toEqual([
      ['systemctl', '--user', 'disable', '--now', 'lisbon.service'],
      ['systemctl', '--user', 'daemon-reload'],
    ]);
    const m = await setup();
    await installService({ ...opts, configDir: join(m.home, 'cfg'), home: m.home, platform: 'darwin', exec: m.exec, log: () => undefined, uid: 501 });
    await uninstallService({ home: m.home, platform: 'darwin', apply: true, exec: m.exec, log: () => undefined, uid: 501 });
    expect(m.calls).toEqual([['launchctl', 'bootout', 'gui/501/ch.lisbon.server']]);
  });
  it('is a no-op message when nothing is installed', async () => {
    const s = await setup();
    await uninstallService({ home: s.home, platform: 'linux', exec: s.exec, log: (m) => s.out.push(m) });
    expect(s.out.join('\n')).toMatch(/not installed|nothing/i);
  });
});
