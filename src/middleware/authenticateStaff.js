import jwt from 'jsonwebtoken';
import prisma from '../config/database.js';

export const authenticateStaff = async (req, res, next) => {
    try {
        const token = req.header('Authorization')?.replace('Bearer ', '');
        if (!token) {
            return res
                .status(401)
                .json({ message: 'Access denied. No token provided.' });
        }

        const claims = jwt.verify(token, process.env.JWT_SECRET);
        if (claims.accountClass !== 'staff' || claims.tokenType !== 'access') {
            return res.status(401).json({ message: 'Invalid token.' });
        }

        const staff = await prisma.staffAccount.findUnique({
            where: { id: claims.id },
            include: { organization: true },
        });
        if (!staff || !staff.isActive || !staff.organization.isActive) {
            return res.status(401).json({ message: 'Invalid token.' });
        }

        req.staff = staff;
        req.callerScope = {
            kind: 'practitioner',
            organizationId: staff.organizationId,
        };
        return next();
    } catch {
        return res.status(401).json({ message: 'Invalid token.' });
    }
};

export default authenticateStaff;
