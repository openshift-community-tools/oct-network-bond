import { describe, expect, it, vi } from 'vitest';
import {
  BOND_MODES,
  DEFAULT_BOND_MODE,
  isMissingCrdError,
  nmstateStatus,
  BondMode,
  BondIpv4Config,
  MachineConfigPoolKind,
  NodeNetworkStateKind,
  NodeKindLite,
  collectUsedBondNames,
  matchExpressionsWarning,
  nicChecks,
  planMcpNncps,
  planNncpTargets,
  validateBondName,
} from '../network-bond';
import { brExUplinkChain, isReservedInterfaceName } from '../node-net';
import { WORKER_POOL, brExOnNic, eth, groupsFor, nnsOf, worker, DEFAULT_VIA_BR_EX } from './fixtures';

const NICS = ['eth0', 'eth1', 'eth2', 'eth3'];

function plan(opts: {
  nnsList: NodeNetworkStateKind[];
  nodes: NodeKindLite[];
  mcps?: MachineConfigPoolKind[];
  ports?: string[];
  bondName?: string;
  bondMode?: BondMode;
  ipv4?: BondIpv4Config;
  targetNodeNames?: string[];
  nodeAddresses?: Record<string, string>;
}) {
  const groups = groupsFor(opts.mcps || [WORKER_POOL], opts.nodes, opts.nnsList);
  return planMcpNncps({
    selectedGroups: groups,
    selectedPorts: opts.ports || ['eth2', 'eth3'],
    nodes: opts.nodes,
    nnsList: opts.nnsList,
    nncps: [],
    bondName: opts.bondName ?? 'bond1',
    bondMode: opts.bondMode || 'active-backup',
    miimon: '100',
    rebalanceInterval: '10000',
    ipv4: opts.ipv4 || { mode: 'none' },
    targetNodeNames: opts.targetNodeNames,
    nodeAddresses: opts.nodeAddresses,
  });
}

const WARN_KEY =
  '{{nic}} has an IP address or a default route on {{nodes}}, usually a DHCP lease from the automatic NetworkManager profile of a spare NIC. Bonding it is normally safe because node API traffic runs over br-ex, but that address goes away once the NIC joins the bond.';
const PRIMARY_KEY =
  'Cannot bond {{nic}}: it carries the primary default route (lowest metric, not on br-ex) on {{nodes}}.';

