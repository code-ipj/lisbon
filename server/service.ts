import { execFile } from 'node:child_process';
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const LAUNCHD_LABEL = 'ch.lisbon.server';
export const SYSTEMD_UNIT = 'lisbon.service';

export interface UnitOpts { nodePath: string; entry: string; configDir: string; port?: number }

/** systemd ExecStart quoting: wrap in double quotes, escape backslash and quote; % and $ are special. */
function sdQuote(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

export function systemdUnit(o: UnitOpts): string {
  const port = o.port === undefined ? '' : ` --port ${o.port}`;
  return [
    '[Unit]',
    'Description=Lisbon shared storage server (loopback only)',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${sdQuote(o.nodePath)} ${sdQuote(o.entry)} serve --config-dir ${sdQuote(o.configDir)}${port}`,
    'Restart=on-failure',
    'RestartSec=5',
    'NoNewPrivileges=true',
    'PrivateTmp=true',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

const xml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export function launchdPlist(o: UnitOpts & { label?: string }): string {
  const args = [o.nodePath, o.entry, 'serve', '--config-dir', o.configDir];
  if (o.port !== undefined) args.push('--port', String(o.port));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xml(o.label ?? LAUNCHD_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((a) => `    <string>${xml(a)}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${xml(join(o.configDir, 'logs', 'server.out.log'))}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(join(o.configDir, 'logs', 'server.err.log'))}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export type Exec = (file: string, args: string[]) => Promise<void>;
export const realExec: Exec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, (err, _out, stderr) => (err ? reject(new Error(`${file} ${args.join(' ')} failed: ${stderr || err.message}`)) : resolve()));
  });

interface Env { home: string; platform: string; exec?: Exec; log?: (m: string) => void; uid?: number }

const shQuote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) || /^gui\/\$UID(\/[\w.-]+)?$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const sh = (argv: string[]): string => argv.map(shQuote).join(' ');

function target(platform: string, home: string): string {
  if (platform === 'linux') return join(home, '.config', 'systemd', 'user', SYSTEMD_UNIT);
  if (platform === 'darwin') return join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  throw new Error(`Service installation is only supported on Linux (systemd) and macOS (launchd), not ${platform}. See the "Server" section of the README to run the server manually.`);
}

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

export async function installService(o: Env & UnitOpts & { enable?: boolean }): Promise<{ file: string; commands: string[][] }> {
  const log = o.log ?? ((m: string) => process.stdout.write(`${m}\n`));
  const exec = o.exec ?? realExec;
  const file = target(o.platform, o.home);
  const uid = o.uid ?? process.getuid?.() ?? 0;
  const content = o.platform === 'linux' ? systemdUnit(o) : launchdPlist(o);
  const display = o.platform === 'linux'
    ? [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT]]
    : [['launchctl', 'bootstrap', 'gui/$UID', file]];
  const commands = o.platform === 'linux' ? display : [['launchctl', 'bootstrap', `gui/${uid}`, file]];

  await mkdir(dirname(file), { recursive: true });
  if (o.platform === 'darwin') await mkdir(join(o.configDir, 'logs'), { recursive: true, mode: 0o700 });
  if (await exists(file)) {
    log(`Replacing existing ${file} (previous version kept as ${file}.bak)`);
    await copyFile(file, `${file}.bak`);
  }
  await writeFile(file, content, { mode: 0o644 });
  log(`Wrote ${file}`);
  log(`The service runs ${o.entry} with ${o.nodePath}; if you move or rebuild into another location, re-run install-service.`);
  if (o.enable) {
    for (const [f, ...a] of commands) {
      log(`Running: ${sh([f, ...a])}`);
      await exec(f, a);
    }
    log('Service enabled.');
  } else {
    log('Not enabled yet. To enable and start it, run:');
    log(`  ${display.map(sh).join(' && ')}`);
    log('or re-run install-service with --enable.');
  }
  return { file, commands };
}

export async function uninstallService(o: Env & { apply?: boolean }): Promise<{ file: string; removed: boolean }> {
  const log = o.log ?? ((m: string) => process.stdout.write(`${m}\n`));
  const exec = o.exec ?? realExec;
  const file = target(o.platform, o.home);
  const uid = o.uid ?? process.getuid?.() ?? 0;
  const linux = o.platform === 'linux';
  const display = linux
    ? [['systemctl', '--user', 'disable', '--now', SYSTEMD_UNIT], ['systemctl', '--user', 'daemon-reload']]
    : [['launchctl', 'bootout', `gui/$UID/${LAUNCHD_LABEL}`]];
  const real = linux ? display : [['launchctl', 'bootout', `gui/${uid}/${LAUNCHD_LABEL}`]];
  const present = await exists(file);
  if (!present) log(`Service file ${file} not installed; nothing to remove.`);
  if (o.apply) {
    // Stop first (needs the unit to still exist for systemd), then remove the file, then reload.
    const [first, ...rest] = real;
    log(`Running: ${sh(first)}`);
    await exec(first[0], first.slice(1)).catch((e: unknown) => log(`Warning: ${e instanceof Error ? e.message : String(e)}`));
    if (present) await rm(file, { force: true });
    for (const [f, ...a] of rest) {
      log(`Running: ${sh([f, ...a])}`);
      await exec(f, a);
    }
  } else {
    if (present) await rm(file, { force: true });
    log('To stop and disable the running service, run:');
    log(`  ${display.map(sh).join(' && ')}`);
    log('or re-run uninstall-service with --apply.');
  }
  if (present) log(`Removed ${file}`);
  return { file, removed: present };
}
