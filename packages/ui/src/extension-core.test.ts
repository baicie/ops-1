import { describe, expect, it } from 'vitest';
import type { AccessInfo } from '@opsweave/platform-client/core/access';
import type { ContributionRejection, Extension, ExtensionContribution } from '@opsweave/platform-client/contracts';
import {
  collectContributions, resolveExtensionRoute, visibleContributions,
} from '@opsweave/ui/extension-core';

const plugin = 'fixture.tools';
const path = '/app/ext/fixture.tools/report';
const workspace: AccessInfo = { allowedSurfaces: ['workspace'], capabilities: ['workspace:access'] };
const both: AccessInfo = { allowedSurfaces: ['admin', 'workspace'], capabilities: ['workspace:access', 'platform:access'] };
const page: ExtensionContribution = { id: 'report', kind: 'route.page.v2', surface: 'workspace', path };
const nav = { ...page, id: 'link', kind: 'navigation.item.v2' };
const legacy: ExtensionContribution = { id: 'old', kind: 'route.page.v1', path: '/ext/publisher/old', surface: 'admin' };
const refusal: ContributionRejection = {
  pluginId: plugin, contributionId: page.id, code: 'INVALID_PATH', kind: page.kind, detail: 'fixture',
};

function extension(contributions: ExtensionContribution[], rejections?: ContributionRejection[], pluginId = plugin): Extension {
  return {
    pluginId, publisher: 'fixture', version: '1.0.0', activationRevision: 1,
    assetBase: '/assets/fixture/' + pluginId + '/1.0.0', remoteEntry: 'frontend/remoteEntry.js',
    contributions, rejections,
  };
}

function catalog(...items: ExtensionContribution[]) {
  return collectContributions([extension(items)]);
}

describe('extension contribution scope', () => {
  it('gives the server final say per plugin and contribution id even when a refused page and link are present', () => {
    const other = { ...page, path: '/app/ext/fixture.other/report' };
    const result = collectContributions([
      extension([page, nav], [refusal, { ...refusal, kind: nav.kind, contributionId: nav.id }]),
      extension([other], [], 'fixture.other'),
    ]);
    expect(result.accepted.map(item => item.pluginId)).toEqual(['fixture.other']);
    expect(resolveExtensionRoute(result, workspace, 'workspace', path)).toEqual({
      kind: 'server-rejected', rejections: result.serverRejections,
    });
    expect(resolveExtensionRoute(result, workspace, 'workspace', other.path)).toMatchObject({ kind: 'match' });
  });

  it('never lets malformed or misattributed refusals revive a contribution', () => {
    for (const bad of [{ ...refusal, pluginId: 'fixture.other' }, { ...refusal, code: null }]) {
      const result = collectContributions([extension([page], [bad as ContributionRejection])]);
      expect(resolveExtensionRoute(result, workspace, 'workspace', path)).toEqual({ kind: 'not-found' });
    }
  });

  it('keeps v1 under the admin outlet even when its publisher differs from its plugin id', () => {
    for (const surface of ['admin', undefined] as const) {
      const result = catalog({ ...legacy, surface });
      const href = '/admin/ext/publisher/old';
      expect(resolveExtensionRoute(result, both, 'admin', href + '/child')).toMatchObject({
        kind: 'match', contribution: { version: 1, href, path: legacy.path, pluginId: plugin },
      });
      expect(resolveExtensionRoute(result, workspace, 'admin', href)).toEqual({ kind: 'not-found' });
      expect(resolveExtensionRoute(result, both, 'workspace', href)).toEqual({ kind: 'not-found' });
    }
    expect(catalog({ ...legacy, surface: 'workspace' }).accepted).toEqual([]);
  });

  it('requires both surface and capability and hides denial diagnostics outside that scope', () => {
    const result = collectContributions([extension([nav, page], [refusal])]);
    for (const access of [
      { ...workspace, allowedSurfaces: [] },
      { ...workspace, capabilities: ['platform:access'] },
    ]) {
      expect(visibleContributions(result.accepted, access, 'workspace')).toEqual([]);
      expect(resolveExtensionRoute(result, access, 'workspace', path)).toEqual({ kind: 'not-found' });
    }
    expect(resolveExtensionRoute(result, both, 'admin', path)).toEqual({ kind: 'not-found' });
    const v1 = collectContributions([extension([], [{ ...refusal, kind: legacy.kind }])]);
    expect(resolveExtensionRoute(v1, both, 'workspace', path)).toEqual({ kind: 'not-found' });
  });

  it('rechecks grants on every decision and never exposes the hidden match or its identifiers', () => {
    const gated = { ...page, requiredCapabilities: ['platform:access'] };
    const result = catalog(gated);
    expect(resolveExtensionRoute(result, both, 'workspace', path)).toMatchObject({ kind: 'match' });
    expect(resolveExtensionRoute(result, workspace, 'workspace', path)).toEqual({ kind: 'not-found' });
    expect(resolveExtensionRoute(result, both, 'workspace', path)).toMatchObject({ kind: 'match' });
  });

  it('only attributes client rejection claims to the addressed plugin and prefers the deepest reason', () => {
    const result = catalog(
      { ...page, surface: undefined },
      { ...page, id: 'child', path: path + '/child', requiredCapabilities: ['unknown'] },
      { ...page, id: 'spoof', path: '/app/ext/fixture.other/report' },
    );
    expect(resolveExtensionRoute(result, workspace, 'workspace', path + '/child/1')).toMatchObject({
      kind: 'rejected', claim: { code: 'capability', id: 'child' },
    });
    expect(resolveExtensionRoute(result, workspace, 'workspace', '/app/ext/fixture.other/report'))
      .toEqual({ kind: 'not-found' });
  });
});