describe('nicChecks (M-NET-1)', () => {
  it('blocks the NIC under br-ex and leaves free NICs (IPv6 link-local only) alone', () => {
    const { blocks, warnings } = nicChecks([brExOnNic('w0')], ['w0'], NICS);
    expect(Array.from(blocks.keys())).toEqual(['eth0']);
    expect(blocks.get('eth0')?.key).toMatch(/carries br-ex/);
    expect(blocks.get('eth0')?.values).toEqual({ nic: 'eth0', nodes: 'w0' });
    expect(warnings.size).toBe(0);
  });

  it('blocks the members of the bond that carries br-ex (as br-ex, not just enslaved)', () => {
    const node = nnsOf(
      'w0',
      [
        { name: 'br-ex', type: 'ovs-bridge', state: 'up', bridge: { port: [{ name: 'bond0' }] } },
        { name: 'bond0', type: 'bond', state: 'up', 'link-aggregation': { mode: 'active-backup', port: ['eth0', 'eth1'] } },
        eth('eth0', { controller: 'bond0' }),
        eth('eth1', { controller: 'bond0' }),
        eth('eth2'),
      ],
      [DEFAULT_VIA_BR_EX],
    );
    const { blocks } = nicChecks([node], ['w0'], ['eth0', 'eth1', 'eth2']);
    expect(blocks.get('eth0')?.key).toMatch(/carries br-ex/);
    expect(blocks.get('eth1')?.key).toMatch(/carries br-ex/);
    expect(blocks.has('eth2')).toBe(false);
  });

  it('blocks the members of a bond under a br-ex VLAN', () => {
    const node = nnsOf(
      'w0',
      [
        { name: 'br-ex', type: 'ovs-bridge', state: 'up', bridge: { port: [{ name: 'bond0.100' }] } },
        { name: 'bond0.100', type: 'vlan', state: 'up', vlan: { 'base-iface': 'bond0', id: 100 }, controller: 'br-ex' },
        { name: 'bond0', type: 'bond', state: 'up', 'link-aggregation': { port: ['eth0', 'eth1'] } },
        eth('eth0', { controller: 'bond0' }),
        eth('eth1', { controller: 'bond0' }),
      ],
      [DEFAULT_VIA_BR_EX],
    );
    const { blocks } = nicChecks([node], ['w0'], ['eth0', 'eth1']);
    expect(blocks.get('eth0')?.key).toMatch(/carries br-ex/);
    expect(blocks.get('eth1')?.key).toMatch(/carries br-ex/);
  });

  it('blocks a NIC already in another bond or bridge, naming it and the nodes', () => {
    const w0 = brExOnNic('w0');
    const w1 = brExOnNic('w1', [
      { name: 'bond7', type: 'bond', state: 'up', 'link-aggregation': { port: ['eth2'] } },
    ]);
    (w1.status!.currentState!.interfaces!.find((i) => i.name === 'eth2') as { controller?: string }).controller =
      'bond7';
    const { blocks } = nicChecks([w0, w1], ['w0', 'w1'], NICS);
    expect(blocks.get('eth2')).toEqual({
      key: 'Cannot bond {{nic}}: it is already a port of {{controller}} on {{nodes}}.',
      values: { nic: 'eth2', controller: 'bond7', nodes: 'w1' },
    });
    expect(blocks.has('eth3')).toBe(false);
  });

  it('only warns about a NIC with an IPv4 or global IPv6 address; link-local is ignored', () => {
    const node = brExOnNic('w0');
    const ifaces = node.status!.currentState!.interfaces!;
    ifaces.find((i) => i.name === 'eth2')!.ipv4 = { enabled: true, dhcp: true, address: [{ ip: '198.51.100.5', 'prefix-length': 24 }] };
    ifaces.find((i) => i.name === 'eth3')!.ipv6 = { enabled: true, address: [{ ip: '2001:db8::5', 'prefix-length': 64 }] };
    ifaces.find((i) => i.name === 'eth1')!.ipv4 = { enabled: true, address: [{ ip: '169.254.3.4', 'prefix-length': 16 }] };
    const { blocks, warnings } = nicChecks([node], ['w0'], NICS);
    expect(Array.from(blocks.keys())).toEqual(['eth0']);
    expect(warnings.get('eth2')).toEqual([{ key: WARN_KEY, values: { nic: 'eth2', nodes: 'w0' } }]);
    expect(warnings.get('eth3')?.[0].key).toBe(WARN_KEY);
    expect(warnings.has('eth1')).toBe(false);
  });

  it('only warns about a secondary default route (higher metric than br-ex, or another IP family)', () => {
    const node = brExOnNic('w0');
    node.status!.currentState!.routes!.running!.push(
      // DHCP default route of a spare NIC, behind br-ex's.
      { destination: '0.0.0.0/0', 'next-hop-interface': 'eth2', 'next-hop-address': '198.51.100.1', metric: 100 },
      // IPv6 router advertisement on a spare NIC of an IPv4 cluster.
      { destination: '::/0', 'next-hop-interface': 'eth3', 'next-hop-address': 'fe80::1', metric: 100 },
    );
    const { blocks, warnings } = nicChecks([node], ['w0'], NICS);
    expect(blocks.has('eth2')).toBe(false);
    expect(blocks.has('eth3')).toBe(false);
    expect(warnings.get('eth2')?.[0].key).toBe(WARN_KEY);
    expect(warnings.get('eth3')?.[0].key).toBe(WARN_KEY);
  });

  it('blocks a NIC that holds the lowest-metric default route instead of br-ex', () => {
    const node = brExOnNic('w0');
    node.status!.currentState!.routes!.running!.push(
      { destination: '0.0.0.0/0', 'next-hop-interface': 'eth2', 'next-hop-address': '198.51.100.1', metric: 20 },
      // Another routing table does not count.
      { destination: '0.0.0.0/0', 'next-hop-interface': 'eth3', 'next-hop-address': '198.51.100.1', metric: 1, 'table-id': 100 },
    );
    const { blocks, warnings } = nicChecks([node], ['w0'], NICS);
    expect(blocks.get('eth2')).toEqual({ key: PRIMARY_KEY, values: { nic: 'eth2', nodes: 'w0' } });
    expect(warnings.has('eth2')).toBe(false);
    expect(blocks.has('eth3')).toBe(false);
    expect(warnings.get('eth3')?.[0].key).toBe(WARN_KEY);
  });

  it('only looks at target nodes, and reports the most serious reason with its nodes', () => {
    const w0 = brExOnNic('w0');
    // On w1 eth2 carries br-ex; on w2 it only has an address.
    const w1 = nnsOf(
      'w1',
      [
        { name: 'br-ex', type: 'ovs-bridge', state: 'up', bridge: { port: [{ name: 'eth2' }] } },
        eth('eth2', { controller: 'br-ex' }),
      ],
      [DEFAULT_VIA_BR_EX],
    );
    const w2 = brExOnNic('w2');
    w2.status!.currentState!.interfaces!.find((i) => i.name === 'eth2')!.ipv4 = {
      address: [{ ip: '198.51.100.7', 'prefix-length': 24 }],
    };
    const all = nicChecks([w0, w1, w2], ['w0', 'w1', 'w2'], ['eth2']);
    expect(all.blocks.get('eth2')).toEqual({
      key: 'Cannot bond {{nic}}: it carries br-ex (cluster default network) on {{nodes}}.',
      values: { nic: 'eth2', nodes: 'w1' },
    });
    expect(all.warnings.has('eth2')).toBe(false);
    const withoutW1 = nicChecks([w0, w1, w2], ['w0', 'w2'], ['eth2']);
    expect(withoutW1.blocks.size).toBe(0);
    expect(withoutW1.warnings.get('eth2')?.[0].values).toEqual({ nic: 'eth2', nodes: 'w2' });
    const onlyW0 = nicChecks([w0, w1, w2], ['w0'], ['eth2']);
    expect(onlyW0.blocks.size + onlyW0.warnings.size).toBe(0);
  });

  it('brExUplinkChain still follows br-ex down to its NICs (moved from bond-remove)', () => {
    expect(Array.from(brExUplinkChain(brExOnNic('w0'))).sort()).toEqual(['br-ex', 'eth0']);
  });
});

