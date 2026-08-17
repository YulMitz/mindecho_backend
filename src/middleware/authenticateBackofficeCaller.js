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

    const claims = jwt.decode(token);
    if (claims?.accountClass === 'staff') {
        return authenticateStaff(req, res, next);
    }
    if (claims?.accountClass === 'user') {
        return authenticate(req, res, () => requireDev(req, res, next));
    }
    return res.status(401).json({ message: 'Invalid token.' });
};

export default authenticateBackofficeCaller;
