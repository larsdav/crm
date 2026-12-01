import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

export interface AutomationParams {
  workspace_id: string;
  automation_id: string;
  event_seq: number;
  delay_minutes: number;
}

/**
 * Runs an automation's actions after its delay ("if the deal is still in
 * Proposal after 3 days, create a follow-up task"). Durable: survives deploys
 * and restarts, and the step is retried on failure. The workspace dedupes runs.
 */
export class AutomationWorkflow extends WorkflowEntrypoint<Env, AutomationParams> {
  async run(event: WorkflowEvent<AutomationParams>, step: WorkflowStep) {
    const p = event.payload;
    await step.sleep("wait", `${p.delay_minutes} minutes`);
    return step.do("run actions", { retries: { limit: 5, delay: "1 minute", backoff: "exponential" } }, async () => {
      const exists = await this.env.DB.prepare(`SELECT 1 FROM workspaces WHERE id = ?`).bind(p.workspace_id).first();
      if (!exists) return "skipped: workspace deleted";
      return this.env.WORKSPACE.getByName(p.workspace_id).runDelayedAutomation(p.automation_id, p.event_seq);
    });
  }
}