describe('planMcpNncps refuses blocked NICs (M-NET-1)', () => {
  const nodes = [worker('w0'), worker('w1')];
  const nnsList = [brExOnNic('w0'), brExOnNic('w1')];

  it('creates policies for free NICs, labelled for the admission policies', () => {
    const p = plan({ nnsList, nodes });
    expect(p.issues).toEqual([]);
    expect(p.policies).toHaveLength(1);
    expect(p.policies[0].spec.nodeSelector).toEqual({ 'node-role.kubernetes.io/worker': '' });
    expect(p.policies[0].metadata.labels).toEqual({
      'app.kubernetes.io/managed-by': 'oct-network-bond',
      'app.kubernetes.io/name': 'network-bond',
      'communitytools.io/extension': 'oct-network-bond',
    });
  });

  it('refuses the br-ex NIC even if the page let it through', () => {
    const p = plan({ nnsList, nodes, ports: ['eth0', 'eth2'] });
    expect(p.policies).toEqual([]);
    expect(p.issues.map((i) => i.key)).toContain(
      'Cannot bond {{nic}}: it carries br-ex (cluster default network) on {{nodes}}.',
    );
  });

  it('lets a NIC with only an address through, with a warning', () => {
    const w1 = brExOnNic('w1');
    w1.status!.currentState!.interfaces!.find((i) => i.name === 'eth3')!.ipv4 = {
      dhcp: true,
      address: [{ ip: '198.51.100.8', 'prefix-length': 24 }],
    };
    const p = plan({ nnsList: [brExOnNic('w0'), w1], nodes });
    expect(p.issues).toEqual([]);
    expect(p.policies).toHaveLength(1);
    expect(p.warnings).toContainEqual({ key: WARN_KEY, values: { nic: 'eth3', nodes: 'w1' } });
  });

  it('allows the NIC again when the node where it is busy is left out', () => {
    const w1 = brExOnNic('w1', [{ name: 'bond7', type: 'bond', state: 'up', 'link-aggregation': { port: ['eth3'] } }]);
    w1.status!.currentState!.interfaces!.find((i) => i.name === 'eth3')!.controller = 'bond7';
    expect(plan({ nnsList: [brExOnNic('w0'), w1], nodes }).policies).toEqual([]);
    const narrowed = plan({ nnsList: [brExOnNic('w0'), w1], nodes, targetNodeNames: ['w0'] });
    expect(narrowed.issues).toEqual([]);
    expect(narrowed.policies.map((x) => x.spec.nodeSelector)).toEqual([{ 'kubernetes.io/hostname': 'w0' }]);
  });

  it('keeps per-node static IPv4 working with free NICs', () => {
    const p = plan({
      nnsList,
      nodes,
      ipv4: { mode: 'static', prefixLength: 24 },
      nodeAddresses: { w0: '198.51.100.11', w1: '198.51.100.12' },
    });
    expect(p.issues).toEqual([]);
    expect(p.strategy).toBe('per-node');
    expect(p.policies).toHaveLength(2);
    const addresses = p.policies.map(
      (x) =>
        ((x.spec.desiredState.interfaces as Array<{ ipv4?: { address?: Array<{ ip: string }> } }>)[0].ipv4
          ?.address || [])[0]?.ip,
    );
    expect(addresses).toEqual(['198.51.100.11', '198.51.100.12']);
  });
});

