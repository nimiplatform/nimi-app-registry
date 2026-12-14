import { createHash, createHmac } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { maxRealmSnapshotBytes, realmSnapshotPath } from './hosted-products.mjs';

const repository = 'nimiplatform/nimi-app-registry';
const objectKey = 'realm/snapshot.json';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value).digest();

function signPut(url, body, accessKey, secretKey, now) {
  const timestamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = timestamp.slice(0, 8);
  const scope = day + '/auto/s3/aws4_request';
  const payloadHash = sha256(body);
  const headers = {
    'cache-control': 'no-cache',
    'content-type': 'application/json; charset=utf-8',
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': timestamp,
  };
  const names = Object.keys(headers).sort();
  const signed = names.join(';');
  const canonical = names.map((name) => name + ':' + headers[name] + '\n').join('');
  const request = ['PUT', url.pathname, '', canonical, signed, payloadHash].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', timestamp, scope, sha256(request)].join('\n');
  let key = 'AWS4' + secretKey;
  for (const part of [day, 'auto', 's3', 'aws4_request']) key = hmac(key, part);
  const signature = hmac(key, toSign).toString('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
  return headers;
}

function publication(snapshot, revision) {
  if (!/^[a-f0-9]{40}$/u.test(revision)) throw new Error('Expected a full GITHUB_SHA');
  const clients = snapshot?.clients;
  if (snapshot?.schema_version !== 1 || Object.keys(snapshot).length !== 2 ||
      !clients || typeof clients !== 'object' || Array.isArray(clients) || !Object.keys(clients).length)
    throw new Error('Expected a non-empty Realm snapshot with schema_version 1 and clients');
  for (const [id, client] of Object.entries(clients)) {
    if (!['web', 'android-app-link'].includes(client?.kind) || Object.hasOwn(client, 'client_id'))
      throw new Error('Invalid public Realm client: ' + id);
  }
  const body = Buffer.from(JSON.stringify({ schema_version: 1, repository, revision, clients }) + '\n');
  if (body.length > maxRealmSnapshotBytes) throw new Error('Published Realm snapshot exceeds 4 MiB');
  return body;
}

export async function publishRealmSnapshot(snapshot, env, { request = fetch, now = new Date() } = {}) {
  const body = publication(snapshot, env.GITHUB_SHA);
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const bucket = env.CLOUDFLARE_REGISTRY_BUCKET;
  const accessKey = env.CLOUDFLARE_R2_ACCESS_KEY_ID;
  const secretKey = env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;
  if (!/^[a-f0-9]{32}$/u.test(account)) throw new Error('Invalid CLOUDFLARE_ACCOUNT_ID');
  if (!bucket || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucket)) throw new Error('Invalid CLOUDFLARE_REGISTRY_BUCKET');
  if (!accessKey?.trim() || !secretKey?.trim()) throw new Error('Missing R2 credentials');
  const publicUrl = new URL(env.CLOUDFLARE_REGISTRY_PUBLIC_URL);
  if (publicUrl.protocol !== 'https:' || publicUrl.href !== publicUrl.origin + '/' + objectKey)
    throw new Error('CLOUDFLARE_REGISTRY_PUBLIC_URL must be the public HTTPS URL for ' + objectKey);
  const uploadUrl = new URL(`https://${account}.r2.cloudflarestorage.com/${bucket}/${objectKey}`);
  const put = await request(uploadUrl, {
    method: 'PUT',
    headers: signPut(uploadUrl, body, accessKey, secretKey, now),
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (put.status !== 200) throw new Error('R2 snapshot upload failed with HTTP ' + put.status);
  const readback = await request(publicUrl, {
    headers: { 'cache-control': 'no-cache' },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (readback.status !== 200) throw new Error('Public snapshot read failed with HTTP ' + readback.status);
  let offset = 0;
  for await (const chunk of readback.body) {
    if (!body.subarray(offset, offset + chunk.length).equals(chunk))
      throw new Error('Public Realm snapshot differs from the upload');
    offset += chunk.length;
  }
  if (offset !== body.length) throw new Error('Public Realm snapshot is truncated');
}

if (import.meta.main) {
  const file = await lstat(realmSnapshotPath);
  if (!file.isFile() || file.size > maxRealmSnapshotBytes) throw new Error('Invalid Realm snapshot file');
  const snapshot = JSON.parse(await readFile(realmSnapshotPath, 'utf8'));
  await publishRealmSnapshot(snapshot, process.env);
  console.log(`Published and verified ${Object.keys(snapshot.clients).length} Realm clients at ${process.env.GITHUB_SHA}.`);
}
