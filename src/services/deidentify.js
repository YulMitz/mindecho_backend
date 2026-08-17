import crypto from 'node:crypto';
import { isPractitionerScope, requireCallerScope } from './callerScope.js';

export function subjectPseudonym(subjectId) {
    const secret = process.env.STAFF_PSEUDONYM_SECRET;
    if (!secret) throw new Error('STAFF_PSEUDONYM_SECRET is required');
    const digest = crypto
        .createHmac('sha256', secret)
        .update(subjectId)
        .digest('hex');
    return `subject-${digest.slice(0, 16)}`;
}

export function deidentifyUser(user, callerScope) {
    requireCallerScope(callerScope);
    if (!isPractitionerScope(callerScope)) return user;

    const {
        id,
        userId,
        name,
        email,
        nickname,
        avatar,
        dateOfBirth,
        ...nonIdentifying
    } = user;
    return {
        ...nonIdentifying,
        pseudonym: subjectPseudonym(id || userId),
    };
}
