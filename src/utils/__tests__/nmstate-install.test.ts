import { beforeEach, describe, expect, it, vi } from 'vitest';

type Obj = { kind?: string; metadata?: { name?: string; namespace?: string; labels?: Record<string, string> }; spec?: Record<string, unknown>; status?: Record<string, unknown> };
type Args = { model: { kind: string }; data?: Obj; name?: string; ns?: string; queryParams?: { ns?: string; fieldSelector?: string } };

// A tiny fake cluster: objects keyed by kind (PackageManifests are kind PackageManifest).
const cluster: Record<string, Obj[]> = {};
const notFound = () => Object.assign(new Error('not found'), { code: 404 });
/** Kinds the user may not list (403). */
const forbidden = new Set<string>();

vi.mock('@openshift-console/dynamic-plugin-sdk', () => ({
  k8sCreate: vi.fn(async ({ model, data }: Args) => {
    const list = (cluster[model.kind] ||= []);
    if (list.some((o) => o.metadata?.name === data!.metadata?.name && o.metadata?.namespace === data!.metadata?.namespace)) {
      throw Object.assign(new Error('exists'), { code: 409 });
    }
    list.push(data!);
    return data;
  }),
  k8sGet: vi.fn(async ({ model, name, ns }: Args) => {
    if (model.kind === 'Subscription') {
      const sub = (cluster.Subscription || []).find((o) => o.metadata?.name === name && o.metadata?.namespace === ns);
      if (!sub) throw notFound();
      // OLM installs the operator as soon as the Subscription exists.
      return { ...sub, status: { installedCSV: 'nmstate.v1' } };
    }
    if (model.kind === 'ClusterServiceVersion') {
      return (cluster.ClusterServiceVersion || []).find((o) => o.metadata?.name === name && o.metadata?.namespace === ns) || { status: { phase: 'Succeeded' } };
    }
    throw notFound();
  }),
  k8sListItems: vi.fn(async ({ model, queryParams }: Args) => {
    if (forbidden.has(model.kind)) throw Object.assign(new Error('forbidden'), { code: 403 });
    if (model.kind === 'NodeNetworkState') return [{ metadata: { name: 'node-1' } }];
    return (cluster[model.kind] || []).filter((o) => !queryParams?.ns || o.metadata?.namespace === queryParams.ns);
  }),
}));

import { k8sListItems } from '@openshift-console/dynamic-plugin-sdk';
import { EXTENSION_LABEL, FALLBACK_SOURCE, NMSTATE_NS, NMSTATE_PACKAGE, installNmstate } from '../nmstate-install';

const created = (kind: string) => cluster[kind] || [];
const install = () => installNmstate(() => undefined, 'oct-test-tool');
const extensionOf = (o: Obj) => o.metadata?.labels?.[EXTENSION_LABEL];

const MARKETPLACE = 'openshift-marketplace';
/** One catalog's PackageManifest (each catalog carrying a package has one of the same name). */
const manifest = (catalog: string, channel: string, name = NMSTATE_PACKAGE): Obj => ({
  metadata: { name, namespace: MARKETPLACE },
  status: { catalogSource: catalog, catalogSourceNamespace: MARKETPLACE, defaultChannel: channel },
});

beforeEach(() => {
  for (const k of Object.keys(cluster)) delete cluster[k];
  forbidden.clear();
  vi.mocked(k8sListItems).mockClear();
});

