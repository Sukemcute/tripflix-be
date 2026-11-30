export const ADMIN_MODULES = [
  '/moderation',
  '/alerts',
  '/audit',
  '/search-monitor',
  '/search-jobs',
  '/recommend-jobs',
] as const;

export type AdminModule = (typeof ADMIN_MODULES)[number];

export const DEFAULT_MODERATOR_MODULES: readonly AdminModule[] = ['/moderation', '/alerts', '/audit'];

export function effectiveModules(
  defaults: readonly AdminModule[],
  additions: readonly AdminModule[],
): AdminModule[] {
  return ADMIN_MODULES.filter((module) => defaults.includes(module) || additions.includes(module));
}

export function requiredModules(path: string, group: unknown): readonly AdminModule[] {
  const route = path.toLowerCase().replace(/\/$/, '');
  if (route === '/api/v1/admin/moderation/actions') return ['/audit'];
  if (route === '/api/v1/admin/moderation/stats') return ['/moderation', '/alerts'];
  if (/^\/api\/(?:v1\/)?admin\/(?:moderation|posts)(?:\/|$)/.test(route)) return ['/moderation'];
  if (/^\/api\/(?:v1\/)?admin\/(?:search|recommendations)(?:\/|$)/.test(route)) return ['/search-monitor'];
  if (route === '/api/v1/admin/discovery/jobs') {
    return group === 'search' ? ['/search-jobs'] : group === 'recommend' ? ['/recommend-jobs'] : [];
  }
  return [];
}
