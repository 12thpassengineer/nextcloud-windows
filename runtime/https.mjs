// The secure connection: with a certificate this PC makes itself, or with one that was bought.
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeWhole } from './php.mjs';

const DAY = 24 * 60 * 60_000;
const RENEW_BEFORE_MS = 30 * DAY;
const MOST_BYTES = 1024 ** 2;

export const getHttpsFiles = (folder) => ({ certificate: path.join(folder, 'certificate.pem'), key: path.join(folder, 'key.pem') });

const describe = (certificate) => ({
  names: [...(certificate.subjectAltName ?? '').matchAll(/DNS:([^,\s"]+)/g)].map(([, name]) => name.toLowerCase()),
  expiresAt: Date.parse(certificate.validTo),
});

const save = async (folder, certificates, key) => {
  const files = getHttpsFiles(folder);
  await writeWhole(files.key, key);
  await writeWhole(files.certificate, certificates.map(String).join('\n'));
};

export const makeCertificate = async ({ php, folder, names }) => {
  const made = await php.makeCertificate(names);
  await save(folder, [made.certificate], made.key);
  return describe(new X509Certificate(made.certificate));
};

const readKey = (text) => {
  if (/ENCRYPTED/.test(text)) {
    throw new Error('The private key has a password. Ask the seller for the key without one, or remove it first.');
  }
  return createPrivateKey(text);
};

/** Takes the files a seller sends, whatever they are called, and finds out itself what is in each. */
export const useBoughtCertificate = async ({ files, folder, now = Date.now() }) => {
  const certificates = [];
  let keyText;
  for (const file of files) {
    if (/\.(pfx|p12)$/i.test(file)) {
      throw new Error('A .pfx or .p12 file can\'t be used here. Ask the seller for the certificate and its key as .crt, .pem or .key files.');
    }
    if ((await stat(file)).size > MOST_BYTES) {
      throw new Error(`${path.basename(file)} is not a certificate.`);
    }
    const text = await readFile(file, 'utf8');
    certificates.push(...(text.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []).map((block) => new X509Certificate(block)));
    keyText ??= text.match(/-----BEGIN (?:\w+ )*PRIVATE KEY-----[\s\S]+?-----END (?:\w+ )*PRIVATE KEY-----/)?.[0];
  }
  if (certificates.length === 0) {
    throw new Error('None of these files has a certificate. It usually ends in .crt or .pem.');
  }
  if (!keyText) {
    throw new Error('The private key is missing. It usually ends in .key. Choose it together with the certificate.');
  }
  const key = readKey(keyText);
  const own = certificates.find((certificate) => certificate.checkPrivateKey(key));
  if (!own) {
    throw new Error('The certificate and the private key do not belong together.');
  }
  const { names, expiresAt } = describe(own);
  if (expiresAt < now) {
    throw new Error('This certificate has expired.');
  }
  if (names.length === 0) {
    throw new Error('This certificate has no website name in it.');
  }
  // Phones need the certificates in between too, each followed by the one that vouches for it.
  const chain = [own];
  for (let next = own; next; ) {
    next = certificates.find((other) => !chain.includes(other) && next.checkIssued(other));
    if (next) {
      chain.push(next);
    }
  }
  await save(folder, chain, keyText);
  return { names, expiresAt };
};

/** Whether the certificate is there, and still valid for a while. */
export const needsRenewal = ({ folder, expiresAt }, now = Date.now()) => {
  const files = getHttpsFiles(folder);
  return !existsSync(files.certificate) || !existsSync(files.key) || expiresAt - now < RENEW_BEFORE_MS;
};
