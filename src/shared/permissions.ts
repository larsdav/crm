/**
 * What members (not admins or owners) may do. Admins choose in Settings > People; admins and
 * owners can always do everything, viewers never change anything. API keys with the member role
 * follow the same switches.
 */
export const MEMBER_PERMISSIONS = {
  export: "Export lists to CSV",
  delete: "Delete records (they go to the trash)",
  bulk_edit: "Change or delete many records at once",
  send_email: "Send emails, quotes and sequence steps",
  manage_automations: "Create and change sequences and email templates",
} as const;
export type MemberPermission = keyof typeof MEMBER_PERMISSIONS;
export type MemberPermissions = Record<MemberPermission, boolean>;
export const DEFAULT_MEMBER_PERMISSIONS: MemberPermissions = { export: true, delete: true, bulk_edit: true, send_email: true, manage_automations: true };
