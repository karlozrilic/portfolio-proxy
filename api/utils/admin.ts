import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createRemoteJWKSet, jwtVerify } from 'jose';

// Google's public keys for Firebase ID tokens
const firebaseKeys = createRemoteJWKSet(
    new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);

// Only a signed-in admin gets true, everyone else already got their answer
export async function requireAdmin(req: VercelRequest, res: VercelResponse): Promise<boolean> {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    const admins = (process.env.ADMIN_EMAILS ?? '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean);

    if (!projectId || !admins.length) {
        res.status(500).json({ error: 'Admin sign-in is not configured' });
        return false;
    }

    const token = req.headers.authorization?.replace(/^Bearer /, '');
    if (!token) {
        res.status(401).json({ error: 'Unauthorized' });
        return false;
    }

    try {
        const { payload } = await jwtVerify(token, firebaseKeys, {
            issuer: `https://securetoken.google.com/${projectId}`,
            audience: projectId,
        });
        const email = String(payload.email ?? '').toLowerCase();
        if (payload.email_verified !== true || !admins.includes(email)) {
            res.status(403).json({ error: 'Forbidden' });
            return false;
        }
    } catch {
        res.status(401).json({ error: 'Unauthorized' });
        return false;
    }

    return true;
}
