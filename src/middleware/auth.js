import jwt from 'jsonwebtoken';
import { UserService } from '../services/userService.js';

export const authenticate = async (req, res, next) => {
    // Correlation id for direct 4xx serializers below. requestId middleware runs
    // before auth, so req.requestId is set; fall back to undefined defensively.
    const requestId = req?.requestId;
    const withId = (body) => (requestId ? { ...body, requestId } : body);
    try {
        const token = req.header('Authorization')?.replace('Bearer ', '');

        if (!token) {
            return res
                .status(401)
                .json(withId({ message: 'Access denied. No token provided.' }));
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        if (decoded.accountClass !== 'user' || decoded.tokenType !== 'access') {
            return res.status(401).json({ message: 'Invalid token.' });
        }

        const user = await UserService.findById(decoded.id);

        if (!user) {
            return res
                .status(401)
                .json(withId({ message: 'Invalid token or user not found.' }));
        }

        if (!user.isActive) {
            return res
                .status(401)
                .json(withId({ message: 'User is inactive.' }));
        }

        req.user = user;
        next();
    } catch (error) {
        res.status(401).json(withId({ message: 'Invalid token.' }));
    }
};

export default authenticate;
