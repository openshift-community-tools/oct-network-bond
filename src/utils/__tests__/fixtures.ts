import {
  MachineConfigPoolKind,
  McpNicGroup,
  NmstateInterfaceStatus,
  NmstateRoute,
  NodeKindLite,
  NodeNetworkStateKind,
  buildMcpNicGroups,
  physicalNicsFromNns,
} from '../network-bond';

// Documentation addresses (RFC 5737 / RFC 3849) and generic names only.

export function eth(name: string, extra: Partial<NmstateInterfaceStatus> = {}): NmstateInterfaceStatus {
  return { name, type: 'ethernet', state: 'up', ...extra };
}

export function nnsOf(
  name: string,
  interfaces: NmstateInterfaceStatus[],
  routes: NmstateRoute[] = [],
): NodeNetworkStateKind {
  return { metadata: { name }, status: { currentState: { interfaces, routes: { running: routes } } } };
}

export const DEFAULT_VIA_BR_EX: NmstateRoute = {
  destination: '0.0.0.0/0',
  'next-hop-address': '192.0.2.1',
  'next-hop-interface': 'br-ex',
  metric: 48,
};

/** br-ex on eth0 (single-NIC uplink); eth1-eth3 free. */
export function brExOnNic(node: string, extra: NmstateInterfaceStatus[] = []): NodeNetworkStateKind {
  return nnsOf(
    node,
    [
      { name: 'br-ex', type: 'ovs-bridge', state: 'up', bridge: { port: [{ name: 'eth0' }, { name: 'br-ex' }] } },
      {
        name: 'br-ex',
        type: 'ovs-interface',
        state: 'up',
        ipv4: { enabled: true, address: [{ ip: '192.0.2.10', 'prefix-length': 24 }] },
      },
      eth('eth0', { controller: 'br-ex' }),
      eth('eth1', { ipv6: { enabled: true, address: [{ ip: 'fe80::1', 'prefix-length': 64 }] } }),
      eth('eth2'),
      eth('eth3'),
      ...extra,
    ],
    [DEFAULT_VIA_BR_EX],
  );
}

export function worker(name: string, labels: Record<string, string> = {}): NodeKindLite {
  return { metadata: { name, labels: { 'node-role.kubernetes.io/worker': '', 'kubernetes.io/hostname': name, ...labels } } };
}

export const WORKER_POOL: MachineConfigPoolKind = {
  metadata: { name: 'worker' },
  spec: { nodeSelector: { matchLabels: { 'node-role.kubernetes.io/worker': '' } } },
};

export function groupsFor(
  mcps: MachineConfigPoolKind[],
  nodes: NodeKindLite[],
  nnsList: NodeNetworkStateKind[],
): McpNicGroup[] {
  return buildMcpNicGroups(
    mcps,
    nodes,
    physicalNicsFromNns(nnsList, nodes),
    new Set(nnsList.map((n) => n.metadata.name)),
  );
}
