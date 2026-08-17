import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import prisma from '../config/database.js';

const staffToken = (id, tokenType, expiresIn) =>
    jwt.sign({ id, accountClass: 'staff', tokenType }, process.env.JWT_SECRET, {
        expiresIn,
    });

const tokenHash = (token) =>
    crypto.createHash('sha256').update(token).digest('hex');

const findValidRefreshToken = async (refreshToken) => {
    const claims = jwt.verify(refreshToken, process.env.JWT_SECRET);
    if (claims.accountClass !== 'staff' || claims.tokenType !== 'refresh') {
        return null;
    }

    const stored = await prisma.staffRefreshToken.findUnique({
        where: { tokenHash: tokenHash(refreshToken) },
        include: {
            staffAccount: { include: { organization: true } },
        },
    });
    if (
        !stored ||
        (stored.staffAccountId && stored.staffAccountId !== claims.id) ||
        stored.staffAccount.id !== claims.id ||
        stored.revokedAt ||
        stored.expiresAt <= new Date() ||
        !stored.staffAccount.isActive ||
        !stored.staffAccount.organization.isActive
    ) {
        return null;
    }
    return stored;
};

export const login = async (req, res) => {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string') {
        return res
            .status(400)
            .json({ message: 'Email and password are required.' });
    }

    const staff = await prisma.staffAccount.findUnique({
        where: { email: email.trim().toLowerCase() },
        include: { organization: true },
    });
    const passwordMatches =
        staff && (await bcrypt.compare(password, staff.password));
    if (
        !staff ||
        !passwordMatches ||
        !staff.isActive ||
        !staff.organization.isActive
    ) {
        return res.status(401).json({ message: 'Invalid credentials.' });
    }

    const accessToken = staffToken(
        staff.id,
        'access',
        process.env.STAFF_ACCESS_TOKEN_EXPIRE || '1h'
    );
    const refreshToken = staffToken(
        staff.id,
        'refresh',
        process.env.STAFF_REFRESH_TOKEN_EXPIRE || '30d'
    );
    const refreshClaims = jwt.decode(refreshToken);

    await prisma.staffRefreshToken.create({
        data: {
            staffAccountId: staff.id,
            tokenHash: tokenHash(refreshToken),
            expiresAt: new Date(refreshClaims.exp * 1000),
        },
    });

    return res.json({
        accessToken,
        refreshToken,
        staff: {
            id: staff.id,
            email: staff.email,
            name: staff.name,
            jobTitle: staff.jobTitle,
            role: staff.role,
            organizationId: staff.organizationId,
        },
    });
};

export const refresh = async (req, res) => {
    const { refreshToken } = req.body || {};
    if (typeof refreshToken !== 'string') {
        return res.status(401).json({ message: 'Invalid refresh token.' });
    }

    try {
        const stored = await findValidRefreshToken(refreshToken);
        if (!stored) {
            return res.status(401).json({ message: 'Invalid refresh token.' });
        }

        return res.json({
            accessToken: staffToken(
                stored.staffAccount.id,
                'access',
                process.env.STAFF_ACCESS_TOKEN_EXPIRE || '1h'
            ),
        });
    } catch {
        return res.status(401).json({ message: 'Invalid refresh token.' });
    }
};

export const logout = async (req, res) => {
    const { refreshToken } = req.body || {};
    if (typeof refreshToken !== 'string') return res.status(204).end();

    try {
        const stored = await findValidRefreshToken(refreshToken);
        if (stored) {
            await prisma.staffRefreshToken.update({
                where: { id: stored.id },
                data: { revokedAt: new Date() },
            });
        }
    } catch {
        // Logout is intentionally idempotent for invalid or expired tokens.
    }
    return res.status(204).end();
};
