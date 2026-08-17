import prisma from '../config/database.js';

const getBootstrapSet = () =>
    new Set(
        (process.env.ADMIN_USERNAMES || '')
            .split(',')
            .map((value) => value.trim().toLowerCase())
            .filter(Boolean)
    );

const grantDeveloperScope = (req, next) => {
    req.dev = req.user;
    req.callerScope = { kind: 'developer' };
    return next();
};

export const requireDev = async (req, res, next) => {
    if (!req.user) {
        return res.status(403).json({ message: 'Forbidden — developer only' });
    }
    if (req.user.role === 'DEV') return grantDeveloperScope(req, next);

    const devCount = await prisma.user.count({ where: { role: 'DEV' } });
    if (devCount === 0) {
        const bootstrapSet = getBootstrapSet();
        const candidates = [req.user.email, req.user.userId]
            .filter(Boolean)
            .map((value) => value.toLowerCase());
        if (candidates.some((value) => bootstrapSet.has(value))) {
            console.warn(
                'requireDev bootstrap fallback used because no DEV role exists'
            );
            return grantDeveloperScope(req, next);
        }
    }

    return res.status(403).json({ message: 'Forbidden — developer only' });
};

export default requireDev;
