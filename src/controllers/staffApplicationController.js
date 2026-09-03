import {
    ApplicationDecisionError,
    listPublicOrganizations,
    submitApplication,
} from '../services/practitionerApplicationService.js';

export const listOrganizations = async (_req, res, next) => {
    try {
        return res.json({ organizations: await listPublicOrganizations() });
    } catch (error) {
        return next(error);
    }
};

export const apply = async (req, res, next) => {
    try {
        const result = await submitApplication(req.body || {});
        return res.status(202).json(result);
    } catch (error) {
        if (error instanceof ApplicationDecisionError) {
            return res.status(error.status).json({ message: error.message });
        }
        return next(error);
    }
};
