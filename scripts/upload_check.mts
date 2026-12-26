// Run with: npx tsx scripts/upload_check.mts
import assert from 'node:assert/strict';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

// stands in for Google's keys, the sites and R2, nothing here reaches the network
const signer = await generateKeyPair('RS256');
const keys = { keys: [{ ...await exportJWK(signer.publicKey), kid: 'real', alg: 'RS256', use: 'sig' }] };
const stored: { url: string, headers: Headers, size: number }[] = [];
const deleted: string[] = [];
let r2Status = 200;
let sites: Record<string, string> = {};
globalThis.fetch = (async (input: any, init: any) => {
    const request = new Request(input, init);
    if (request.url.startsWith('https://www.googleapis.com/')) return Response.json(keys);
    if (/^https:\/\/(karlozrilic\.github\.io|zrilich\.com)\/$/.test(request.url)) {
        const html = sites[new URL(request.url).host];
        if (html === undefined) throw new Error('the site is down');
        return new Response(html);
    }
    if (request.method === 'DELETE') {
        assert.match(request.headers.get('authorization')!, /^AWS4-HMAC-SHA256 /);
        deleted.push(request.url);
        return new Response(null, { status: r2Status === 200 ? 204 : r2Status });
    }
    if (request.method === 'GET') {
        assert.equal(request.url, 'https://account.r2.cloudflarestorage.com/images?list-type=2&prefix=projects%2F');
        assert.match(request.headers.get('authorization')!, /^AWS4-HMAC-SHA256 /);
        const item = (key: string, day: number) => `<Contents><Key>${key}</Key><LastModified>2026-12-0${day}T10:00:00.000Z</LastModified><Size>1</Size></Contents>`;
        return new Response(`<?xml version="1.0"?><ListBucketResult><Name>images</Name>${item('projects/', 1)}${item('projects/old.svg', 2)}${item('projects/a &amp; b.PNG', 5)}${item('projects/notes.txt', 6)}</ListBucketResult>`, { status: r2Status });
    }
    assert.ok(request.url.startsWith('https://account.r2.cloudflarestorage.com/images/'), request.url);
    assert.equal(request.method, 'PUT');
    stored.push({ url: request.url, headers: request.headers, size: (await request.arrayBuffer()).byteLength });
    return new Response('', { status: r2Status });
}) as typeof fetch;

const { default: handler } = await import('../api/upload.js');

function call(req: any) {
    return new Promise<{ status: number, body: any, headers: any }>(resolve => {
        const headers: any = {};
        const res: any = { setHeader(name: string, value: string) { headers[name] = value; },
            status(status: number) { return { json: (body: any) => resolve({ status, body, headers }), end: () => resolve({ status, body: null, headers }) }; } };
        handler({ method: 'POST', query: {}, ...req, headers: { origin: 'http://localhost:3000', ...req.headers } } as any, res);
    });
}

process.env.FIREBASE_PROJECT_ID = 'test-project';
process.env.ADMIN_EMAILS = 'admin@example.com';
const sign = async (email: string) => ({ authorization: `Bearer ${await new SignJWT({ email, email_verified: true })
    .setProtectedHeader({ alg: 'RS256', kid: 'real' })
    .setIssuer('https://securetoken.google.com/test-project').setAudience('test-project')
    .setIssuedAt().setExpirationTime('1h').sign(signer.privateKey)}` });
const admin = await sign('admin@example.com');
const good = { headers: admin, query: { folder: 'projects', name: 'My Logo (1).SVG' }, body: Buffer.from('<svg/>') };

assert.equal((await call(good)).status, 500); // no R2 settings yet
Object.assign(process.env, { R2_ACCOUNT_ID: 'account', R2_BUCKET: 'images', R2_ACCESS_KEY_ID: 'id', R2_SECRET_ACCESS_KEY: 'secret', R2_PUBLIC_URL: 'https://images.example.com/' });

const preflight = await call({ method: 'OPTIONS' });
assert.equal(preflight.status, 204);
assert.match(preflight.headers['Access-Control-Allow-Headers'], /content-type/);
assert.match(preflight.headers['Access-Control-Allow-Methods'], /DELETE/);
assert.equal((await call({ ...good, method: 'PATCH' })).status, 405);
assert.equal((await call({ ...good, method: 'GET', headers: {} })).status, 401);
assert.equal((await call({ ...good, method: 'GET', headers: await sign('someone@example.com') })).status, 403);
assert.equal((await call({ ...good, method: 'GET', query: { folder: 'other' } })).status, 400);
assert.deepEqual((await call({ method: 'GET', headers: admin, query: { folder: 'projects' } })).body,
    { images: ['https://images.example.com/projects/a%20%26%20b.PNG', 'https://images.example.com/projects/old.svg'] });
