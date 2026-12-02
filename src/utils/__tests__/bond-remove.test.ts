import { describe, expect, it } from 'vitest';
import { absentPolicyUpdate, planBondRemoval } from '../bond-remove';
import { NadLite, nadHostInterface } from '../node-net';
import { NodeNetworkStateKind, NncpKind } from '../network-bond';
import { DEFAULT_VIA_BR_EX, WORKER_POOL, brExOnNic, eth, groupsFor, nnsOf, worker } from './fixtures';

const nodes = [worker('w0'), worker('w1')];

/** bond1 (eth2, eth3) next to br-ex on eth0. */
function withBond1(node: string): NodeNetworkStateKind {
  const nns = brExOnNic(node, [
    { name: 'bond1', type: 'bond', state: 'up', 'link-aggregation': { mode: 'active-backup', port: ['eth2', 'eth3'] } },
  ]);
  for (const iface of nns.status!.currentState!.interfaces!) {
    if (iface.name === 'eth2' || iface.name === 'eth3') iface.controller = 'bond1';
  }
  return nns;
}

function nad(namespace: string, name: string, config: object): NadLite {
  return { metadata: { namespace, name }, spec: { config: JSON.stringify(config) } };
}

function removal(nnsList: NodeNetworkStateKind[], extra: { nads?: NadLite[]; nncps?: NncpKind[]; bondName?: string } = {}) {
  return planBondRemoval({
    bondName: extra.bondName || 'bond1',
    selectedGroups: groupsFor([WORKER_POOL], nodes, nnsList),
    nodes,
    nnsList,
    nncps: extra.nncps || [],
    scopeNodeNames: ['w0', 'w1'],
    nads: extra.nads,
  });
}

describe('nadHostInterface', () => {
  it('reads macvlan/ipvlan master and host-device device, also inside a plugin list', () => {
    expect(nadHostInterface(nad('a', 'm', { type: 'macvlan', master: 'bond1' }))).toBe('bond1');
    expect(nadHostInterface(nad('a', 'i', { type: 'ipvlan', master: 'bond1.20' }))).toBe('bond1.20');
    expect(nadHostInterface(nad('a', 'h', { type: 'host-device', device: 'bond1' }))).toBe('bond1');
    expect(nadHostInterface(nad('a', 'p', { plugins: [{ type: 'macvlan', master: 'bond1' }] }))).toBe('bond1');
    expect(nadHostInterface(nad('a', 'b', { type: 'bridge', bridge: 'br1' }))).toBeUndefined();
    expect(nadHostInterface({ metadata: { name: 'x' }, spec: { config: '{not json' } })).toBeUndefined();
  });
});

describe('planBondRemoval', () => {
  it('warns, listing the NADs, when pods attach directly to the bond or a VLAN on it (M-NET-3b)', () => {
    const nnsList = [withBond1('w0'), withBond1('w1')];
    const nads = [
      nad('team-a', 'storage', { type: 'macvlan', master: 'bond1' }),
      nad('team-b', 'direct', { type: 'host-device', device: 'bond1' }),
      nad('team-c', 'other', { type: 'macvlan', master: 'eth1' }),
    ];
    const p = removal(nnsList, { nads });
    expect(p.issues).toEqual([]);
    expect(p.warnings).toEqual([
      {
        key: 'Pods attached to {{nads}} use {{name}} directly and lose that network when the bond is removed.',
        values: { nads: 'team-a/storage, team-b/direct', name: 'bond1' },
      },
    ]);
    // Nothing else changes: the absent policies are still planned.
    expect(p.createPolicies.length).toBeGreaterThan(0);
  });

  it('does not warn without NADs on the bond, or when the bond is already gone', () => {
    const nnsList = [withBond1('w0'), withBond1('w1')];
    expect(removal(nnsList, { nads: [nad('x', 'y', { type: 'macvlan', master: 'eth1' })] }).warnings).toEqual([]);
    expect(removal(nnsList).warnings).toEqual([]);
    const gone = [brExOnNic('w0'), brExOnNic('w1')];
    expect(removal(gone, { nads: [nad('x', 'y', { type: 'macvlan', master: 'bond1' })] }).warnings).toEqual([]);
  });

  it('counts a NAD on a VLAN of the bond', () => {
    const nnsList = [withBond1('w0'), withBond1('w1')].map((n) => {
      n.status!.currentState!.interfaces!.push({ name: 'bond1.20', type: 'vlan', state: 'up', vlan: { 'base-iface': 'bond1', id: 20 } });
      return n;
    });
    const p = removal(nnsList, { nads: [nad('team-a', 'v20', { type: 'macvlan', master: 'bond1.20' })] });
    // The VLAN itself still blocks Remove; the NAD is reported too.
    expect(p.issues[0].key).toMatch(/VLAN or bridge dependents/);
    expect(p.warnings[0].values?.nads).toBe('team-a/v20');
  });

  it('labels the absent policies it creates', () => {
    const p = removal([withBond1('w0'), withBond1('w1')]);
    expect(p.createPolicies[0].metadata.labels).toEqual({
      'app.kubernetes.io/managed-by': 'oct-network-bond',
      'app.kubernetes.io/name': 'network-bond',
      'communitytools.io/extension': 'oct-network-bond',
    });
  });

  it('still refuses to remove the bond that carries br-ex', () => {
    const node = (name: string) =>
      nnsOf(
        name,
        [
          { name: 'br-ex', type: 'ovs-bridge', state: 'up', bridge: { port: [{ name: 'bond0' }] } },
          { name: 'bond0', type: 'bond', state: 'up', 'link-aggregation': { port: ['eth0', 'eth1'] } },
          eth('eth0', { controller: 'bond0' }),
          eth('eth1', { controller: 'bond0' }),
          eth('eth2'),
          eth('eth3'),
        ],
        [DEFAULT_VIA_BR_EX],
      );
    const p = removal([node('w0'), node('w1')], { bondName: 'bond0' });
    expect(p.issues[0].key).toBe('Cannot remove {{name}}: it carries br-ex (cluster default network) on {{nodes}}.');
    expect(p.createPolicies).toEqual([]);
  });
});

describe('absentPolicyUpdate (review 11)', () => {
  it('adds the extension label to an older policy it sets absent, keeping its other fields', () => {
    const older: NncpKind = {
      apiVersion: 'nmstate.io/v1',
      kind: 'NodeNetworkConfigurationPolicy',
      metadata: { name: 'bond1-worker', resourceVersion: '7', labels: { 'app.kubernetes.io/name': 'network-bond', team: 'net' } },
      spec: { nodeSelector: { 'node-role.kubernetes.io/worker': '' }, desiredState: { interfaces: [] } },
    };
    const desiredState = { interfaces: [{ name: 'bond1', type: 'bond', state: 'absent' }] };
    const update = absentPolicyUpdate(older, desiredState);
    expect(update.metadata).toEqual({
      name: 'bond1-worker',
      resourceVersion: '7',
      labels: {
        team: 'net',
        'app.kubernetes.io/name': 'network-bond',
        'app.kubernetes.io/managed-by': 'oct-network-bond',
        'communitytools.io/extension': 'oct-network-bond',
      },
    });
    expect(update.spec).toEqual({ nodeSelector: { 'node-role.kubernetes.io/worker': '' }, maxUnavailable: 1, desiredState });
  });
});