describe('bond names (M-NET-2)', () => {
  it('rejects names OpenShift networking owns', () => {
    for (const name of ['br-ex', 'br-int', 'br-local', 'ovs-system', 'genev_sys_6081', 'ovn-k8s-mp0', 'lo']) {
      expect(isReservedInterfaceName(name)).toBe(true);
      expect(validateBondName(name)?.key).toBe('Bond name {{name}} is reserved for OpenShift networking');
    }
    expect(validateBondName('bond1')).toBeUndefined();
    expect(validateBondName('br-ex2')).toBeUndefined();
  });

  it('rejects an OVS bond whose bridge name would be reserved', () => {
    expect(validateBondName('ex', 'balance-slb')?.key).toBe(
      'OVS bridge {{bridge}} (derived from the bond name) is reserved for OpenShift networking',
    );
    expect(validateBondName('int', 'balance-slb')?.values).toEqual({ bridge: 'br-int' });
    expect(validateBondName('ex', 'active-backup')).toBeUndefined();
  });

  it('keeps the Linux name rules', () => {
    expect(validateBondName('')?.key).toBe('Bond name is required');
    expect(validateBondName('a234567890123456')?.key).toBe('Bond name must be 15 characters or fewer');
    expect(validateBondName('1bond')?.key).toMatch(/must start with a letter/);
    expect(validateBondName('bond.1')?.key).toMatch(/must start with a letter/);
    expect(validateBondName('a2345678901234', 'balance-slb')?.key).toMatch(/OVS bond name must be/);
  });

  it('rejects a name used by any interface type on a target node, not only bonds', () => {
    const nodes = [worker('w0')];
    const nnsList = [
      brExOnNic('w0', [
        { name: 'br1', type: 'linux-bridge', state: 'up' },
        { name: 'vlan20', type: 'vlan', state: 'up', vlan: { 'base-iface': 'eth1', id: 20 } },
      ]),
    ];
    for (const bondName of ['br1', 'vlan20', 'eth1']) {
      const p = plan({ nnsList, nodes, bondName });
      expect(p.policies).toEqual([]);
      expect(p.issues.map((i) => i.key)).toContain(
        'Bond name {{name}} already exists on {{nodes}}. Pick another name, for example {{suggestion}}.',
      );
    }
    expect(plan({ nnsList, nodes, bondName: 'br-ex' }).issues[0].key).toBe(
      'Bond name {{name}} is reserved for OpenShift networking',
    );
  });

  it('suggests a name no interface uses', () => {
    const nnsList = [brExOnNic('w0', [{ name: 'bond0', type: 'linux-bridge', state: 'up' }])];
    const used = collectUsedBondNames(nnsList, [], [worker('w0')], ['w0']);
    expect(used.has('bond0')).toBe(true);
    expect(used.has('eth3')).toBe(true);
    expect(plan({ nnsList, nodes: [worker('w0')], bondName: 'bond0' }).suggestedBondName).toBe('bond1');
  });
});

