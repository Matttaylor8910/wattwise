/**
 * One-time admin step: register the app's domain with Tesla's Fleet API.
 *
 *   npm run register-partner
 *
 * Run it after the first deploy, once the public key is being served at
 * https://<domain>/.well-known/appspecific/com.tesla.3p.public-key.pem.
 * It is idempotent. Credentials come from Secret Manager using your gcloud
 * login (`gcloud auth login`); nothing secret is printed.
 */
import { execFileSync } from 'node:child_process';
import { PARTNER_DOMAIN } from '../config';
import { ensurePartnerRegistered } from '../tesla/partner';

const PROJECT = process.env.GCLOUD_PROJECT ?? 'wattwise-tesla-4821';

function gcloudToken(): string {
  return execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
}

async function secret(name: string, token: string): Promise<string> {
  const res = await fetch(
    `https://secretmanager.googleapis.com/v1/projects/${PROJECT}/secrets/${name}/versions/latest:access`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) throw new Error(`Could not read secret ${name} (HTTP ${res.status})`);
  const body = (await res.json()) as { payload?: { data?: string } };
  if (!body.payload?.data) throw new Error(`Secret ${name} is empty`);
  return Buffer.from(body.payload.data, 'base64').toString('utf8').trim();
}

async function record(token: string, fields: Record<string, unknown>): Promise<void> {
  const typed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === 'boolean') typed[k] = { booleanValue: v };
    else if (typeof v === 'number') typed[k] = { integerValue: String(v) };
    else if (v instanceof Date) typed[k] = { timestampValue: v.toISOString() };
    else if (v === null || v === undefined) typed[k] = { nullValue: null };
    else typed[k] = { stringValue: String(v) };
  }
  const mask = Object.keys(fields).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/private/partner?${mask}`,
    {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: typed }),
    },
  );
  if (!res.ok) console.warn(`Could not record the result in Firestore (HTTP ${res.status}); the registration itself is unaffected.`);
}

async function main(): Promise<void> {
  const domain = process.argv[2] ?? PARTNER_DOMAIN;
  const token = gcloudToken();

  const keyUrl = `https://${domain}/.well-known/appspecific/com.tesla.3p.public-key.pem`;
  const key = await fetch(keyUrl);
  if (!key.ok || !(await key.text()).includes('BEGIN PUBLIC KEY')) {
    throw new Error(`The public key is not being served at ${keyUrl} (HTTP ${key.status}). Deploy hosting first.`);
  }

  const [clientId, clientSecret] = await Promise.all([secret('TESLA_CLIENT_ID', token), secret('TESLA_CLIENT_SECRET', token)]);
  const result = await ensurePartnerRegistered({ clientId, clientSecret }, domain);
  const now = new Date();
  await record(token, {
    registered: result.registered,
    domain: result.domain,
    keyTail: result.keyTail ?? null,
    error: result.error ?? null,
    status: result.status ?? null,
    checkedAt: now,
    ...(result.registered ? { registeredAt: now } : {}),
  });

  if (!result.registered) {
    throw new Error(`Tesla did not register ${domain}: ${result.error ?? 'unknown error'}${result.status ? ` (HTTP ${result.status})` : ''}`);
  }
  console.log(
    result.alreadyRegistered
      ? `${domain} was already registered with Tesla (key ending ${result.keyTail ?? '?'}).`
      : `${domain} is now registered with Tesla (key ending ${result.keyTail ?? '?'}).`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
