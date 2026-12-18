import type { VercelRequest, VercelResponse } from '@vercel/node';
import { AwsClient } from 'aws4fetch';
import { requireAdmin } from './utils/admin.js';
import { setCorsHeaders } from './utils/cors_headers.js';

const FOLDERS = ['projects', 'icons'];
const TYPES: Record<string, string> = {
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    avif: 'image/avif',
};

// newest first, R2 gives at most 1000 at once
function parseList(xml: string, publicUrl: string) {
    return [...xml.matchAll(/<Contents>(.*?)<\/Contents>/gs)]
        .map(([, item]) => ({
            key: (item.match(/<Key>(.*?)<\/Key>/s)?.[1] ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
            modified: item.match(/<LastModified>(.*?)<\/LastModified>/)?.[1] ?? '',
        }))
        .filter(({ key }) => Object.keys(TYPES).includes(key.split('.').pop()!.toLowerCase()))
        .sort((a, b) => b.modified.localeCompare(a.modified))
        .map(({ key }) => `${publicUrl}/${key.split('/').map(encodeURIComponent).join('/')}`);
}

// Only a signed-in admin can use this.
// GET ?folder=projects|icons returns the urls of the images that are already there.
// POST ?folder=projects|icons&name=logo.svg with the file as the body (application/octet-stream)
// puts it in the R2 bucket and returns its public url.
export default async function handler(req: VercelRequest, res: VercelResponse) {
    setCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }

    if (req.method !== 'GET' && req.method !== 'POST') {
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

    const [, rawName, extension] = String(req.query.name ?? '').toLowerCase().match(/^(.*)\.([a-z]+)$/s) ?? [];
    if (!extension || !Object.keys(TYPES).includes(extension)) {
        return res.status(400).json({ error: `Only ${Object.keys(TYPES).join(', ')} files` });
    }

    const file = req.body;
    if (!Buffer.isBuffer(file) || !file.length) {
        return res.status(400).json({ error: 'The file is empty' });
    }

    // the random part keeps a second logo.svg from replacing the first one
    const name = rawName.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'image';
    const key = `${folder}/${name}-${crypto.randomUUID().slice(0, 8)}.${extension}`;

    try {
        const response = await r2.fetch(`${bucketUrl}/${key}`, {
            method: 'PUT',
            headers: {
                'Content-Type': TYPES[extension],
                // a name is never used twice, so browsers can keep it
                'Cache-Control': 'public, max-age=31536000, immutable',
            },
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
