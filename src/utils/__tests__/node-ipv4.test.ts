import { describe, expect, it } from 'vitest';

import {
  DEFAULT_CLUSTER_RANGES,
  DHCP_IPV4,
  NodeIpv4NnsLite,
  checkNodeAddresses,
  clusterRangesFrom,
  ipv4Overlaps,
} from '../node-ipv4';

const nns: NodeIpv4NnsLite[] = [
  {
    metadata: { name: 'node-a' },
    status: {
      currentState: {
        interfaces: [
          {
            name: 'br-ex',
            ipv4: {
              address: [
                { ip: '192.0.2.10', 'prefix-length': 24 },
                { ip: '169.254.0.2', 'prefix-length': 17 },
              ],
            },
          },
          { name: 'bond1', ipv4: { address: [{ ip: '198.51.100.10', 'prefix-length': 24 }] } },
        ],
      },
    },
  },
];

const check = (ip: string, prefixLength = 24, extra: Partial<Parameters<typeof checkNodeAddresses>[0]> = {}) =>
  checkNodeAddresses({ nodeNames: ['node-a'], addresses: { 'node-a': ip }, prefixLength, nns, targetInterface: 'bond1', ...extra });
const keys = (msgs: { key: string }[]) => msgs.map((m) => m.key);

describe('ipv4Overlaps', () => {
  it('compares networks at the shorter prefix', () => {
    expect(ipv4Overlaps('10.0.0.1', 8, '10.200.0.0', 16)).toBe(true);
    expect(ipv4Overlaps('10.0.0.1', 16, '10.200.0.0', 16)).toBe(false);
    expect(ipv4Overlaps('100.70.0.1', 10, '100.64.0.0', 16)).toBe(true);
  });
});

describe('checkNodeAddresses reserved ranges', () => {
  it.each([
    ['127.0.0.5', 'loopback'],
    ['169.254.10.1', 'link-local'],
    ['224.0.0.9', 'multicast'],
    ['239.1.1.1', 'multicast'],
    ['0.1.2.3', '0.0.0.0/8'],
  ])('refuses %s (%s)', (ip, word) => {
    const { issues } = check(ip);
    expect(issues).toHaveLength(1);
    expect(issues[0].key).toContain(word);
  });

  it.each([
    ['100.64.3.4', 24, '100.64.0.0/16'],
    ['100.88.0.9', 24, '100.88.0.0/16'],
    ['100.70.0.1', 10, '100.64.0.0/16'],
    ['169.1.0.1', 8, '169.254.0.0/17'],
  ])('refuses %s/%i overlapping OVN-Kubernetes %s', (ip, prefix, range) => {
    const { issues } = check(ip, prefix);
    expect(issues).toEqual([
      expect.objectContaining({ key: expect.stringContaining('OVN-Kubernetes'), values: expect.objectContaining({ range }) }),
    ]);
  });

  it('refuses a subnet overlapping the br-ex network of the node', () => {
    const { issues } = check('192.0.2.50');
    expect(issues).toEqual([expect.objectContaining({ key: expect.stringContaining('br-ex'), values: expect.objectContaining({ range: '192.0.2.0/24' }) })]);
    expect(keys(check('192.0.0.1', 16).issues).some((k) => k.includes('br-ex'))).toBe(true);
  });

  it('checks br-ex only on the node the address is for', () => {
    const { issues } = checkNodeAddresses({ nodeNames: ['node-b'], addresses: { 'node-b': '192.0.2.50' }, prefixLength: 24, nns });
    expect(issues).toEqual([]);
  });

  it('accepts an ordinary address and keeps the same-interface case a warning', () => {
    expect(check('203.0.113.5')).toEqual({ issues: [], warnings: [] });
    const again = check('198.51.100.10');
    expect(again.issues).toEqual([]);
    expect(keys(again.warnings)).toEqual(['{{address}} is already configured on {{iface}} on node {{node}}']);
  });
});

