// Shared test: the same file is in oct-network-bond and oct-network-bridge
// (src/utils/__tests__/node-net.test.ts), like node-net.ts itself.
import { describe, expect, it } from 'vitest';

import {
  NetInterface,
  NetRoute,
  NetState,
  brExUplinkChain,
  defaultRouteInterfaces,
  interfaceNames,
  isReservedInterfaceName,
  nadsByHostInterface,
  nicSharedUse,
  nodeNetFacts,
  primaryDefaultRouteInterfaces,
} from '../node-net';

// Documentation addresses (RFC 5737 / RFC 3849) and generic names only.

const node = (interfaces: NetInterface[], running: NetRoute[] = [], config: NetRoute[] = []): NetState => ({
  metadata: { name: 'w0' },
  status: { currentState: { interfaces, routes: { running, config } } },
});

const v4Default = (iface: string, metric: number): NetRoute => ({
  destination: '0.0.0.0/0',
  'next-hop-interface': iface,
  metric,
  'table-id': 254,
});
const v6Default = (iface: string, metric: number): NetRoute => ({ ...v4Default(iface, metric), destination: '::/0' });

/** br-ex on an OVS bond of eth0 + eth1 whose members report no controller. */
const brExOnOvsBond = (): NetState =>
  node(
    [
      {
        name: 'br-ex',
        type: 'ovs-bridge',
        bridge: { port: [{ name: 'br-ex' }, { name: 'ovsbond0', 'link-aggregation': { port: [{ name: 'eth0' }, { name: 'eth1' }] } }] },
      },
      { name: 'br-ex', type: 'ovs-interface', ipv4: { address: [{ ip: '192.0.2.10', 'prefix-length': 24 }] } },
      { name: 'eth0', type: 'ethernet' },
      { name: 'eth1', type: 'ethernet' },
      { name: 'eth2', type: 'ethernet' },
    ],
    [v4Default('br-ex', 48)],
  );

describe('brExUplinkChain', () => {
  it('follows OVS bond ports down to their members, even without a controller on them', () => {
    expect(Array.from(brExUplinkChain(brExOnOvsBond())).sort()).toEqual(['br-ex', 'eth0', 'eth1', 'ovsbond0']);
  });

  it('follows Linux bond members listed by the bond under a br-ex VLAN', () => {
    const nns = node(
      [
        { name: 'br-ex', type: 'ovs-bridge', bridge: { port: [{ name: 'bond0.10' }] } },
        { name: 'bond0.10', type: 'vlan', vlan: { 'base-iface': 'bond0' } },
        { name: 'bond0', type: 'bond', 'link-aggregation': { port: ['eth0', 'eth1'] } },
        { name: 'eth0', type: 'ethernet' },
        { name: 'eth1', type: 'ethernet' },
        { name: 'eth2', type: 'ethernet' },
      ],
      [v4Default('br-ex', 48)],
    );
    expect(Array.from(brExUplinkChain(nns)).sort()).toEqual(['bond0', 'bond0.10', 'br-ex', 'eth0', 'eth1']);
  });

  it('does not take in another bridge that only shares the bond', () => {
    const nns = node(
      [
        { name: 'br-ex', type: 'ovs-bridge', bridge: { port: [{ name: 'bond0.10' }] } },
        { name: 'bond0.10', type: 'vlan', vlan: { 'base-iface': 'bond0' }, controller: 'br-ex' },
        { name: 'bond0', type: 'bond', controller: 'br1', 'link-aggregation': { port: ['eth0'] } },
        { name: 'br1', type: 'linux-bridge', bridge: { port: [{ name: 'bond0' }] } },
        { name: 'eth0', type: 'ethernet', controller: 'bond0' },
      ],
      [v4Default('br-ex', 48)],
    );
    expect(brExUplinkChain(nns).has('br1')).toBe(false);
  });
});

describe('defaultRouteInterfaces', () => {
  it('collects running and configured default routes of both families in any table', () => {
    const nns = node(
      [],
      [v4Default('br-ex', 48), { ...v6Default('eth3', 1), 'table-id': 100 }, { destination: '198.51.100.0/24', 'next-hop-interface': 'eth4' }],
      [v4Default('eth2', 100)],
    );
    expect(Array.from(defaultRouteInterfaces(nns)).sort()).toEqual(['br-ex', 'eth2', 'eth3']);
    expect(Array.from(defaultRouteInterfaces(nns, ['0.0.0.0/0'])).sort()).toEqual(['br-ex', 'eth2']);
  });
});