assert.equal((await call({ ...good, headers: {} })).status, 401);
assert.equal((await call({ ...good, headers: { authorization: 'Bearer garbage' } })).status, 401);
assert.equal((await call({ ...good, headers: await sign('someone@example.com') })).status, 403);

for (const query of [{ folder: 'other', name: 'a.svg' }, { folder: '../projects', name: 'a.svg' }, { name: 'a.svg' },
    { folder: 'projects', name: 'a.html' }, { folder: 'projects', name: 'a.constructor' }, { folder: 'projects', name: 'svg' }, { folder: 'projects' }]) {
    assert.equal((await call({ ...good, query })).status, 400, JSON.stringify(query));
}
assert.equal((await call({ ...good, body: undefined })).status, 400);
assert.equal((await call({ ...good, body: Buffer.alloc(0) })).status, 400);
assert.equal(stored.length, 0);

const first = await call(good);
assert.equal(first.status, 201);
assert.match(first.body.url, /^https:\/\/images\.example\.com\/projects\/my-logo-1-[0-9a-f]{8}\.svg$/);
assert.equal(stored[0].headers.get('content-type'), 'image/svg+xml');
assert.match(stored[0].headers.get('authorization')!, /^AWS4-HMAC-SHA256 Credential=id\/\d+\/auto\/s3\/aws4_request/);
assert.equal(stored[0].size, 6);
assert.notEqual((await call(good)).body.url, first.body.url);
assert.match((await call({ ...good, query: { folder: 'icons', name: '../../čšž.png' } })).body.url, /\.com\/icons\/image-[0-9a-f]{8}\.png$/);

// a video only gets a link, the browser uploads it by itself
const before = stored.length;
const video = await call({ headers: admin, query: { folder: 'camera', name: 'Šibenik 1.MP4' } });
assert.equal(video.status, 200);
assert.match(video.body.url, /^https:\/\/images\.example\.com\/camera\/ibenik-1-[0-9a-f]{8}\.mp4$/);
const link = new URL(video.body.uploadUrl);
assert.equal(link.origin + link.pathname, video.body.url.replace('https://images.example.com', 'https://account.r2.cloudflarestorage.com/images'));
assert.equal(link.searchParams.get('X-Amz-Expires'), '3600');
assert.equal(link.searchParams.get('X-Amz-SignedHeaders'), 'host');
assert.match(link.searchParams.get('X-Amz-Signature')!, /^[0-9a-f]{64}$/);
assert.ok(!video.body.uploadUrl.includes('secret'));
assert.equal(video.body.headers['Content-Type'], 'video/mp4');
assert.equal(stored.length, before);
assert.equal((await call({ query: { folder: 'camera', name: 'a.mp4' } })).status, 401);
assert.equal((await call({ ...good, query: { folder: 'projects', name: 'a.mp4' } })).status, 400);
assert.equal((await call({ ...good, query: { folder: 'camera', name: 'a.mov' } })).status, 400);
assert.match((await call({ ...good, query: { folder: 'camera', name: 'beach.jpg' } })).body.url, /\/camera\/beach-[0-9a-f]{8}\.jpg$/);

// deleting
const remove = (folder: string, name?: string, headers: any = admin) => call({ method: 'DELETE', headers, query: { folder, name } });
assert.equal((await remove('camera', 'beach.jpg', {})).status, 401);
assert.equal((await remove('camera', 'beach.jpg', await sign('someone@example.com'))).status, 403);
for (const [folder, name] of [['other', 'a.svg'], ['camera', '../projects/a.svg'], ['camera', '/a.svg'], ['camera', '..'], ['camera', ''], ['camera', undefined], ['camera', 'backup.zip']] as const) {
    assert.equal((await remove(folder, name)).status, 400, `${folder} ${name}`);
}
sites = { 'karlozrilic.github.io': '<img src="https://images.example.com/projects/logo.svg">', 'zrilich.com': '' };
assert.deepEqual(await remove('projects', 'logo.svg').then(({ status, body }) => [status, body.error]), [409, 'karlozrilic.github.io still shows it, publish first']);
assert.equal(deleted.length, 0);
assert.equal((await remove('icons', 'logo.svg')).status, 200); // same name in another folder
sites = {}; // both are down
assert.equal((await remove('projects', 'a & b.PNG')).status, 200);
assert.equal((await remove('camera', 'clip.mp4')).status, 200);
assert.deepEqual(deleted.map(url => url.replace('https://account.r2.cloudflarestorage.com/images/', '')), ['icons/logo.svg', 'projects/a%20%26%20b.PNG', 'camera/clip.mp4']);

r2Status = 403;
assert.deepEqual((await remove('camera', 'clip.mp4')).body, { error: 'Cloudflare responded with 403' });
assert.deepEqual((await call(good)).body, { error: 'Cloudflare responded with 403' });
assert.deepEqual((await call({ ...good, method: 'GET' })).body, { error: 'Cloudflare responded with 403' });

console.log('all upload checks passed');