describe('checkNodeAddresses br-ex network (both br-ex entries)', () => {
  // NodeNetworkState reports br-ex twice in no fixed order: the ovs-bridge
  // (no address) and the ovs-interface holding the node's address.
  const bridge = { name: 'br-ex', type: 'ovs-bridge' };
  const internal = { name: 'br-ex', type: 'ovs-interface', ipv4: { address: [{ ip: '192.0.2.10', 'prefix-length': 24 }] } };
  const nodeWith = (interfaces: object[]): NodeIpv4NnsLite[] => [{ metadata: { name: 'node-a' }, status: { currentState: { interfaces } } }];

  it.each([
    ['bridge entry first', [bridge, internal]],
    ['address entry first', [internal, bridge]],
  ])('refuses a subnet overlapping the br-ex network (%s)', (_order, interfaces) => {
    const { issues } = checkNodeAddresses({
      nodeNames: ['node-a'],
      addresses: { 'node-a': '192.0.2.50' },
      prefixLength: 24,
      nns: nodeWith(interfaces),
      targetInterface: 'bond1',
    });
    expect(issues).toEqual([expect.objectContaining({ key: expect.stringContaining('br-ex network'), values: expect.objectContaining({ range: '192.0.2.0/24' }) })]);
  });
});

describe('cluster ranges', () => {
  const operator = {
    spec: {
      defaultNetwork: {
        ovnKubernetesConfig: {
          ipv4: { internalJoinSubnet: '100.99.0.0/16', internalTransitSwitchSubnet: '100.98.0.0/16' },
          gatewayConfig: { ipv4: { internalMasqueradeSubnet: '169.254.64.0/18' } },
        },
      },
    },
  };
  const config = {
    status: {
      clusterNetwork: [{ cidr: '198.51.100.0/24' }, { cidr: '2001:db8:1::/64' }],
      serviceNetwork: ['203.0.113.0/25', '2001:db8:2::/112'],
    },
  };
  const ranges = clusterRangesFrom(operator, config);
  const checkWith = (ip: string, prefixLength = 24, clusterRanges = ranges) =>
    checkNodeAddresses({ nodeNames: ['node-a'], addresses: { 'node-a': ip }, prefixLength, nns, targetInterface: 'bond1', clusterRanges });

  it('reads the OVN-Kubernetes subnets and the IPv4 pod and service networks', () => {
    expect(ranges).toEqual({
      ovnInternal: ['100.99.0.0/16', '100.98.0.0/16', '169.254.64.0/18'],
      clusterNetwork: ['198.51.100.0/24'],
      serviceNetwork: ['203.0.113.0/25'],
    });
  });

  it('falls back to the OVN-Kubernetes defaults and no pod or service network', () => {
    expect(clusterRangesFrom(undefined, undefined)).toEqual(DEFAULT_CLUSTER_RANGES);
    expect(clusterRangesFrom({ spec: { defaultNetwork: { ovnKubernetesConfig: { v4InternalSubnet: '100.97.0.0/16' } } } }).ovnInternal).toEqual([
      '100.97.0.0/16',
      '100.88.0.0/16',
      '169.254.0.0/17',
    ]);
    expect(clusterRangesFrom({ spec: { defaultNetwork: { ovnKubernetesConfig: { ipv4: { internalJoinSubnet: 'junk' } } } } }).ovnInternal[0]).toBe('100.64.0.0/16');
  });

  it('uses the configured OVN-Kubernetes subnets instead of the defaults', () => {
    expect(checkWith('100.64.3.4').issues).toEqual([]);
    expect(checkWith('100.99.3.4').issues).toEqual([expect.objectContaining({ values: expect.objectContaining({ range: '100.99.0.0/16' }) })]);
  });

  it('refuses addresses inside the pod or service network', () => {
    expect(checkWith('198.51.100.20', 28).issues).toEqual([
      expect.objectContaining({ key: expect.stringContaining('cluster pod network'), values: expect.objectContaining({ range: '198.51.100.0/24' }) }),
    ]);
    expect(checkWith('203.0.113.5', 28).issues).toEqual([
      expect.objectContaining({ key: expect.stringContaining('cluster service network'), values: expect.objectContaining({ range: '203.0.113.0/25' }) }),
    ]);
  });

  it('accepts an address outside them, also in a wider subnet that contains them', () => {
    expect(checkWith('203.0.113.200', 25).issues).toEqual([]);
    expect(checkWith('203.0.113.200', 24).issues).toEqual([]);
  });

  it('has no pod or service network check without the cluster configuration', () => {
    expect(checkWith('198.51.100.20', 28, DEFAULT_CLUSTER_RANGES).issues).toEqual([]);
  });
});

describe('DHCP_IPV4', () => {
  it('keeps the default route and DNS on br-ex', () => {
    expect(DHCP_IPV4).toEqual({ enabled: true, dhcp: true, 'auto-gateway': false, 'auto-dns': false });
  });
});
