import type { VercelRequest, VercelResponse } from '@vercel/node';
import { AwsClient } from 'aws4fetch';
import { SITE_URLS } from './publish.js';
import { requireAdmin } from './utils/admin.js';
import { setCorsHeaders } from './utils/cors_headers.js';

const FOLDERS = ['projects', 'icons', 'camera'];
const TYPES: Record<string, string> = {
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    avif: 'image/avif',
};
// the ones that play in every browser. Only the camera folder has them
const VIDEO_TYPES: Record<string, string> = {
    mp4: 'video/mp4',
    webm: 'video/webm',
};
const ALL_TYPES = { ...TYPES, ...VIDEO_TYPES };
const UPLOAD_LINK_SECONDS = 3600;
// a name is never used twice, so browsers can keep it
const CACHE_CONTROL = 'public, max-age=31536000, immutable';

const hasKnownType = (name: string) => Object.keys(ALL_TYPES).includes(name.split('.').pop()!.toLowerCase());

// newest first, R2 gives at most 1000 at once
function parseList(xml: string, publicUrl: string) {
    return [...xml.matchAll(/<Contents>(.*?)<\/Contents>/gs)]
        .map(([, item]) => ({
            key: (item.match(/<Key>(.*?)<\/Key>/s)?.[1] ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
            modified: item.match(/<LastModified>(.*?)<\/LastModified>/)?.[1] ?? '',
        }))
        .filter(({ key }) => hasKnownType(key))
        .sort((first, second) => second.modified.localeCompare(first.modified))
        .map(({ key }) => `${publicUrl}/${key.split('/').map(encodeURIComponent).join('/')}`);
}

// The sites have their images built in, so they need the old one until they're published again.
// A site that can't be opened doesn't count, or nothing could be deleted while it's down
async function getSitesWith(image: string) {
    const sites = await Promise.all(Object.values(SITE_URLS).map(async url => {
        try {
            const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
            return (await response.text()).includes(image) ? [new URL(url).host] : [];
        } catch {
            return [];
        }
    }));
    return sites.flat();
}

// Only a signed-in admin can use this.
// GET ?folder=projects|icons|camera returns the urls of the files that are already there.
// POST ?folder=projects|icons|camera&name=logo.svg with the file as the body (application/octet-stream)
// puts it in the R2 bucket and returns its public url.
// POST ?folder=camera&name=clip.mp4 without a body returns a link for uploading the video straight to the bucket,
// because Vercel refuses bodies over 4.5 MB. The bucket's CORS policy has to allow PUT from the site.
// DELETE ?folder=projects|icons|camera&name=logo-1a2b3c4d.svg deletes that file, unless one of the sites still shows it.
export default async function handler(req: VercelRequest, res: VercelResponse) {
    setCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }

    if (!['GET', 'POST', 'DELETE'].includes(req.method ?? '')) {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    if (!await requireAdmin(req, res)) return;

    const { R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_PUBLIC_URL } = process.env;
    if (!R2_ACCOUNT_ID || !R2_BUCKET || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_PUBLIC_URL) {
        return res.status(500).json({ error: 'Upload is not configured' });
    }

    const folder = String(req.query.folder ?? '');
    if (!FOLDERS.includes(folder)) {
        return res.status(400).json({ error: 'Unknown folder' });
    }

    const publicUrl = R2_PUBLIC_URL.replace(/\/$/, '');
    const bucketUrl = `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_BUCKET}`;
    const r2 = new AwsClient({ accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto' });

    if (req.method === 'GET') {
        try {
            const response = await r2.fetch(`${bucketUrl}?list-type=2&prefix=${folder}%2F`);
            const body = await response.text();
            if (!response.ok) {
                console.error('R2 refused the list:', response.status, body);
                return res.status(502).json({ error: `Cloudflare responded with ${response.status}` });
            }
            res.setHeader('Cache-Control', 'no-store');
            return res.status(200).json({ images: parseList(body, publicUrl) });
        } catch (error) {
            console.error('R2 list failed:', error);
            return res.status(502).json({ error: 'Cloudflare could not be reached' });
        }
    }

    if (req.method === 'DELETE') {
        const name = String(req.query.name ?? '');
        if (name.includes('/') || !hasKnownType(name)) {
            return res.status(400).json({ error: 'Unknown file' });
        }

        const path = `${folder}/${encodeURIComponent(name)}`;
        const sites = await getSitesWith(`${publicUrl}/${path}`);
        if (sites.length) {
            return res.status(409).json({ error: `${sites.join(' and ')} still shows it, publish first` });
        }

        try {
            const response = await r2.fetch(`${bucketUrl}/${path}`, { method: 'DELETE' });
            if (!response.ok) {
                console.error('R2 refused to delete:', response.status, await response.text());
                return res.status(502).json({ error: `Cloudflare responded with ${response.status}` });
            }
        } catch (error) {
            console.error('R2 delete failed:', error);
            return res.status(502).json({ error: 'Cloudflare could not be reached' });
        }
        return res.status(200).json({ ok: true });
    }

    const [, rawName, extension] = String(req.query.name ?? '').toLowerCase().match(/^(.*)\.([a-z0-9]+)$/s) ?? [];
    const types = folder === 'camera' ? ALL_TYPES : TYPES;
    if (!extension || !Object.keys(types).includes(extension)) {
        return res.status(400).json({ error: `Only ${Object.keys(types).join(', ')} files` });
    }

    // the random part keeps a second logo.svg from replacing the first one
    const name = rawName.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'image';
    const key = `${folder}/${name}-${crypto.randomUUID().slice(0, 8)}.${extension}`;
    const headers = { 'Content-Type': types[extension], 'Cache-Control': CACHE_CONTROL };

    if (Object.keys(VIDEO_TYPES).includes(extension)) {
        const signed = await r2.sign(`${bucketUrl}/${key}?X-Amz-Expires=${UPLOAD_LINK_SECONDS}`, { method: 'PUT', aws: { signQuery: true } });
        return res.status(200).json({ uploadUrl: signed.url, headers, url: `${publicUrl}/${key}` });
    }

    const file = req.body;
    if (!Buffer.isBuffer(file) || !file.length) {
        return res.status(400).json({ error: 'The file is empty' });
    }

    try {
        const response = await r2.fetch(`${bucketUrl}/${key}`, {
            method: 'PUT',
            headers,
            body: new Uint8Array(file),
        });
        if (!response.ok) {
            console.error('R2 refused the upload:', response.status, await response.text());
            return res.status(502).json({ error: `Cloudflare responded with ${response.status}` });
        }
    } catch (error) {
        console.error('R2 upload failed:', error);
        return res.status(502).json({ error: 'Cloudflare could not be reached' });
    }

    return res.status(201).json({ url: `${publicUrl}/${key}` });
}