describe('MachineConfigPool matchExpressions (M-NET-3a)', () => {
  const INFRA = 'node-role.kubernetes.io/infra';
  const nodes = [worker('w0'), worker('w1', { [INFRA]: '' })];
  const nnsList = [brExOnNic('w0'), brExOnNic('w1')];
  const appPool: MachineConfigPoolKind = {
    metadata: { name: 'app' },
    spec: {
      nodeSelector: {
        matchLabels: { 'node-role.kubernetes.io/worker': '' },
        matchExpressions: [{ key: INFRA, operator: 'DoesNotExist' }],
      },
    },
  };

  it('targets such a pool node by node, never with its labels alone', () => {
    const [group] = groupsFor([appPool], nodes, nnsList);
    expect(group.nodeNames).toEqual(['w0']);
    expect(group.selectorHasExpressions).toBe(true);
    expect(planNncpTargets([group])).toEqual({
      mode: 'per-node',
      targets: [{ nodeSelector: { 'kubernetes.io/hostname': 'w0' }, nodeNames: ['w0'] }],
    });

    const p = plan({ nnsList, nodes, mcps: [appPool] });
    expect(p.issues).toEqual([]);
    expect(p.policies.map((x) => x.spec.nodeSelector)).toEqual([{ 'kubernetes.io/hostname': 'w0' }]);
    expect(p.warnings.map((w) => w.key)).toContain(
      'Pool {{pools}} selects its nodes with matchExpressions, which a policy nodeSelector cannot express, so one policy is created per node. Nodes that join the pool later are not covered.',
    );
  });

  it('matchExpressionsWarning: only when the expressions alone force per-node policies', () => {
    const [group] = groupsFor([appPool], nodes, nnsList);
    expect(matchExpressionsWarning([group])?.values).toEqual({ pools: 'app' });
    expect(matchExpressionsWarning(groupsFor([WORKER_POOL], nodes, nnsList))).toBeUndefined();
  });

  it('still writes one pool-wide policy for label-only pools, without the warning', () => {
    const p = plan({ nnsList, nodes });
    expect(p.strategy).toBe('mcp');
    expect(p.warnings.map((w) => w.key).join(' ')).not.toMatch(/matchExpressions/);
  });

  it('uses an exact label-only pool that covers the same nodes', () => {
    const labelPool: MachineConfigPoolKind = {
      metadata: { name: 'apponly' },
      spec: { nodeSelector: { matchLabels: { 'kubernetes.io/hostname': 'w0' } } },
    };
    const p = plan({ nnsList, nodes, mcps: [appPool, labelPool] });
    expect(p.strategy).toBe('mcp');
    expect(p.policies.map((x) => x.spec.nodeSelector)).toEqual([{ 'kubernetes.io/hostname': 'w0' }]);
    expect(p.warnings.map((w) => w.key).join(' ')).not.toMatch(/matchExpressions/);
  });
});

