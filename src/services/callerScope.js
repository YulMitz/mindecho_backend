export function requireCallerScope(callerScope) {
    const validDeveloper = callerScope?.kind === 'developer';
    const validPractitioner =
        callerScope?.kind === 'practitioner' &&
        typeof callerScope.organizationId === 'string' &&
        callerScope.organizationId.length > 0;
    if (!validDeveloper && !validPractitioner) {
        throw new TypeError('callerScope is required');
    }
    return callerScope;
}

export function requireDeveloperScope(callerScope) {
    requireCallerScope(callerScope);
    if (callerScope.kind !== 'developer') {
        throw new TypeError('developer caller scope is required');
    }
    return callerScope;
}

export const isPractitionerScope = (callerScope) =>
    callerScope.kind === 'practitioner';
