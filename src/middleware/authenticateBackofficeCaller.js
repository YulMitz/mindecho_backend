import jwt from 'jsonwebtoken';
import { authenticate } from './auth.js';
import { authenticateStaff } from './authenticateStaff.js';
import { requireDev } from './requireDev.js';

export const authenticateBackofficeCaller = async (req, res, next) => {
    const token = req.header('Authorization')?.replace('Bearer ', '');
    if (!token) {
        return res
            .status(401)
            .json({ message: 'Access denied. No token provided.' });
    }

    // UNVERIFIED CLAIMS — jwt.decode() does NOT check the signature. Anyone can mint a
    // token carrying any value here. This is safe for ROUTING ONLY: whichever branch we
    // take, the middleware we delegate to performs the real jwt.verify() and rejects a
    // forged token.
    //
    // Never read any other field from this object, and never let its value reach a log,
    // a cache, a database query, or an authorization decision. A line such as
    //     if (unverifiedClaims.organizationId !== req.params.orgId) return res.status(403);
    // would look like tenant isolation while being trivially bypassed by self-signing a
    // token with someone else's organization id. Read identity and tenancy from
    // `req.user` / `req.staff` after the downstream middleware has verified the token.
    const unverifiedClaims = jwt.decode(token);
    if (unverifiedClaims?.accountClass === 'staff') {
        return authenticateStaff(req, res, next);
    }
    if (unverifiedClaims?.accountClass === 'user') {
        return authenticate(req, res, () => requireDev(req, res, next));
    }
    return res.status(401).json({ message: 'Invalid token.' });
};

export default authenticateBackofficeCaller;