describe('extension route selection', () => {
  it('matches whole segments, including a nested page over multiple shorter matches, in either order', () => {
    const child = { ...page, id: 'child', path: path + '/part' };
    const items = [page, { ...page, id: 'duplicate' }, child];
    for (const order of [items, [...items].reverse()]) {
      const result = catalog(...order);
      for (const suffix of ['', '/', '/details/1']) {
        expect(resolveExtensionRoute(result, workspace, 'workspace', child.path + suffix))
          .toMatchObject({ kind: 'match', contribution: { id: 'child' } });
      }
      expect(resolveExtensionRoute(result, workspace, 'workspace', path + 'ing')).toEqual({ kind: 'not-found' });
    }
  });

  it('refuses equal deepest routes without falling back to a shorter page or revealing either duplicate', () => {
    const child = { ...page, id: 'child', path: path + '/part' };
    const alias = { ...child, id: 'alias', path: child.path + '/' };
    const result = catalog(page, child, alias);
    expect(resolveExtensionRoute(result, workspace, 'workspace', child.path + '/details')).toEqual({ kind: 'conflict' });
  });

  it('detects ties across v1 and v2 plugins after mapping the v1 href', () => {
    const newPage: ExtensionContribution = { ...page, surface: 'admin', path: '/admin/ext/fixture.tools/report' };
    const result = collectContributions([
      extension([{ ...legacy, path: '/ext/fixture.tools/report' }], [], 'fixture.other'),
      extension([newPage]),
    ]);
    expect(resolveExtensionRoute(result, both, 'admin', newPage.path)).toEqual({ kind: 'conflict' });
  });

  it('counts only visible valid pages, never navigation links, hidden pages or refusals', () => {
    const result = collectContributions([extension([
      page, nav, { ...page, id: 'gated', requiredCapabilities: ['platform:access'] },
      { ...page, id: 'denied' }, { ...page, id: 'invalid', surface: undefined },
    ], [{ ...refusal, contributionId: 'denied' }])]);
    expect(resolveExtensionRoute(result, workspace, 'workspace', path))
      .toMatchObject({ kind: 'match', contribution: { id: page.id } });
    expect(resolveExtensionRoute(result, both, 'workspace', path)).toEqual({ kind: 'conflict' });
    expect(resolveExtensionRoute(catalog(nav), both, 'workspace', path)).toEqual({ kind: 'not-found' });
  });

  it('rejects unsafe route declarations and deep links before matching a parent page', () => {
    for (const suffix of ['/../admin', '/./report', '//x', '//', '/%2e%2e', '/%2F', '/x?y', '#z', '/x\\y']) {
      expect(catalog({ ...page, path: path + suffix }, { ...nav, path: path + suffix }).accepted).toEqual([]);
      expect(resolveExtensionRoute(catalog(page), workspace, 'workspace', path + suffix)).toEqual({ kind: 'not-found' });
    }
    expect(catalog({ ...legacy, path: '/ext/fixture.tools/../old' }).accepted).toEqual([]);
  });
});
