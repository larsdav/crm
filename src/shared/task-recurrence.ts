/** Task repeat options. Kept free of zod so pages that only show tasks don't load the validation library. */
export const TASK_RECURRENCES = ["daily", "weekly", "biweekly", "monthly"] as const;
export type TaskRecurrence = (typeof TASK_RECURRENCES)[number];

export const RECURRENCE_LABELS: Record<string, string> = {
  daily: "Daily",
  weekly: "Weekly",
  biweekly: "Every 2 weeks",
  monthly: "Monthly",
};
