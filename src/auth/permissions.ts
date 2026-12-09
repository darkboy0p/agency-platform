export const PERMISSIONS = [
  "clients.view","clients.create","clients.edit","clients.suspend","clients.export","clients.owner_reset",
  "billing.view","billing.manage","subscriptions.view","subscriptions.manage","packages.view","packages.manage",
  "domains.view","domains.manage","requests.view","requests.manage","orders.view","orders.manage",
  "templates.view","templates.manage","storage.view","storage.manage","email.view","email.manage",
  "audit.view","admins.view","admins.manage",
] as const;
export type Permission = typeof PERMISSIONS[number];
export type AdminRole = "owner"|"operations_manager"|"billing_manager"|"support"|"technical"|"read_only";
const all = [...PERMISSIONS] as Permission[];
const sets: Record<AdminRole, Permission[]> = {
 owner: all,
 operations_manager: ["clients.view","clients.create","clients.edit","clients.suspend","clients.export","clients.owner_reset","domains.view","domains.manage","requests.view","requests.manage","orders.view","orders.manage","templates.view","templates.manage","packages.view","audit.view"],
 billing_manager: ["clients.view","billing.view","billing.manage","subscriptions.view","subscriptions.manage","packages.view","packages.manage","orders.view","audit.view"],
 support: ["clients.view","domains.view","requests.view","requests.manage","orders.view","orders.manage","audit.view"],
 technical: ["clients.view","domains.view","domains.manage","storage.view","storage.manage","email.view","email.manage","templates.view","templates.manage","audit.view"],
 read_only: ["clients.view","billing.view","subscriptions.view","packages.view","domains.view","requests.view","orders.view","templates.view","storage.view","email.view","audit.view","admins.view"],
};
export function rolePermissions(role: AdminRole): Permission[] { return sets[role] ?? []; }
export function isPermission(v: string): v is Permission { return (PERMISSIONS as readonly string[]).includes(v); }
