// Run with: npx tsx scripts/publish_check.mts
import assert from 'node:assert/strict';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

// stands in for Google's keys and GitHub, nothing here reaches the network
const signer = await generateKeyPair('RS256');
const googleKeys = { keys: [{ ...await exportJWK(signer.publicKey), kid: 'real', alg: 'RS256', use: 'sig' }] };
const run = (id: number, status: string, conclusion: string | null) => ({
    id, status, conclusion, run_started_at: '2026-01-01T10:00:00Z', updated_at: '2026-01-01T10:01:00Z',
    head_sha: 'abcdef1234567', head_commit: { message: 'title\n\nbody' }, html_url: `https://github.com/run/${id}`,
});
const dispatched: string[] = [];
let zrilichDown = false;
let compareFails = false;
// what zrilich.com answers, the portfolio is always fine
let zrilichSite: () => Response = () => new Response('');
globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input?.url ?? input);
    if (url.startsWith('https://www.googleapis.com/')) return Response.json(googleKeys);
    if (url === 'https://karlozrilic.github.io') return new Response('');
    if (url === 'https://zrilich.com') return zrilichSite();
    assert.ok(url.startsWith('https://api.github.com/repos/'), `unexpected request to ${url}`);
    if (zrilichDown && url.includes('/zrilich/')) return new Response('', { status: 404 });
    if (url.includes('/compare/')) {
        assert.ok(url.endsWith('/compare/abcdef1234567...master'), url);
        if (compareFails) return new Response('', { status: 404 });
        const messages = ['one', 'two', 'three', 'four', 'five', 'six\n\nbody'];
        return Response.json({ ahead_by: 6, commits: messages.map(message => ({ commit: { message } })) });
    }
    if (init?.method === 'POST') {
        dispatched.push(url);
        return new Response(null, { status: 204 });
    }
    return Response.json({ workflow_runs: [run(3, 'in_progress', null), run(2, 'completed', 'failure'), run(1, 'completed', 'success')] });
}) as typeof fetch;

const { default: handler } = await import('../api/publish.js');

function call(req: any) {
    return new Promise<{ status: number, body: any }>(resolve => {
        const res: any = { headers: {}, setHeader(k: string, v: string) { this.headers[k] = v; },
            status(code: number) { return { json: (body: any) => resolve({ status: code, body }), end: () => resolve({ status: code, body: null }) }; } };
        handler({ headers: { origin: 'http://localhost:3000', ...req.headers }, method: req.method, query: req.query ?? {} } as any, res);
    });
}

process.env.FIREBASE_PROJECT_ID = 'portfolio-cfbc1';
process.env.GITHUB_TOKEN = 'not-used-in-these-checks';
process.env.ADMIN_EMAILS = 'kazrile@gmail.com';

assert.equal((await call({ method: 'OPTIONS' })).status, 204);
assert.equal((await call({ method: 'DELETE' })).status, 405);
assert.equal((await call({ method: 'GET' })).status, 401);
assert.equal((await call({ method: 'POST' })).status, 401);
assert.equal((await call({ method: 'POST', headers: { authorization: 'Bearer garbage' } })).status, 401);

// a correctly shaped token for the right project, but signed by someone else's key
const { privateKey } = await generateKeyPair('RS256');
const forged = await new SignJWT({ email: 'kazrile@gmail.com', email_verified: true })
    .setProtectedHeader({ alg: 'RS256', kid: 'fake' })
    .setIssuer('https://securetoken.google.com/portfolio-cfbc1').setAudience('portfolio-cfbc1')
    .setIssuedAt().setExpirationTime('1h').sign(privateKey);
assert.equal((await call({ method: 'POST', headers: { authorization: `Bearer ${forged}` } })).status, 401);

const sign = (email: string) => new SignJWT({ email, email_verified: true })
    .setProtectedHeader({ alg: 'RS256', kid: 'real' })
    .setIssuer('https://securetoken.google.com/portfolio-cfbc1').setAudience('portfolio-cfbc1')
    .setIssuedAt().setExpirationTime('1h').sign(signer.privateKey);
const stranger = { authorization: `Bearer ${await sign('someone@example.com')}` };
const admin = { authorization: `Bearer ${await sign('kazrile@gmail.com')}` };

assert.equal((await call({ method: 'GET', headers: stranger })).status, 403);
assert.equal((await call({ method: 'POST', headers: stranger })).status, 403);

const status = await call({ method: 'GET', headers: admin });
assert.equal(status.status, 200);
assert.deepEqual(Object.keys(status.body), ['portfolio', 'zrilich']);
assert.equal(status.body.zrilich.latest.id, 3);
assert.equal(status.body.zrilich.latest.finishedAt, null);
assert.equal(status.body.zrilich.live.id, 1);
assert.equal(status.body.zrilich.live.finishedAt, '2026-01-01T10:01:00Z');
assert.equal(status.body.zrilich.live.message, 'title');
assert.deepEqual(status.body.zrilich.unpublished, { count: 6, messages: ['six', 'five', 'four', 'three', 'two'] });
assert.equal(status.body.zrilich.up, true);

const down = () => { throw new TypeError('fetch failed'); };
const answer = (code: number) => () => new Response('', { status: code });
for (const [site, up] of [[down, false], [answer(404), false], [answer(502), false], [answer(403), true], [answer(200), true]] as const) {
    zrilichSite = site;
    const { body } = await call({ method: 'GET', headers: admin });
    assert.equal(body.zrilich.up, up);
    assert.equal(body.portfolio.up, true);
}

compareFails = true;
const unknown = await call({ method: 'GET', headers: admin });
assert.equal(unknown.body.zrilich.unpublished, null);
assert.equal(unknown.body.zrilich.live.id, 1);
compareFails = false;

for (const site of ['nope', 'toString']) {
    assert.equal((await call({ method: 'POST', headers: admin, query: { site } })).status, 400);
}
assert.equal(dispatched.length, 0);

// no site means the portfolio, the live admin still calls it that way
assert.deepEqual(await call({ method: 'POST', headers: admin }), { status: 202, body: { ok: true, previousRunId: 3 } });
assert.equal((await call({ method: 'POST', headers: admin, query: { site: 'zrilich' } })).status, 202);
assert.deepEqual(dispatched.map(url => url.split('/')[5]), ['karlozrilic.github.io', 'zrilich']);

zrilichDown = true;
const partial = await call({ method: 'GET', headers: admin });
assert.equal(partial.body.zrilich.error, 'GitHub responded with 404');
assert.equal(partial.body.zrilich.up, true);
assert.equal(partial.body.portfolio.live.id, 1);
assert.equal((await call({ method: 'POST', headers: admin, query: { site: 'zrilich' } })).status, 502);

delete process.env.ADMIN_EMAILS;
assert.equal((await call({ method: 'POST', headers: { authorization: 'Bearer x' } })).status, 500);

console.log('all publish checks passed');
