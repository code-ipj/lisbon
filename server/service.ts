import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const LAUNCHD_LABEL = 'ch.lisbon.server';
export const SYSTEMD_UNIT = 'lisbon.service';

export interface UnitOpts { nodePath: string; entry: string; configDir: string; port?: number }

/** systemd ExecStart quoting: wrap in double quotes, escape backslash and quote; % and $ are special. */
function sdQuote(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

function checkOpts(o: UnitOpts): void {
  for (const [k, v] of Object.entries({ nodePath: o.nodePath, entry: o.entry, configDir: o.configDir })) {
    if (/[\n\r\0]/.test(v)) throw new Error(`${k} must not contain newlines or NUL characters`);
  }
}

export function systemdUnit(o: UnitOpts): string {
  checkOpts(o);
  const port = o.port === undefined ? '' : ` --port ${o.port}`;
  return [
    '[Unit]',
    'Description=Lisbon shared storage server (loopback only)',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${sdQuote(o.nodePath)} ${sdQuote(o.entry)} serve --config-dir ${sdQuote(o.configDir)}${port}`,
    'Restart=on-failure',
    'RestartSec=5',
    'NoNewPrivileges=true',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

const xml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export function launchdPlist(o: UnitOpts & { label?: string }): string {
  checkOpts(o);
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

const stamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

async function freeBackupName(file: string, now: Date): Promise<string> {
  const base = `${file}.bak.${stamp(now)}`;
  let name = base;
  for (let n = 1; await exists(name); n++) name = `${base}.${n}`;
  return name;
}

export async function installService(o: Env & UnitOpts & { enable?: boolean; now?: () => Date }): Promise<{ file: string; commands: string[][]; changed: boolean; backup?: string }> {
  const log = o.log ?? ((m: string) => process.stdout.write(`${m}\n`));
  const exec = o.exec ?? realExec;
  const file = target(o.platform, o.home);
  const uid = o.uid ?? process.getuid?.() ?? 0;
  const linux = o.platform === 'linux';
  const content = linux ? systemdUnit(o) : launchdPlist(o);
  const display = linux
    ? [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT]]
    : [['launchctl', 'bootstrap', 'gui/$UID', file]];
  const commands = linux ? display : [['launchctl', 'bootstrap', `gui/${uid}`, file]];

  await mkdir(dirname(file), { recursive: true });
  if (!linux) await mkdir(join(o.configDir, 'logs'), { recursive: true, mode: 0o700 });
  const previous = (await exists(file)) ? await readFile(file, 'utf8') : undefined;
  const changed = previous !== content;
  let backup: string | undefined;
  if (previous === undefined) {
    await writeFile(file, content, { mode: 0o644 });
    log(`Wrote ${file}`);
  } else if (!changed) {
    log(`${file} is already up to date; nothing written.`);
  } else {
    backup = await freeBackupName(file, (o.now ?? (() => new Date()))());
    await copyFile(file, backup);
    log(`Replacing existing ${file} (previous version kept as ${backup})`);
    await writeFile(file, content, { mode: 0o644 });
  }
  log(`The service runs ${o.entry} with ${o.nodePath}; if you move or rebuild into another location, re-run install-service.`);
  if (o.enable) {
    const run: string[][] = [];
    if (!linux && previous !== undefined) run.push(['launchctl', 'bootout', `gui/${uid}/${LAUNCHD_LABEL}`]);
    run.push(...commands);
    if (linux && changed && previous !== undefined) run.push(['systemctl', '--user', 'restart', SYSTEMD_UNIT]);
    for (const [f, ...a] of run) {
      log(`Running: ${sh([f, ...a])}`);
      if (f === 'launchctl' && a[0] === 'bootout') await exec(f, a).catch(() => undefined);
      else await exec(f, a);
    }
    log('Service enabled.');
  } else {
    log('Not enabled yet. To enable and start it, run:');
    log(`  ${display.map(sh).join(' && ')}`);
    if (linux && changed && previous !== undefined) log(`If it is already running, also run: systemctl --user restart ${SYSTEMD_UNIT}`);
    log('or re-run install-service with --enable.');
  }
  return { file, commands, changed, backup };
}

/** Dry run unless apply: prints ordered commands and removes nothing. */
export async function uninstallService(o: Env & { apply?: boolean }): Promise<{ file: string; removed: boolean; failed: boolean }> {
  const log = o.log ?? ((m: string) => process.stdout.write(`${m}\n`));
  const exec = o.exec ?? realExec;
  const file = target(o.platform, o.home);
  const uid = o.uid ?? process.getuid?.() ?? 0;
  const linux = o.platform === 'linux';
  const present = await exists(file);
  const stop = linux ? ['systemctl', '--user', 'disable', '--now', SYSTEMD_UNIT] : ['launchctl', 'bootout', `gui/${o.apply ? uid : '$UID'}/${LAUNCHD_LABEL}`];
  const after = linux ? [['systemctl', '--user', 'daemon-reload']] : [];
  if (!present) log(`Service file ${file} not installed; nothing to remove.`);
  if (!o.apply) {
    log('Dry run: nothing was changed. To uninstall, run these in order:');
    log(`  ${sh(stop)}`);
    log(`  rm ${shQuote(file)}`);
    for (const c of after) log(`  ${sh(c)}`);
    log('or re-run uninstall-service with --apply.');
    return { file, removed: false, failed: false };
  }
  let failed = false;
  const attempt = async (argv: string[]): Promise<void> => {
    log(`Running: ${sh(argv)}`);
    try {
      await exec(argv[0], argv.slice(1));
    } catch (e) {
      failed = true;
      log(`Warning: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  await attempt(stop);
  if (present) {
    await rm(file, { force: true });
    log(`Removed ${file}`);
  }
  for (const c of after) await attempt(c);
  if (failed) log('Finished with warnings: some commands failed, see above.');
  return { file, removed: present, failed };
}