describe('OVS bond members (review 3)', () => {
  /** br-ex on an OVS bond of eth0 + eth1 whose members report no controller; eth2, eth3 free. */
  const brExOnOvsBond = (name: string) =>
    nnsOf(
      name,
      [
        {
          name: 'br-ex',
          type: 'ovs-bridge',
          state: 'up',
          bridge: { port: [{ name: 'br-ex' }, { name: 'ovsbond0', 'link-aggregation': { mode: 'balance-slb', port: [{ name: 'eth0' }, { name: 'eth1' }] } }] },
        },
        { name: 'br-ex', type: 'ovs-interface', state: 'up', ipv4: { enabled: true, address: [{ ip: '192.0.2.10', 'prefix-length': 24 }] } },
        eth('eth0'),
        eth('eth1'),
        eth('eth2'),
        eth('eth3'),
      ],
      [DEFAULT_VIA_BR_EX],
    );

  it('blocks the members of an OVS bond that carries br-ex', () => {
    const { blocks } = nicChecks([brExOnOvsBond('w0')], ['w0'], NICS);
    expect(Array.from(blocks.keys())).toEqual(['eth0', 'eth1']);
    expect(blocks.get('eth0')?.key).toMatch(/carries br-ex/);
  });

  it('blocks the members of another OVS bond as ports of that bond', () => {
    const node = brExOnNic('w0', [
      { name: 'br-ovs1', type: 'ovs-bridge', state: 'up', bridge: { port: [{ name: 'ovsbond1', 'link-aggregation': { port: [{ name: 'eth2' }, { name: 'eth3' }] } }] } },
    ]);
    const { blocks } = nicChecks([node], ['w0'], NICS);
    expect(blocks.get('eth2')).toEqual({
      key: 'Cannot bond {{nic}}: it is already a port of {{controller}} on {{nodes}}.',
      values: { nic: 'eth2', controller: 'ovsbond1', nodes: 'w0' },
    });
  });
});

describe('VLAN interfaces and NADs on a NIC (review 5)', () => {
  const VLAN_KEY =
    '{{nic}} carries the VLAN interfaces {{vlans}} on {{nodes}}. VLAN interfaces on a bond member stop working once the NIC joins the bond: recreate them on the bond afterwards, or pick another NIC.';
  const NAD_KEY =
    'Pods attached to {{nads}} use {{nic}} or a VLAN interface on it on {{nodes}}, and lose that network once the NIC joins the bond.';
  const storageVlan = (name: string) =>
    brExOnNic(name, [{ name: 'eth2.300', type: 'vlan', state: 'up', vlan: { 'base-iface': 'eth2', id: 300 }, ipv4: { address: [{ ip: '198.51.100.21', 'prefix-length': 24 }] } }]);
  const nads = [{ metadata: { name: 'public', namespace: 'storage' }, spec: { config: JSON.stringify({ type: 'macvlan', master: 'eth2.300' }) } }];

  it('warns, listing the VLANs and NADs, without blocking', () => {
    const { blocks, warnings } = nicChecks([storageVlan('w0'), storageVlan('w1')], ['w0', 'w1'], NICS, nads);
    expect(blocks.has('eth2')).toBe(false);
    expect(warnings.get('eth2')).toEqual([
      { key: VLAN_KEY, values: { nic: 'eth2', vlans: 'eth2.300', nodes: 'w0, w1' } },
      { key: NAD_KEY, values: { nic: 'eth2', nads: 'storage/public', nodes: 'w0, w1' } },
    ]);
    expect(warnings.has('eth3')).toBe(false);
  });

  it('parses each NAD once per pass, not once per NIC and node', () => {
    const parse = vi.spyOn(JSON, 'parse');
    try {
      nicChecks([storageVlan('w0'), storageVlan('w1')], ['w0', 'w1'], NICS, nads);
      expect(parse).toHaveBeenCalledTimes(nads.length);
    } finally {
      parse.mockRestore();
    }
  });

  it('lets the plan through with the warnings', () => {
    const nodes = [worker('w0'), worker('w1')];
    const groups = groupsFor([WORKER_POOL], nodes, [storageVlan('w0'), storageVlan('w1')]);
    const p = planMcpNncps({
      selectedGroups: groups,
      selectedPorts: ['eth2', 'eth3'],
      nodes,
      nnsList: [storageVlan('w0'), storageVlan('w1')],
      nncps: [],
      bondName: 'bond1',
      bondMode: 'active-backup',
      miimon: '100',
      ipv4: { mode: 'none' },
      nads,
    });
    expect(p.issues).toEqual([]);
    expect(p.policies).toHaveLength(1);
    expect(p.warnings.map((w) => w.key)).toEqual(expect.arrayContaining([VLAN_KEY, NAD_KEY]));
  });
});

