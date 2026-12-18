import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { setCorsHeaders } from './utils/cors_headers.js';

const REPOS: Record<string, string> = {
    portfolio: 'karlozrilic/karlozrilic.github.io',
    zrilich: 'karlozrilic/zrilich',
};
const SITE_URLS: Record<string, string> = {
    portfolio: 'https://karlozrilic.github.io',
    zrilich: 'https://zrilich.com',
};
const WORKFLOW = 'deploy.yml';
const BRANCH = 'master';

// Google's public keys for Firebase ID tokens
const firebaseKeys = createRemoteJWKSet(
    new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);

function github(repo: string, path: string, init?: RequestInit) {
    return fetch(`https://api.github.com/repos/${repo}/${path}`, {
        ...init,
        headers: {
            Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
        },
    });
}

function toRun(run: any) {
    return run ? {
        id: run.id,
        status: run.status,
        conclusion: run.conclusion,
        startedAt: run.run_started_at,
        finishedAt: run.status === 'completed' ? run.updated_at : null,
        commit: run.head_sha.slice(0, 7),
        message: run.head_commit?.message.split('\n')[0] ?? '',
        url: run.html_url,
    } : null;
}

async function getRuns(repo: string): Promise<any[]> {
    const response = await github(repo, `actions/workflows/${WORKFLOW}/runs?per_page=20`);
    if (!response.ok) throw new Error(`GitHub responded with ${response.status}`);
    return (await response.json()).workflow_runs;
}

// commits on the main branch that aren't on the site yet, null when GitHub can't tell
async function getUnpublished(repo: string, liveSha: string) {
    try {
        const response = await github(repo, `compare/${liveSha}...${BRANCH}`);
        if (!response.ok) return null;
        const { ahead_by, commits } = await response.json();
        return {
            count: ahead_by as number,
            // newest first
            messages: commits.slice(-5).reverse().map((commit: any) => commit.commit.message.split('\n')[0]) as string[],
        };
    } catch {
        return null;
    }
}

// latest = the newest run in any state, live = the newest one that made it to the site
async function getStatus(repo: string) {
    const runs = await getRuns(repo);
    const live = runs.find(run => run.conclusion === 'success');
    return { latest: toRun(runs[0]), live: toRun(live), unpublished: live ? await getUnpublished(repo, live.head_sha) : null };
}

async function isUp(url: string) {
    try {
        const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
        // Cloudflare may refuse a bot with 403 or 429, the site still works for people
        return response.ok || response.status === 403 || response.status === 429;
    } catch {
        return false;
    }
}

// Only a signed-in admin can use this.
// GET returns the publish status of every site, POST ?site=portfolio|zrilich rebuilds one.
export default async function handler(req: VercelRequest, res: VercelResponse) {
    setCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }

    if (req.method !== 'GET' && req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const projectId = process.env.FIREBASE_PROJECT_ID;
    const admins = (process.env.ADMIN_EMAILS ?? '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean);

    if (!projectId || !process.env.GITHUB_TOKEN || !admins.length) {
        return res.status(500).json({ error: 'Publish is not configured' });
    }

    const token = req.headers.authorization?.replace(/^Bearer /, '');
    if (!token) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
        const { payload } = await jwtVerify(token, firebaseKeys, {
            issuer: `https://securetoken.google.com/${projectId}`,
            audience: projectId,
        });
        const email = String(payload.email ?? '').toLowerCase();
        if (payload.email_verified !== true || !admins.includes(email)) {
            return res.status(403).json({ error: 'Forbidden' });
        }
    } catch {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    if (req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store');
        const sites = await Promise.all(Object.entries(REPOS).map(async ([site, repo]) => {
            const [status, up] = await Promise.all([
                // one site failing shouldn't hide the other
                getStatus(repo).catch((error: Error) => ({ latest: null, live: null, unpublished: null, error: error.message })),
                isUp(SITE_URLS[site]),
            ]);
            return [site, { ...status, up }];
        }));
        return res.status(200).json(Object.fromEntries(sites));
    }

    const site = String(req.query.site ?? 'portfolio');
    if (!Object.keys(REPOS).includes(site)) {
        return res.status(400).json({ error: 'Unknown site' });
    }

    // GitHub doesn't say which run it starts, so the caller waits for one that isn't this
    let previousRunId: number | null;
    try {
        previousRunId = (await getRuns(REPOS[site]))[0]?.id ?? null;
    } catch (error) {
        return res.status(502).json({ error: (error as Error).message });
    }

    const response = await github(REPOS[site], `actions/workflows/${WORKFLOW}/dispatches`, {
        method: 'POST',
        body: JSON.stringify({ ref: BRANCH }),
    });

    if (!response.ok) {
        return res.status(502).json({ error: `GitHub responded with ${response.status}` });
    }

    return res.status(202).json({ ok: true, previousRunId });
}
