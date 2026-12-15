// Packs extension/ into a signed CRX3 plus the update manifest and policy file
// Chrome needs to force-install it (no clicks, no developer mode).

import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, createSign, generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR, EXT_CONFIG_FILE, PROJECT_ROOT, loadConfig } from './config';

export const DIST = join(PROJECT_ROOT, 'dist');
export const POLICY_TARGET = '/etc/opt/chrome/policies/managed/agent-bridge.json';
const KEY_FILE = join(CONFIG_DIR, 'extension-key.pem');
const EXT_DIR = join(PROJECT_ROOT, 'extension');

// Minimal protobuf: every field we write is a length-delimited byte string.
function varint(n: number) {
  const out: number[] = [];
  while (n > 127) {
    out.push((n & 127) | 128);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
}
const field = (num: number, data: Buffer) => Buffer.concat([varint(num * 8 + 2), varint(data.length), data]);
const le32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

function signingKey() {
  if (!existsSync(KEY_FILE)) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(KEY_FILE, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  return createPrivateKey(readFileSync(KEY_FILE));
}

export function pack() {
  const cfg = loadConfig();
  const extConfig = [EXT_CONFIG_FILE, join(EXT_DIR, 'config.json')].find((f) => existsSync(f));
  if (!extConfig) throw new Error('The extension has not been configured; run `chromectl setup` first.');
  const manifest = JSON.parse(readFileSync(join(EXT_DIR, 'manifest.json'), 'utf8'));
  const version: string = manifest.version;
  const base = `http://127.0.0.1:${cfg.port}`;

  const key = signingKey();
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' }) as Buffer;
  const crxId = createHash('sha256').update(spki).digest().subarray(0, 16);
  // Chrome spells extension ids as hex digits shifted onto the letters a-p.
  const id = [...crxId.toString('hex')].map((c) => String.fromCharCode(97 + Number.parseInt(c, 16))).join('');

  // Stage a copy whose manifest names our update feed. Without it Chrome asks the
  // Web Store for updates and never sees a new version.
  mkdirSync(DIST, { recursive: true });
  const stage = join(DIST, 'stage');
  const zipFile = join(DIST, 'agent-bridge.zip');
  rmSync(stage, { recursive: true, force: true });
  rmSync(zipFile, { force: true });
  cpSync(EXT_DIR, stage, { recursive: true });
  writeFileSync(join(stage, 'config.json'), readFileSync(extConfig));
  writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify({ ...manifest, update_url: `${base}/update.xml` }, null, 2)}\n`);
  execFileSync('zip', ['-q', '-r', '-X', zipFile, '.'], { cwd: stage });
  const zip = readFileSync(zipFile);
  rmSync(zipFile);
  rmSync(stage, { recursive: true });

  // CRX3: "Cr24", version 3, header length, CrxFileHeader, zip archive.
  const signedHeader = field(1, crxId); // SignedData { crx_id = 1 }
  const signer = createSign('sha256');
  for (const part of [Buffer.from('CRX3 SignedData\0'), le32(signedHeader.length), signedHeader, zip]) signer.update(part);
  const proof = Buffer.concat([field(1, spki), field(2, signer.sign(key))]); // AsymmetricKeyProof
  const header = Buffer.concat([field(2, proof), field(10000, signedHeader)]); // sha256_with_rsa, signed_header_data
  const crxFile = join(DIST, 'agent-bridge.crx');
  writeFileSync(crxFile, Buffer.concat([Buffer.from('Cr24'), le32(3), le32(header.length), header, zip]), { mode: 0o600 });

  writeFileSync(
    join(DIST, 'update.xml'),
    `<?xml version='1.0' encoding='UTF-8'?>\n` +
      `<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>\n` +
      `  <app appid='${id}'>\n` +
      `    <updatecheck codebase='${base}/agent-bridge.crx' version='${version}' />\n` +
      `  </app>\n` +
      `</gupdate>\n`,
  );
  const policyFile = join(DIST, 'agent-bridge-policy.json');
  const settings = { installation_mode: 'force_installed', update_url: `${base}/update.xml`, override_update_url: true };
  writeFileSync(policyFile, `${JSON.stringify({ ExtensionSettings: { [id]: settings } }, null, 2)}\n`);

  return { id, version, crxFile, policyFile };
}
