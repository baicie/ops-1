import { vi } from 'vitest';
import type { Mock } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import type { ZeusRouter } from '@zeus-js/router';
import type { AuditEvent, InstanceView, User } from '@opsweave/platform-client/contracts';
import { CandidateRoot } from '../src/app';
import { routes } from '../src/router';
import { createSessionController } from '../src/session/session';
import type { SessionBody, SessionController, SessionHttp } from '../src/session/session';
import { createObservabilitySource } from '../src/resources/observability';
import type { FetchLike, ObservabilitySource } from '../src/resources/observability';
import type { FleetNode, FleetResponse, HistorySample } from '../../src/observability-model';

export const ADMIN = {
  id: 'user-1',
  email: 'admin@opsweave.local',
  displayName: 'Platform Admin',
  role: 'admin',
} as unknown as User;

export function authorizedBody(overrides: Partial<SessionBody> = {}): SessionBody {
  return {
    user: ADMIN,
    csrfToken: 'csrf-1',
    access: { allowedSurfaces: ['workspace'], capabilities: ['workspace:access'] },
    applications: {
      applications: [{ applicationId: 'opsweave.ops', permissions: ['observability.read'] }],
      denied: [],
    },
    ...overrides,
  };
}

export function deniedBody(overrides: Partial<SessionBody> = {}): SessionBody {
  return authorizedBody({
    applications: { applications: [], denied: ['opsweave.ops'] },
    ...overrides,
  });
}

export function fakeHttp(overrides: Partial<SessionHttp> = {}) {
  const me = vi.fn(async (): Promise<SessionBody> => authorizedBody());
  const login = vi.fn(async (): Promise<SessionBody> => authorizedBody());
  const logout = vi.fn(async (): Promise<void> => undefined);
  const http: SessionHttp = { me, login, logout, ...overrides };
  return {
    http,
    me: http.me as unknown as Mock,
    login: http.login as unknown as Mock,
    logout: http.logout as unknown as Mock,
  };
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const lower: Record<string, string> = { 'content-type': 'application/json' };
  for (const [key, value] of Object.entries(headers)) lower[key.toLowerCase()] = value;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => lower[name.toLowerCase()] ?? null },
    text: async () => text,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  } as unknown as Response;
}

export interface FakeFetch {
  fetchImpl: FetchLike;
  calls: string[];
}

export function makeFetch(handler: (url: URL, init?: RequestInit) => Response | undefined | Promise<Response | undefined>): FakeFetch {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push(input);
    const result = await handler(new URL(input, 'http://localhost'), init);
    if (!result) throw new TypeError('fetch failed');
    return result;
  };
  return { fetchImpl, calls };
}

export function fleetNode(over: Partial<FleetNode> = {}): FleetNode {
  return {
    id: 'node-1',
    name: 'ow-node-a',
    status: 'READY',
    lastSeenAt: '2026-12-17T10:00:00.000Z',
    stale: false,
    instancesReady: 1,
    instancesTotal: 2,
    os: 'linux',
    arch: 'arm64',
    ...over,
  };
}

export function fleetResponse(nodes: FleetNode[], over: Partial<FleetResponse> = {}): FleetResponse {
  return {
    nodes,
    staleAfterSeconds: 90,
    covers: ['node liveness and staleness'],
    doesNotCover: ['distributed traces'],
    ...over,
  };
}

export function instance(over: Partial<InstanceView> = {}): InstanceView {
  return {
    id: 'instance-1',
    deploymentId: 'deployment-1',
    nodeId: 'node-1',
    nodeName: 'ow-node-a',
    slot: 1,
    generation: 4,
    desiredAction: 'RUN',
    state: 'READY',
    observedAt: '2026-12-17T10:00:00.000Z',
    restartCount: 0,
    ...over,
  };
}

export function auditEvent(over: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: 'event-1',
    eventType: 'node.observed',
    actorType: 'system',
    actorId: 'kernel',
    subjectType: 'node',
    subjectId: 'node-1',
    action: 'node.observe',
    result: 'SUCCESS',
    details: {},
    requestId: null,
    occurredAt: '2026-12-17T10:00:00.000Z',
    ...over,
  };
}

export function historySample(over: Partial<HistorySample> = {}): HistorySample {
  return {
    sampleId: 1,
    generation: 5,
    observedAt: '2026-12-17T10:00:00.000Z',
    sampledAt: '2026-12-17T09:59:59.000Z',
    cpuUtilization: 0.5,
    memoryUsedBytes: 4 * 1024 ** 3,
    memoryTotalBytes: 8 * 1024 ** 3,
    filesystemUsedBytes: 30 * 1024 ** 3,
    filesystemTotalBytes: 100 * 1024 ** 3,
    ...over,
  };
}

export async function flush(rounds = 5): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export interface RenderOptions {
  path: string;
  session?: SessionController;
  source?: ObservabilitySource;
  /** Skip the startup /auth/me probe (the caller already drove the controller). */
  noBootstrap?: boolean;
}

export interface RenderedApp {
  container: HTMLElement;
  router: ZeusRouter;
  session: SessionController;
  source: ObservabilitySource;
  dispose: () => void;
}

export async function renderApp(options: RenderOptions): Promise<RenderedApp> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const router = createRouter({
    routes,
    basename: '/app',
    history: createMemoryHistory({ initialEntries: [options.path] }),
  });
  const session = options.session ?? createSessionController({ http: fakeHttp().http });
  const source = options.source ?? createObservabilitySource({
    fetchImpl: () => Promise.resolve(jsonResponse(fleetResponse([]))),
  });
  if (!options.noBootstrap && session.state().phase === 'loading') await session.bootstrap();
  const disposeRender = render(
    () => <CandidateRoot router={router} session={session} source={source} />,
    container,
  );
  return {
    container,
    router,
    session,
    source,
    dispose: () => {
      disposeRender();
      router.dispose();
      container.remove();
    },
  };
}

export function visibleChange(state: 'hidden' | 'visible'): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

/** Activate the Zeus Button wrapper inside `host`: wait for the lazy element, click its native control. */
export async function pressZeusButton(host: Element | null): Promise<void> {
  const element = host as (HTMLElement & { componentOnReady?: () => Promise<unknown> }) | null;
  if (!element) throw new Error('button host not found');
  if (element.componentOnReady) {
    const ready = element.componentOnReady();
    if (vi.isFakeTimers()) {
      // A lazily booted element may wait on a frame/timeout; let fake time advance until it is ready.
      await Promise.race([ready, vi.advanceTimersByTimeAsync(50)]);
    } else {
      await ready;
    }
  }
  const inner = element.querySelector('button') ?? element;
  (inner as HTMLElement).click();
  await flush(2);
}
