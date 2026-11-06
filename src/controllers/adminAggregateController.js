import {
    aggregateWindow,
    getCohortAggregate,
} from '../services/adminAggregateService.js';
import { auditContextFromRequest } from '../services/auditService.js';

export async function cohortAggregate(req, res, next) {
    res.setHeader('Cache-Control', 'no-store');
    const window = aggregateWindow(req.query);
    if (!window)
        return res
            .status(400)
            .json({
                message:
                    'days must be 7, 30 or 90; to must be a valid date before today in Asia/Taipei.',
            });
    try {
        return res.json(
            await getCohortAggregate({
                callerScope: req.callerScope,
                auditContext: auditContextFromRequest(req),
                window,
            })
        );
    } catch (error) {
        return next(error);
    }
}