describe('installNmstate', () => {
  it('fresh cluster: creates the namespace, OperatorGroup, Subscription from the PackageManifest and NMState', async () => {
    cluster.PackageManifest = [manifest('mirror-catalog', '4.99')];
    await install();
    expect(created('Namespace').map((o) => o.metadata?.name)).toEqual([NMSTATE_NS]);
    expect(created('OperatorGroup')).toHaveLength(1);
    expect(created('Subscription')).toHaveLength(1);
    expect(created('Subscription')[0].spec).toMatchObject({
      name: NMSTATE_PACKAGE,
      source: 'mirror-catalog',
      sourceNamespace: 'openshift-marketplace',
      channel: '4.99',
    });
    expect(created('NMState').map((o) => o.metadata?.name)).toEqual(['nmstate']);
    for (const kind of ['Namespace', 'OperatorGroup', 'Subscription', 'NMState']) {
      expect(extensionOf(created(kind)[0])).toBe('oct-test-tool');
    }
  });

  it('falls back to redhat-operators / stable only when there is no PackageManifest', async () => {
    await install();
    expect(created('Subscription')[0].spec).toMatchObject({
      source: FALLBACK_SOURCE.source,
      sourceNamespace: FALLBACK_SOURCE.sourceNamespace,
      channel: FALLBACK_SOURCE.channel,
    });
  });

  it('OperatorHub install ("Finish NMState setup"): reuses the Subscription and adds no OperatorGroup', async () => {
    cluster.OperatorGroup = [{ metadata: { name: 'openshift-nmstate-abcde', namespace: NMSTATE_NS } }];
    cluster.Subscription = [{ metadata: { name: 'kubernetes-nmstate-operator', namespace: NMSTATE_NS }, spec: { name: NMSTATE_PACKAGE } }];
    await install();
    expect(created('OperatorGroup').map((o) => o.metadata?.name)).toEqual(['openshift-nmstate-abcde']);
    expect(created('Subscription')).toHaveLength(1);
    expect(created('Namespace')).toHaveLength(0);
    expect(created('NMState')).toHaveLength(1);
    expect(extensionOf(created('OperatorGroup')[0])).toBeUndefined();
    expect(extensionOf(created('Subscription')[0])).toBeUndefined();
  });

  it('finds the Subscription in another namespace by package name', async () => {
    cluster.OperatorGroup = [{ metadata: { name: 'og', namespace: 'custom-ns' } }];
    cluster.Subscription = [
      { metadata: { name: 'other', namespace: 'x' }, spec: { name: 'something-else' } },
      { metadata: { name: 'my-nmstate', namespace: 'custom-ns' }, spec: { name: NMSTATE_PACKAGE } },
    ];
    await install();
    expect(created('Subscription')).toHaveLength(2);
    expect(created('OperatorGroup')).toHaveLength(1);
    expect(created('NMState')).toHaveLength(1);
  });

  it('prefers redhat-operators when several catalogs carry the package', async () => {
    cluster.PackageManifest = [
      manifest('community-catalog', 'alpha'),
      manifest('redhat-operators', 'stable'),
      manifest('redhat-operators', 'other', 'another-package'),
    ];
    await install();
    expect(created('Subscription')[0].spec).toMatchObject({ source: 'redhat-operators', channel: 'stable' });
  });

  it('lists only the package\'s PackageManifests (field selector)', async () => {
    cluster.PackageManifest = [manifest('mirror-catalog', '4.99')];
    await install();
    const calls = vi.mocked(k8sListItems).mock.calls.map(([a]) => a as Args).filter((a) => a.model.kind === 'PackageManifest');
    expect(calls.map((a) => a.queryParams)).toEqual([{ ns: MARKETPLACE, fieldSelector: `metadata.name=${NMSTATE_PACKAGE}` }]);
  });

  it('uses the only catalog that carries the package, ignoring other packages', async () => {
    cluster.PackageManifest = [manifest('redhat-operators', 'stable', 'another-package'), manifest('mirror-catalog', '4.99')];
    await install();
    expect(created('Subscription')[0].spec).toMatchObject({ source: 'mirror-catalog', channel: '4.99' });
  });

  it('gives a reused Subscription an OperatorGroup when its namespace has none', async () => {
    cluster.Subscription = [{ metadata: { name: 'my-nmstate', namespace: 'custom-ns' }, spec: { name: NMSTATE_PACKAGE } }];
    await install();
    expect(created('OperatorGroup')).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({ name: 'custom-ns', namespace: 'custom-ns' }),
        spec: { targetNamespaces: ['custom-ns'] },
      }),
    ]);
    expect(extensionOf(created('OperatorGroup')[0])).toBe('oct-test-tool');
    expect(created('Namespace')).toHaveLength(0);
    expect(created('NMState')).toHaveLength(1);
  });

  it('"Finish NMState setup" on a working operator does not list OperatorGroups', async () => {
    forbidden.add('OperatorGroup');
    cluster.Subscription = [{ metadata: { name: 'my-nmstate', namespace: 'custom-ns' }, spec: { name: NMSTATE_PACKAGE }, status: { installedCSV: 'nmstate.v1' } }];
    await install();
    expect(created('OperatorGroup')).toHaveLength(0);
    expect(created('NMState')).toHaveLength(1);
  });

  it('checks the OperatorGroup of a reused Subscription whose CSV has not Succeeded', async () => {
    cluster.Subscription = [{ metadata: { name: 'my-nmstate', namespace: 'custom-ns' }, spec: { name: NMSTATE_PACKAGE }, status: { installedCSV: 'nmstate.v1' } }];
    cluster.ClusterServiceVersion = [{ metadata: { name: 'nmstate.v1', namespace: 'custom-ns' }, status: { phase: 'Failed', reason: 'TooManyOperatorGroups' } }];
    cluster.OperatorGroup = [
      { metadata: { name: 'a', namespace: 'custom-ns' } },
      { metadata: { name: 'b', namespace: 'custom-ns' } },
    ];
    await expect(install()).rejects.toThrow(/custom-ns has more than one OperatorGroup \(a, b\)/);
  });

  it('stops with a message, without waiting, when the Subscription namespace has two OperatorGroups', async () => {
    cluster.OperatorGroup = [
      { metadata: { name: 'a', namespace: 'custom-ns' } },
      { metadata: { name: 'b', namespace: 'custom-ns' } },
    ];
    cluster.Subscription = [{ metadata: { name: 'my-nmstate', namespace: 'custom-ns' }, spec: { name: NMSTATE_PACKAGE } }];
    await expect(install()).rejects.toThrow(/custom-ns has more than one OperatorGroup \(a, b\)/);
    expect(created('OperatorGroup')).toHaveLength(2);
    expect(created('NMState')).toHaveLength(0);
  });

  it('creates no Subscription when openshift-nmstate already has two OperatorGroups', async () => {
    cluster.OperatorGroup = [
      { metadata: { name: 'a', namespace: NMSTATE_NS } },
      { metadata: { name: 'b', namespace: NMSTATE_NS } },
    ];
    await expect(install()).rejects.toThrow(/more than one OperatorGroup/);
    expect(created('Subscription')).toHaveLength(0);
  });

  it('keeps an existing OperatorGroup when only the Subscription is missing', async () => {
    cluster.OperatorGroup = [{ metadata: { name: 'openshift-nmstate-abcde', namespace: NMSTATE_NS } }];
    await install();
    expect(created('OperatorGroup')).toHaveLength(1);
    expect(created('Subscription').map((o) => o.metadata?.namespace)).toEqual([NMSTATE_NS]);
  });

  it('keeps an existing NMState instance', async () => {
    cluster.Subscription = [{ metadata: { name: 's', namespace: NMSTATE_NS }, spec: { name: NMSTATE_PACKAGE } }];
    cluster.NMState = [{ metadata: { name: 'nmstate' } }];
    await install();
    expect(created('NMState')).toHaveLength(1);
    expect(extensionOf(created('NMState')[0])).toBeUndefined();
  });

  it('explains TooManyOperatorGroups instead of waiting', async () => {
    cluster.Subscription = [{ metadata: { name: 's', namespace: NMSTATE_NS }, spec: { name: NMSTATE_PACKAGE } }];
    cluster.ClusterServiceVersion = [
      { metadata: { name: 'nmstate.v1', namespace: NMSTATE_NS }, status: { phase: 'Failed', reason: 'TooManyOperatorGroups' } },
    ];
    await expect(install()).rejects.toThrow(/more than one OperatorGroup/);
  });
});