describe('default route fallback (review 10)', () => {
  it('blocks a NIC holding the primary default route when only configured routes list default routes', () => {
    const node = brExOnNic('w0');
    node.status!.currentState!.routes = {
      // Running routes, but none of them a default route.
      running: [{ destination: '192.0.2.0/24', 'next-hop-interface': 'br-ex' }],
      config: [DEFAULT_VIA_BR_EX, { destination: '0.0.0.0/0', 'next-hop-interface': 'eth2', 'next-hop-address': '198.51.100.1', metric: 20 }],
    };
    const { blocks } = nicChecks([node], ['w0'], NICS);
    expect(blocks.get('eth2')).toEqual({ key: PRIMARY_KEY, values: { nic: 'eth2', nodes: 'w0' } });
    expect(blocks.has('eth3')).toBe(false);
  });
});

describe('nodes without br-ex in NodeNetworkState', () => {
  it('blocks only the primary default route NIC, not a spare NIC with a DHCP default route, as br-ex', () => {
    const node = nnsOf('w0', [eth('eth0'), eth('eth1'), eth('eth2', { ipv4: { enabled: true, address: [{ ip: '198.51.100.21', 'prefix-length': 24 }] } }), eth('eth3')], [
      { destination: '0.0.0.0/0', 'next-hop-address': '192.0.2.1', 'next-hop-interface': 'eth0', metric: 100 },
      { destination: '0.0.0.0/0', 'next-hop-address': '198.51.100.1', 'next-hop-interface': 'eth2', metric: 200 },
    ]);
    const { blocks, warnings } = nicChecks([node], ['w0'], NICS);
    expect(blocks.get('eth0')).toEqual({ key: PRIMARY_KEY, values: { nic: 'eth0', nodes: 'w0' } });
    expect(blocks.has('eth2')).toBe(false);
    expect(warnings.get('eth2')).toEqual([{ key: WARN_KEY, values: { nic: 'eth2', nodes: 'w0' } }]);
  });
});

describe('static addresses inside the cluster networks (review 6)', () => {
  it('refuses an address inside the pod network read from the cluster', () => {
    const nodes = [worker('w0')];
    const nnsList = [brExOnNic('w0')];
    const p = planMcpNncps({
      selectedGroups: groupsFor([WORKER_POOL], nodes, nnsList),
      selectedPorts: ['eth2', 'eth3'],
      nodes,
      nnsList,
      nncps: [],
      bondName: 'bond1',
      bondMode: 'active-backup',
      miimon: '100',
      ipv4: { mode: 'static', prefixLength: 28 },
      nodeAddresses: { w0: '198.51.100.20' },
      clusterRanges: { ovnInternal: [], clusterNetwork: ['198.51.100.0/24'], serviceNetwork: [] },
    });
    expect(p.policies).toEqual([]);
    expect(p.issues.map((i) => i.key)).toContain('{{address}} ({{node}}) is inside {{range}}, the cluster pod network');
  });
});

