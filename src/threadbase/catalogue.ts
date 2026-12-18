// src/threadbase/catalogue.ts
//
// What this worker can run. It is a workflow because only a running workflow
// answers a query, and none runs before the first session; a caller that gets
// no result within its time limit knows no worker is listening.

import { proxyLocalActivities } from '@temporalio/workflow';
import type * as agentActivities from '../activities/agents';
import type { Catalogue } from '../flows';

const { flowCatalogue } = proxyLocalActivities<typeof agentActivities>({
  startToCloseTimeout: '10 seconds',
  // The default retries for ever, which would leave the caller without an answer.
  retry: { maximumAttempts: 3 },
});

export async function catalogueWorkflow(): Promise<Catalogue> {
  return flowCatalogue();
}
