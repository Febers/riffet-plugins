import type { PluginAgentBackendSummary, PluginAgentMemberSummary, PluginHost, PluginAgentProjectSummary, PluginPageOption } from '@riffet/plugin-api';
import type { ExecutorTarget, ExecutorType } from './types.js';

export interface ExecutorCatalog {
  members: readonly PluginAgentMemberSummary[];
  backends: readonly PluginAgentBackendSummary[];
  projects: readonly PluginAgentProjectSummary[];
}

export function defaultExecutor(executor: ExecutorTarget, type: ExecutorType, catalog: ExecutorCatalog): ExecutorTarget {
  if (type === 'member') {
    const memberId = executor.memberId ?? catalog.members[0]?.id;
    return memberId ? { ...executor, memberId } : executor;
  }
  const backendId = executor.backendId ?? catalog.backends.find(backend => backend.available)?.id;
  return backendId ? { ...executor, backendId } : executor;
}

export function executorValue(executor?: ExecutorTarget): string {
  if (!executor) return '';
  const { memberId, backendId, profileId, model } = executor;
  const validBackend = backendId && backendId.length <= 64 ? backendId : undefined;
  if (memberId) {
    if (memberId.length > 128) return '';
    return JSON.stringify({
      memberId,
      ...(validBackend ? {
        backendId: validBackend,
        ...(profileId ? { profileId: profileId.slice(0, 128) } : {}),
        ...(model ? { model: model.slice(0, 256) } : {}),
      } : {}),
    });
  }
  if (!validBackend) return '';
  return JSON.stringify({
    backendId: validBackend,
    ...(profileId ? { profileId: profileId.slice(0, 128) } : {}),
    ...(model ? { model: model.slice(0, 256) } : {}),
  });
}

export function memberModelValue(executor: ExecutorTarget | undefined, catalog: ExecutorCatalog): string {
  if (!executor?.memberId) return '';
  const { backendId, profileId, model } = executor;
  const effectiveBackend = backendId ?? ((profileId || model) ? catalog.members.find(member => member.id === executor.memberId)?.backendId : undefined);
  return executorValue({ backendId: effectiveBackend, profileId, model });
}

export function executorLabel(executor: ExecutorTarget, catalog: ExecutorCatalog, zh: boolean): string {
  if (executor.memberId) {
    const member = catalog.members.find(item => item.id === executor.memberId);
    return zh ? `成员「${member?.name ?? executor.memberId}」` : `Member “${member?.name ?? executor.memberId}”`;
  }
  return catalog.backends.find(backend => backend.id === executor.backendId)?.label ?? executor.backendId ?? '';
}

export function executionProjects(catalog: ExecutorCatalog, executor: ExecutorTarget): PluginAgentProjectSummary[] {
  if (!executor.memberId) return [...catalog.projects];
  const member = catalog.members.find(item => item.id === executor.memberId);
  if (member?.scope !== 'project') return [];
  return member.projectIds?.length
    ? catalog.projects.filter(project => member.projectIds?.includes(project.id))
    : [...catalog.projects];
}

export function projectOptions(projects: readonly PluginAgentProjectSummary[], empty: string): PluginPageOption[] {
  return [{ value: '', label: empty }, ...projects.map(project => ({ value: project.id, label: project.name, detail: project.cwd }))];
}



const BACKEND_CACHE_TTL_MS = 30_000;
const BACKEND_READ_DEADLINE_MS = 1_500;

function withDeadline<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>(resolve => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * The host's Agent list, read at most every 30 seconds unless forced; one read in flight at a time.
 * Serves stale results immediately while refreshing in the background, and bounds any cold wait so
 * a slow third-party Agent probe on the host never stalls this plugin's page.
 */
export function createBackendCache(
  host: PluginHost,
  options: { ttlMs?: number; deadlineMs?: number } = {},
): (force?: boolean) => Promise<PluginAgentBackendSummary[]> {
  const ttlMs = options.ttlMs ?? BACKEND_CACHE_TTL_MS;
  const deadlineMs = options.deadlineMs ?? BACKEND_READ_DEADLINE_MS;
  let cache: { at: number; items: PluginAgentBackendSummary[] } | undefined;
  let inFlight: Promise<PluginAgentBackendSummary[]> | undefined;
  const startFetch = (agents: NonNullable<PluginHost['agents']>): Promise<PluginAgentBackendSummary[]> => {
    inFlight ??= Promise.resolve().then(() => agents.listBackends())
      .then(items => { cache = { at: Date.now(), items }; return items; })
      .catch(() => cache?.items ?? [])
      .finally(() => { inFlight = undefined; });
    return inFlight;
  };
  return (force = false) => {
    const { agents } = host;
    if (!agents) return Promise.resolve([]);
    if (!force && cache) {
      if (Date.now() - cache.at >= ttlMs) void startFetch(agents);
      return Promise.resolve(cache.items);
    }
    return withDeadline(startFetch(agents), deadlineMs, cache?.items ?? []);
  };
}
