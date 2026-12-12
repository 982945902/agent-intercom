import { IntercomError, type Parameters, type Workflow } from '../../packages/protocol/index.js';
import type { Store } from './store.js';

type Meter = Pick<Workflow, 'createdAt' | 'budget' | 'usage'>;

// Charge only inside the same idempotent transaction as the plan, result or verdict.
export function recordUsage(store: Store, id: string, meter: Meter, report: Parameters<'updateTask'>['usage'], interrupted = false) {
  const { usage, budget } = meter;
  if (report) {
    usage.modelCalls += report.modelCalls;
    usage.inputTokens += report.inputTokens;
    usage.outputTokens += report.outputTokens;
    usage.costUsd = Number((usage.costUsd + report.costUsd).toFixed(12));
  } else {
    if (!interrupted && (budget?.maxModelCalls || budget?.maxCostUsd)) {
      throw new IntercomError('USAGE_REQUIRED', 'Supply usage for this plan, result or verdict to enforce the workflow budget');
    }
    usage.unreported++;
  }
  store.db.prepare('UPDATE workflows SET usage = ? WHERE id = ?').run(JSON.stringify(usage), id);
}

// The task is about to lose its worker or reviewer before a usage report can arrive.
export function recordInterruption(store: Store, taskId: string) {
  store.db.prepare(`UPDATE workflows SET wake_at = 0, usage = json_set(usage, '$.unreported', json_extract(usage, '$.unreported') + 1)
    WHERE id = (SELECT workflow_id FROM workflow_steps WHERE task_id = ?)`).run(taskId);
}

export function budgetDeadline({ budget, createdAt }: Pick<Meter, 'createdAt' | 'budget'>) {
  return budget?.maxDurationMs ? createdAt + budget.maxDurationMs : Infinity;
}

// Reaching a limit exactly is allowed on the last result. An overrun is still recorded.
export function budgetStop(flow: Meter, now: number, complete = false) {
  const { usage, budget } = flow;
  if (!budget) return;
  if (now >= budgetDeadline(flow)) return 'Workflow duration budget exhausted';
  if (usage.unreported && (budget.maxModelCalls || budget.maxCostUsd)) return 'Workflow budget cannot be verified: missing usage';
  if (budget.maxModelCalls && (usage.modelCalls > budget.maxModelCalls || (!complete && usage.modelCalls === budget.maxModelCalls))) {
    return 'Workflow model call budget exhausted';
  }
  if (budget.maxCostUsd && (usage.costUsd > budget.maxCostUsd || (!complete && usage.costUsd === budget.maxCostUsd))) {
    return 'Workflow cost budget exhausted';
  }
}
