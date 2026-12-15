import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const PROJECT_ROOT = dirname(import.meta.dir);
export const CONFIG_DIR =
  process.env.CHROMECTL_HOME ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'chromectl');
export const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
/** What the extension is told when it is packaged: where the daemon is, its token, and the tab scope. */
export const EXT_CONFIG_FILE = join(CONFIG_DIR, 'extension.json');

export type Config = {
  port: number;
  /** Presented by the browser extension when it connects. */
  extToken: string;
  /** Presented by the CLI; only accepted from loopback. */
  cliToken: string;
  /** Addresses to listen on. Defaults to loopback plus this machine's Tailscale address. */
  bind?: string[];
  /** Instance id of the browser to drive when several are connected. */
  browserId?: string;
  /** Path to ffmpeg, if it is not on the daemon's PATH. Used to build recordings. */
  ffmpeg?: string;
  /** Path to Chrome, for isolated browsers. Defaults to google-chrome on PATH. */
  chrome?: string;
};

export function loadConfig(): Config {
  if (!existsSync(CONFIG_FILE)) {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    const fresh: Config = {
      port: Number(process.env.CHROMECTL_PORT ?? 9737),
      extToken: randomBytes(24).toString('base64url'),
      cliToken: randomBytes(24).toString('base64url'),
    };
    writeFileSync(CONFIG_FILE, `${JSON.stringify(fresh, null, 2)}\n`, { mode: 0o600 });
    return fresh;
  }
  return JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
}

export function saveConfig(cfg: Config) {
  writeFileSync(CONFIG_FILE, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
}

export function tailscaleIp(): string | null {
  try {
    const out = execFileSync('tailscale', ['ip', '-4'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim().split('\n')[0] || null;
  } catch {
    return null;
  }
}