describe('primaryDefaultRouteInterfaces', () => {
  it('falls back to configured routes when no default route is running', () => {
    const nns = node([], [{ destination: '198.51.100.0/24', 'next-hop-interface': 'eth2' }], [v4Default('eth2', 100)]);
    expect(Array.from(primaryDefaultRouteInterfaces(nns, new Set()))).toEqual(['eth2']);
  });

  it('takes the lowest metric of each family and skips a family that is not on br-ex', () => {
    const chain = new Set(['br-ex']);
    const ipv4Only = node([], [v4Default('br-ex', 48), v4Default('eth2', 100), v6Default('eth3', 1)]);
    expect(Array.from(primaryDefaultRouteInterfaces(ipv4Only, chain))).toEqual(['br-ex']);
    const dualStack = node([], [v4Default('br-ex', 48), v6Default('br-ex', 48), v6Default('eth3', 10)]);
    expect(Array.from(primaryDefaultRouteInterfaces(dualStack, chain)).sort()).toEqual(['br-ex', 'eth3']);
  });

  it('ignores other routing tables; table 0 means the main table', () => {
    const nns = node([], [v4Default('br-ex', 48), { ...v4Default('eth2', 1), 'table-id': 100 }, { ...v4Default('eth3', 2), 'table-id': 0 }]);
    expect(Array.from(primaryDefaultRouteInterfaces(nns, new Set(['br-ex'])))).toEqual(['eth3']);
  });
});

describe('nodeNetFacts', () => {
  it('maps OVS bond members to their bond', () => {
    const facts = nodeNetFacts(brExOnOvsBond());
    expect(facts.hasBrEx).toBe(true);
    expect(facts.ovsBondOf.get('eth0')).toBe('ovsbond0');
    expect(facts.ovsBondOf.has('eth2')).toBe(false);
    expect(Array.from(facts.primaryRoutes)).toEqual(['br-ex']);
  });
});

describe('nicSharedUse', () => {
  const nns = node([
    { name: 'eth2', type: 'ethernet' },
    { name: 'eth2.300', type: 'vlan', vlan: { 'base-iface': 'eth2' } },
    { name: 'eth3', type: 'ethernet' },
  ]);
  const nad = (namespace: string, name: string, config: object) => ({ metadata: { name, namespace }, spec: { config: JSON.stringify(config) } });
  const nads = [
    nad('storage', 'public', { type: 'macvlan', master: 'eth2.300' }),
    nad('apps', 'direct', { plugins: [{ type: 'host-device', device: 'eth2' }] }),
    nad('apps', 'bridged', { type: 'bridge', bridge: 'br1' }),
  ];

  it('lists the VLAN interfaces on a NIC and the NADs on the NIC or those VLANs', () => {
    const byHost = nadsByHostInterface(nads);
    expect(nicSharedUse(nns, 'eth2', byHost)).toEqual({ vlanChildren: ['eth2.300'], nads: ['apps/direct', 'storage/public'] });
    expect(nicSharedUse(nns, 'eth3', byHost)).toEqual({ vlanChildren: [], nads: [] });
    expect(nicSharedUse(nns, 'eth2', byHost, ['eth2.300'])).toEqual({ vlanChildren: [], nads: ['apps/direct'] });
  });

  it('maps host interfaces to their NADs once, sorted, skipping bridge NADs', () => {
    const byHost = nadsByHostInterface([...nads, nad('apps', 'another', { type: 'ipvlan', master: 'eth2' })]);
    expect(Object.fromEntries(byHost)).toEqual({ 'eth2.300': ['storage/public'], eth2: ['apps/another', 'apps/direct'] });
  });
});

describe('names', () => {
  it('reserves the interfaces OpenShift networking owns', () => {
    for (const name of ['lo', 'br-ex', 'br-int', 'br-local', 'ovs-system', 'genev_sys_6081', 'ovn-k8s-mp0', ' br-ex ']) {
      expect(isReservedInterfaceName(name)).toBe(true);
    }
    for (const name of ['bond0', 'br1', 'br-ex2', 'eth3']) expect(isReservedInterfaceName(name)).toBe(false);
  });

  it('lists every interface name, of any type, and OVS bond ports', () => {
    expect(interfaceNames(brExOnOvsBond()).sort()).toEqual(['br-ex', 'eth0', 'eth1', 'eth2', 'ovsbond0']);
  });
});
