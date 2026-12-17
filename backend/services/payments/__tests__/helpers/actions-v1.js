// The pay-actions-v1 priors, pinned for tests written against them (Task 9 may switch ACTIVE_ACTIONS_FILE).
import { loadActionsConfig, actionsUrl } from '../../actions-config.js';
export const ACTIONS_V1 = loadActionsConfig(actionsUrl('pay-actions-v1.json'));