describe('valid layouts keep working', () => {
  const nodes = [worker('w0'), worker('w1')];

  it('bond two spare NICs', () => {
    const p = plan({ nnsList: [brExOnNic('w0'), brExOnNic('w1')], nodes, ports: ['eth2', 'eth3'] });
    expect(p.issues).toEqual([]);
    expect(p.warnings).toEqual([]);
    expect(p.policies).toHaveLength(1);
    const ifaces = p.policies[0].spec.desiredState.interfaces as Array<{ name: string; type: string; 'link-aggregation'?: { port: string[] } }>;
    expect(ifaces[0]).toMatchObject({ name: 'bond1', type: 'bond', 'link-aggregation': { port: ['eth2', 'eth3'] } });
  });

  it('spare NIC with a DHCP lease: a warning, not a block', () => {
    const w0 = brExOnNic('w0');
    w0.status!.currentState!.interfaces!.find((i) => i.name === 'eth2')!.ipv4 = {
      enabled: true,
      dhcp: true,
      address: [{ ip: '198.51.100.9', 'prefix-length': 24 }],
    };
    w0.status!.currentState!.routes!.running!.push({ destination: '0.0.0.0/0', 'next-hop-interface': 'eth2', 'next-hop-address': '198.51.100.1', metric: 101 });
    const p = plan({ nnsList: [w0, brExOnNic('w1')], nodes });
    expect(p.issues).toEqual([]);
    expect(p.policies).toHaveLength(1);
    expect(p.warnings).toContainEqual({ key: WARN_KEY, values: { nic: 'eth2', nodes: 'w0' } });
  });

  it('br-ex on a VLAN on bond0: its members are blocked, spare NICs are not', () => {
    const vlanBrEx = (name: string) =>
      nnsOf(
        name,
        [
          { name: 'br-ex', type: 'ovs-bridge', state: 'up', bridge: { port: [{ name: 'bond0.10' }, { name: 'br-ex' }] } },
          { name: 'br-ex', type: 'ovs-interface', state: 'up', ipv4: { enabled: true, address: [{ ip: '192.0.2.11', 'prefix-length': 24 }] } },
          { name: 'bond0.10', type: 'vlan', state: 'up', vlan: { 'base-iface': 'bond0', id: 10 }, controller: 'br-ex' },
          { name: 'bond0', type: 'bond', state: 'up', 'link-aggregation': { port: ['eth0', 'eth1'] } },
          eth('eth0', { controller: 'bond0' }),
          eth('eth1', { controller: 'bond0' }),
          eth('eth2'),
          eth('eth3'),
        ],
        [DEFAULT_VIA_BR_EX],
      );
    const nnsList = [vlanBrEx('w0'), vlanBrEx('w1')];
    const { blocks } = nicChecks(nnsList, ['w0', 'w1'], NICS);
    expect(Array.from(blocks.keys())).toEqual(['eth0', 'eth1']);
    expect(plan({ nnsList, nodes, ports: ['eth0', 'eth2'] }).policies).toEqual([]);
    expect(plan({ nnsList, nodes, ports: ['eth2', 'eth3'] }).issues).toEqual([]);
  });
});

describe('isMissingCrdError', () => {
  it('treats the console SDK\'s "Model does not exist" as a missing CRD (NMState not installed)', () => {
    expect(isMissingCrdError(new Error('Model does not exist'))).toBe(true);
    expect(isMissingCrdError({ json: { code: 404 } })).toBe(true);
    expect(isMissingCrdError({ json: { code: 403, message: 'forbidden' } })).toBe(false);
  });
});

describe('DEFAULT_BOND_MODE', () => {
  it('is active-backup, which needs no LACP on the switch', () => {
    expect(DEFAULT_BOND_MODE).toBe('active-backup');
    expect(BOND_MODES[0].value).toBe(DEFAULT_BOND_MODE);
  });
});

describe('nmstateStatus', () => {
  const modelMissing = new Error('Model does not exist');

  it('offers the install only when the CRD is missing (or not known to exist)', () => {
    expect(nmstateStatus(undefined, true, false)).toBe('absent');
    expect(nmstateStatus(modelMissing, true, false)).toBe('absent');
    expect(nmstateStatus(modelMissing, false, false)).toBe('absent');
    expect(nmstateStatus({ json: { code: 404 } }, false, false)).toBe('absent');
  });

  it('asks for a console reload when the CRD exists but the console has no model yet', () => {
    expect(nmstateStatus(modelMissing, false, true)).toBe('reload');
  });

  it('is ok otherwise', () => {
    expect(nmstateStatus(undefined, false, true)).toBe('ok');
    expect(nmstateStatus({ json: { code: 403, message: 'forbidden' } }, false, true)).toBe('ok');
  });
});
