/**
 * NIC discovery + NNCP generation for the Network Bond tool.
 * NodeNetworkConfigurationPolicy is an implementation detail; the UI talks about bonds.
 */

import { ClusterRanges, DHCP_IPV4, capPolicyName, checkNodeAddresses, perNodeTargets } from './node-ipv4';
import {
  NadLite,
  configuredAddresses,
  defaultRouteInterfaces,
  interfaceNames,
  interfacesOf,
  isReservedInterfaceName,
  lagPortNames,
  nadsByHostInterface,
  nicSharedUse,
  nodeNetFacts,
} from './node-net';

export type NodeRole = 'control-plane' | 'worker' | 'other';

export type BondMode =
  | '802.3ad'
  | 'active-backup'
  | 'balance-xor'
  | 'balance-tlb'
  | 'balance-alb'
  | 'balance-slb';

export type XmitHashPolicy = 'layer2' | 'layer2+3' | 'layer3+4' | 'vlan+srcmac';

export type BondModeInfo = {
  value: BondMode;
  label: string;
  category: 'linux' | 'ovs';
  warning?: string;
  description?: string;
};

export const XMIT_HASH_POLICIES: {
  value: XmitHashPolicy;
  label: string;
  description: string;
  /** Bond modes this policy is offered for. */
  modes: BondMode[];
}[] = [
  {
    value: 'layer2',
    label: 'layer2',
    description:
      'Hashes on source/destination MAC addresses. Best for traffic staying within the same L2 segment.',
    modes: ['802.3ad', 'balance-xor'],
  },
  {
    value: 'layer2+3',
    label: 'layer2+3',
    description:
      'Hashes on MAC + IP addresses. Better distribution for routed traffic across subnets.',
    modes: ['802.3ad', 'balance-xor'],
  },
  {
    value: 'layer3+4',
    label: 'layer3+4',
    description:
      'Hashes on IP addresses + TCP/UDP ports. Best distribution for diverse traffic patterns (many connections to different ports).',
    modes: ['802.3ad', 'balance-xor'],
  },
  {
    value: 'vlan+srcmac',
    label: 'vlan+srcmac',
    description:
      'Hashes on VLAN ID + source MAC vendor and device bytes. Useful when many VLAN sub-interfaces or VMs with distinct MACs share the bond and the switch does not support LACP.',
    modes: ['balance-xor'],
  },
];

/** Transmit hash policies offered for a bond mode (empty when the mode has none). */
export function xmitHashPoliciesForMode(mode: BondMode): typeof XMIT_HASH_POLICIES {
  return XMIT_HASH_POLICIES.filter((p) => p.modes.includes(mode));
}

export function supportsXmitHashPolicy(mode: BondMode): boolean {
  return xmitHashPoliciesForMode(mode).length > 0;
}

export type Ipv4Mode = 'none' | 'dhcp' | 'static';

export type BondIpv4Config = {
  mode: Ipv4Mode;
  address?: string;
  prefixLength?: number;
  gateway?: string;
};

export type PhysicalNic = {
  id: string;
  nodeName: string;
  nodeRole: NodeRole;
  name: string;
  macAddress: string;
  state: string;
  speedMbps?: number;
  mtu?: number;
  controller?: string;
};

export type NodeKindLite = {
  metadata: {
    name: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
};

export type NmstateVlan = {
  'base-iface'?: string;
  id?: number;
};

/** Bond member list: Linux bonds use strings, OVS bonds use `{ name }` objects. */
export type NmstateLagPorts = Array<string | { name?: string }>;

export type NmstateBridgePort = {
  name?: string;
  /** Present when this OVS bridge port is a bond. */
  'link-aggregation'?: {
    mode?: string;
    port?: NmstateLagPorts;
  };
};

export type NmstateRoute = {
  destination?: string;
  'next-hop-address'?: string;
  'next-hop-interface'?: string;
  'table-id'?: number;
  metric?: number;
};

export type NmstateInterfaceStatus = {
  name?: string;
  type?: string;
  state?: string;
  'mac-address'?: string;
  mtu?: number;
  controller?: string;
  ethernet?: {
    speed?: number;
    'auto-negotiation'?: boolean;
    duplex?: string;
  };
  vlan?: NmstateVlan;
  bridge?: {
    port?: Array<NmstateBridgePort | string>;
  };
  'link-aggregation'?: {
    mode?: string;
    port?: NmstateLagPorts;
    options?: Record<string, unknown>;
  };
  ipv4?: {
    enabled?: boolean;
    dhcp?: boolean;
    address?: Array<{ ip?: string; 'prefix-length'?: number }>;
  };
  ipv6?: {
    enabled?: boolean;
    address?: Array<{ ip?: string; 'prefix-length'?: number }>;
  };
};

export type NodeNetworkStateKind = {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    labels?: Record<string, string>;
  };
  status?: {
    currentState?: {
      interfaces?: NmstateInterfaceStatus[];
      routes?: {
        running?: NmstateRoute[];
        config?: NmstateRoute[];
      };
    };
  };
};

export type NncpResource = {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    labels?: Record<string, string>;
  };
  spec: {
    nodeSelector: Record<string, string>;
    /** Nodes NMState reconfigures at once (NNCP_MAX_UNAVAILABLE). */
    maxUnavailable?: number | string;
    desiredState: Record<string, unknown>;
  };
};

/**
 * Policies written by this tool change one node at a time, so a bad bond never
 * takes several nodes' networks (and ODF/etcd members) down together.
 */
export const NNCP_MAX_UNAVAILABLE = 1;

/**
 * Labels on every policy this tool creates. `communitytools.io/extension` lets
 * the storefront's admission policies and an uninstall find them.
 */
export const BOND_NNCP_LABELS: Readonly<Record<string, string>> = {
  'app.kubernetes.io/managed-by': 'oct-network-bond',
  'app.kubernetes.io/name': 'network-bond',
  'communitytools.io/extension': 'oct-network-bond',
};

export type K8sCondition = {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
  lastHeartbeatTime?: string;
  lastTransitionTime?: string;
};

export type NncpDesiredInterface = {
  name?: string;
  type?: string;
  state?: string;
  'link-aggregation'?: {
    port?: NmstateLagPorts;
  };
  vlan?: NmstateVlan;
  bridge?: {
    port?: Array<NmstateBridgePort | string>;
  };
};

/** Watched NNCP (looser than the policy we create). */
export type NncpKind = {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    labels?: Record<string, string>;
    generation?: number;
    resourceVersion?: string;
    uid?: string;
  };
  spec?: {
    nodeSelector?: Record<string, string>;
    desiredState?: {
      interfaces?: NncpDesiredInterface[];
    };
  };
  status?: {
    conditions?: K8sCondition[];
  };
};

/** Per-node apply of an NNCP. Name is `{node}.{policy}`; labels `nmstate.io/policy` + `nmstate.io/node`. */
export type NnceKind = {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    labels?: Record<string, string>;
  };
  status?: {
    policyGeneration?: number;
    conditions?: K8sCondition[];
  };
};

export type LabelSelector = {
  matchLabels?: Record<string, string>;
  matchExpressions?: Array<{
    key: string;
    operator: string;
    values?: string[];
  }>;
};

export type MachineConfigPoolKind = {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    labels?: Record<string, string>;
  };
  spec?: {
    paused?: boolean;
    machineConfigSelector?: LabelSelector;
    nodeSelector?: LabelSelector;
  };
  status?: {
    machineCount?: number;
    readyMachineCount?: number;
  };
};

export type PlanMessage = {
  key: string;
  values?: Record<string, string>;
};

export type NncpPlan = {
  policies: NncpResource[];
  strategy: 'mcp' | 'per-node';
  issues: PlanMessage[];
  warnings: PlanMessage[];
  targetNodeNames: string[];
  suggestedBondName?: string;
};

/** One MachineConfigPool plus the NIC fingerprint of its member nodes. */
export type McpNicGroup = {
  mcpName: string;
  nodeSelector: Record<string, string>;
  nodeNames: string[];
  /** Sorted physical ethernet names, joined by comma. Empty when mixed/unknown. */
  fingerprint: string;
  identical: boolean;
  mixed: boolean;
  missingNns: string[];
  noPhysicalNics: boolean;
  /**
   * The pool selects nodes with matchExpressions. A policy nodeSelector only
   * takes labels, so such a pool is targeted node by node.
   */
  selectorHasExpressions: boolean;
};

/** One physical interface name across every targeted node (shared fingerprint). */
export type LayoutNic = {
  name: string;
  speedMbps?: number;
  speedMixed: boolean;
  state: string;
  stateMixed: boolean;
  enslavedControllers: string[];
  enslavedNodeCount: number;
  targetNodeCount: number;
};

const EXCLUDED_TYPES = new Set([
  'loopback',
  'bond',
  'linux-bridge',
  'ovs-bridge',
  'ovs-interface',
  'veth',
  'vlan',
  'vxlan',
  'geneve',
  'dummy',
  'mac-vlan',
  'macvlan',
  'mac-vtap',
  'tun',
  'tap',
  'vrf',
  'ipsec',
  'infiniband',
  'wifi',
]);

const EXCLUDED_NAME =
  /^(lo|veth|cali|flannel|cni|docker|tun|tap|geneve|ovn-|br-|vxlan|dummy|kube-|lxc|nodelocaldns|virbr)/i;

const LINUX_IFACE_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,14}$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * Mode of a new bond. active-backup works with any switch; 802.3ad needs LACP
 * configured on the switch ports and cuts the node off on switches without it.
 */
export const DEFAULT_BOND_MODE: BondMode = 'active-backup';

export const BOND_MODES: BondModeInfo[] = [
  { value: 'active-backup', label: 'Active-Backup', category: 'linux' },
  { value: '802.3ad', label: '802.3ad (LACP)', category: 'linux' },
  {
    value: 'balance-xor',
    label: 'Balance XOR',
    category: 'linux',
    warning: 'Not recommended: may not be supported by all network switches',
  },
  {
    value: 'balance-tlb',
    label: 'Balance TLB',
    category: 'linux',
    warning: 'Not recommended: requires specific NIC driver support',
  },
  {
    value: 'balance-alb',
    label: 'Balance ALB',
    category: 'linux',
    warning:
      'Not recommended: requires specific NIC driver support and may cause issues with some switches',
  },
  {
    value: 'balance-slb',
    label: 'Balance SLB (OVS)',
    category: 'ovs',
    description:
      'Distributes traffic based on source MAC address hash. Periodically rebalances flows for even load distribution across member ports.',
  },
];

export function isOvsBondMode(mode: BondMode): boolean {
  return BOND_MODES.find((m) => m.value === mode)?.category === 'ovs';
}

/** OVS default for `other_config:bond-rebalance-interval` (ms). */
export const OVS_DEFAULT_REBALANCE_INTERVAL_MS = 10000;

/** Bridge prefix for OVS bonds; the bridge is named `br-<bondName>`. */
export const OVS_BRIDGE_PREFIX = 'br-';

export function ovsBridgeName(bondName: string): string {
  return `${OVS_BRIDGE_PREFIX}${bondName.trim()}`;
}

/** An OVS bond: a port with link-aggregation on an ovs-bridge. */
export type OvsBondRef = {
  name: string;
  bridge: string;
  ports: string[];
  /** State of the owning ovs-bridge. */
  state: string;
};

export function ovsBondsInInterfaces(
  ifaces: Array<NmstateInterfaceStatus | NncpDesiredInterface>,
): OvsBondRef[] {
  const out: OvsBondRef[] = [];
  for (const iface of ifaces) {
    if ((iface.type || '').toLowerCase() !== 'ovs-bridge' || !iface.name) continue;
    for (const port of iface.bridge?.port || []) {
      if (!port || typeof port === 'string' || !port.name || !port['link-aggregation']) continue;
      out.push({
        name: port.name,
        bridge: iface.name,
        ports: lagPortNames(port['link-aggregation'].port),
        state: (iface.state || '').toLowerCase(),
      });
    }
  }
  return out;
}

export function formatSpeed(mbps?: number): string {
  if (mbps === undefined || mbps <= 0) return '—';
  if (mbps >= 1000) return `${mbps / 1000} Gbps`;
  return `${mbps} Mbps`;
}

export function getK8sErrorMessage(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  const obj = err as {
    message?: string;
    json?: { message?: string; code?: number };
    status?: number;
  };
  return obj.json?.message || obj.message || String(err);
}

export function getK8sErrorCode(err: unknown): number | undefined {
  const obj = err as { json?: { code?: number }; status?: number; code?: number };
  return obj.json?.code ?? obj.status ?? obj.code;
}

/** The resource's CRD is not installed (the console SDK says "Model does not exist"). */
export function isMissingCrdError(err: unknown): boolean {
  const code = getK8sErrorCode(err);
  if (code === 404) return true;
  const msg = getK8sErrorMessage(err).toLowerCase();
  return (
    msg.includes('could not find the requested resource') ||
    msg.includes('no matches for kind') ||
    msg.includes('model does not exist') ||
    (msg.includes('nodenetworkstate') && msg.includes('not found'))
  );
}

/**
 * The console has no model for the kind: its CRD is missing, or it was just
 * installed and the console has not registered it yet.
 */
export function isModelMissingError(err: unknown): boolean {
  return getK8sErrorMessage(err).toLowerCase().includes('model does not exist');
}

/**
 * NMState status for the page. 'absent' shows the install screen; 'reload'
 * means the CRD exists but the console has no model for it yet (NMState was
 * just installed), so "Model does not exist" must not offer the install again.
 * `crdMissing`/`crdPresent` come from the NodeNetworkState CRD lookup (both
 * false while it loads or cannot be read).
 */
export function nmstateStatus(
  nnsError: unknown,
  crdMissing: boolean,
  crdPresent: boolean,
): 'absent' | 'reload' | 'ok' {
  if (crdMissing) return 'absent';
  if (nnsError && isModelMissingError(nnsError)) return crdPresent ? 'reload' : 'absent';
  if (nnsError && isMissingCrdError(nnsError)) return 'absent';
  return 'ok';
}

export function isForbiddenError(err: unknown): boolean {
  const code = getK8sErrorCode(err);
  if (code === 403) return true;
  const msg = getK8sErrorMessage(err).toLowerCase();
  return msg.includes('forbidden') || msg.includes('cannot list resource');
}

export function nodeRoleFromLabels(labels?: Record<string, string>): NodeRole {
  if (!labels) return 'other';
  if (
    'node-role.kubernetes.io/control-plane' in labels ||
    'node-role.kubernetes.io/master' in labels
  ) {
    return 'control-plane';
  }
  if ('node-role.kubernetes.io/worker' in labels) return 'worker';
  return 'other';
}

export function isPhysicalEthernet(iface: NmstateInterfaceStatus): boolean {
  const name = iface.name || '';
  if (!name || EXCLUDED_NAME.test(name)) return false;
  // NetworkManager-unmanaged interfaces (state "ignore"), e.g. the host side of
  // pod veths, are reported as ethernet; they made pools look mixed.
  if ((iface.state || '').toLowerCase() === 'ignore') return false;
  const type = (iface.type || '').toLowerCase();
  if (EXCLUDED_TYPES.has(type)) return false;
  if (type && type !== 'ethernet') return false;
  return true;
}

export function physicalNicsFromNns(
  nnsList: NodeNetworkStateKind[],
  nodes: NodeKindLite[],
): PhysicalNic[] {
  const nodeByName = new Map(nodes.map((n) => [n.metadata.name, n]));
  const nics: PhysicalNic[] = [];

  for (const nns of nnsList) {
    const nodeName = nns.metadata.name;
    const node = nodeByName.get(nodeName);
    const role = nodeRoleFromLabels(node?.metadata.labels || nns.metadata.labels);
    const interfaces = nns.status?.currentState?.interfaces || [];

    for (const iface of interfaces) {
      if (!isPhysicalEthernet(iface) || !iface.name) continue;
      const speed = iface.ethernet?.speed;
      nics.push({
        id: `${nodeName}/${iface.name}`,
        nodeName,
        nodeRole: role,
        name: iface.name,
        macAddress: iface['mac-address'] || '—',
        state: iface.state || 'unknown',
        speedMbps: typeof speed === 'number' && speed > 0 ? speed : undefined,
        mtu: iface.mtu,
        controller: iface.controller,
      });
    }
  }

  nics.sort((a, b) => {
    const nodeCmp = a.nodeName.localeCompare(b.nodeName);
    if (nodeCmp !== 0) return nodeCmp;
    return a.name.localeCompare(b.name);
  });

  return nics;
}

export function validateBondName(name: string, mode?: BondMode): PlanMessage | undefined {
  const trimmed = name.trim();
  if (!trimmed) return { key: 'Bond name is required' };
  if (trimmed.length > 15) return { key: 'Bond name must be 15 characters or fewer' };
  const maxOvs = 15 - OVS_BRIDGE_PREFIX.length;
  if (mode && isOvsBondMode(mode) && trimmed.length > maxOvs) {
    return {
      key: 'OVS bond name must be {{max}} characters or fewer so bridge {{bridge}} fits in 15',
      values: { max: String(maxOvs), bridge: ovsBridgeName(trimmed) },
    };
  }
  if (!LINUX_IFACE_NAME.test(trimmed)) {
    return {
      key: 'Bond name must start with a letter and use only letters, digits, underscore, or hyphen',
    };
  }
  if (isReservedInterfaceName(trimmed)) {
    return {
      key: 'Bond name {{name}} is reserved for OpenShift networking',
      values: { name: trimmed },
    };
  }
  if (mode && isOvsBondMode(mode) && isReservedInterfaceName(ovsBridgeName(trimmed))) {
    return {
      key: 'OVS bridge {{bridge}} (derived from the bond name) is reserved for OpenShift networking',
      values: { bridge: ovsBridgeName(trimmed) },
    };
  }
  return undefined;
}

export function validateIpv4(ipv4: BondIpv4Config): PlanMessage | undefined {
  if (ipv4.mode !== 'static') return undefined;
  if (!ipv4.address || !IPV4.test(ipv4.address.trim())) {
    return { key: 'Enter a valid IPv4 address' };
  }
  const prefix = ipv4.prefixLength ?? 24;
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > 32) {
    return { key: 'Prefix length must be an integer from 1 to 32' };
  }
  if (ipv4.gateway && !IPV4.test(ipv4.gateway.trim())) {
    return { key: 'Enter a valid gateway IPv4 address, or leave it empty' };
  }
  return undefined;
}

export function validateRebalanceInterval(interval: string): PlanMessage | undefined {
  const trimmed = interval.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { key: 'Rebalance interval must be a non-negative integer (0 disables rebalancing)' };
  }
  return undefined;
}

export function validateMiimon(miimon: string): PlanMessage | undefined {
  const n = parseInt(miimon, 10);
  if (!Number.isInteger(n) || n < 0) return { key: 'miimon must be a non-negative integer' };
  return undefined;
}

export function fingerprintNicNames(names: string[]): string {
  return Array.from(new Set(names.filter(Boolean)))
    .sort()
    .join(',');
}

function nicsForNode(allNics: PhysicalNic[], nodeName: string): PhysicalNic[] {
  return allNics.filter((n) => n.nodeName === nodeName);
}

export function nodeMatchesSelector(
  labels: Record<string, string> | undefined,
  selector?: LabelSelector,
): boolean {
  if (!selector) return false;
  const nodeLabels = labels || {};
  const matchLabels = selector.matchLabels || {};
  const exprs = selector.matchExpressions || [];
  if (Object.keys(matchLabels).length === 0 && exprs.length === 0) return false;

  for (const [key, value] of Object.entries(matchLabels)) {
    if (nodeLabels[key] !== value) return false;
  }

  for (const expr of exprs) {
    const present = Object.prototype.hasOwnProperty.call(nodeLabels, expr.key);
    const val = nodeLabels[expr.key];
    const values = expr.values || [];
    switch (expr.operator) {
      case 'In':
        if (!present || !values.includes(val)) return false;
        break;
      case 'NotIn':
        if (present && values.includes(val)) return false;
        break;
      case 'Exists':
        if (!present) return false;
        break;
      case 'DoesNotExist':
        if (present) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

export function nodeMatchesNncpSelector(
  labels: Record<string, string> | undefined,
  nodeSelector?: Record<string, string>,
): boolean {
  if (!nodeSelector || Object.keys(nodeSelector).length === 0) return true;
  return nodeMatchesSelector(labels, { matchLabels: nodeSelector });
}

export function nodesForMcp(mcp: MachineConfigPoolKind, nodes: NodeKindLite[]): NodeKindLite[] {
  return nodes.filter((n) => nodeMatchesSelector(n.metadata.labels, mcp.spec?.nodeSelector));
}

function mcpSortKey(name: string): string {
  if (name === 'master') return '0-master';
  if (name === 'worker') return '1-worker';
  return `2-${name}`;
}

export function buildMcpNicGroups(
  mcps: MachineConfigPoolKind[],
  nodes: NodeKindLite[],
  allNics: PhysicalNic[],
  nnsNames: Set<string>,
): McpNicGroup[] {
  const groups = mcps.map((mcp) => {
    const mcpName = mcp.metadata.name;
    const matchLabels = mcp.spec?.nodeSelector?.matchLabels || {};
    const members = nodesForMcp(mcp, nodes);
    const nodeNames = members.map((n) => n.metadata.name).sort();
    const missingNns = nodeNames.filter((name) => !nnsNames.has(name));
    const fps = new Set<string>();
    let noPhysicalNics = nodeNames.length > 0 && missingNns.length === 0;

    for (const name of nodeNames) {
      if (!nnsNames.has(name)) continue;
      const names = nicsForNode(allNics, name).map((n) => n.name);
      const fp = fingerprintNicNames(names);
      fps.add(fp);
      if (fp) noPhysicalNics = false;
    }

    const identical =
      nodeNames.length > 0 && missingNns.length === 0 && fps.size === 1 && !fps.has('');
    const fingerprint = identical ? Array.from(fps)[0] : '';
    const mixed =
      nodeNames.length > 0 && missingNns.length === 0 && (fps.size > 1 || fps.has(''));

    return {
      mcpName,
      nodeSelector: { ...matchLabels },
      nodeNames,
      fingerprint,
      identical,
      mixed,
      missingNns,
      noPhysicalNics,
      selectorHasExpressions: (mcp.spec?.nodeSelector?.matchExpressions || []).length > 0,
    };
  });

  groups.sort((a, b) => mcpSortKey(a.mcpName).localeCompare(mcpSortKey(b.mcpName)));
  return groups;
}

export function uniqueNodeNames(groups: McpNicGroup[]): string[] {
  return Array.from(new Set(groups.flatMap((g) => g.nodeNames))).sort();
}

function sameNodeSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const as = [...a].sort();
  const bs = [...b].sort();
  return as.every((v, i) => v === bs[i]);
}

function pairwiseDisjoint(sets: string[][]): boolean {
  const seen = new Set<string>();
  for (const s of sets) {
    for (const n of s) {
      if (seen.has(n)) return false;
      seen.add(n);
    }
  }
  return true;
}

export function canSelectMcpWith(selected: McpNicGroup[], candidate: McpNicGroup): boolean {
  if (!candidate.identical) return false;
  if (selected.length === 0) return true;
  return selected.every((g) => g.identical && g.fingerprint === candidate.fingerprint);
}

export function isControlPlaneMcp(group: McpNicGroup): boolean {
  if (group.mcpName === 'master') return true;
  const keys = Object.keys(group.nodeSelector);
  return (
    keys.includes('node-role.kubernetes.io/master') ||
    keys.includes('node-role.kubernetes.io/control-plane')
  );
}

export function layoutNicsForNodes(
  allNics: PhysicalNic[],
  nodeNames: string[],
  nicNames: string[],
): LayoutNic[] {
  const target = new Set(nodeNames);
  const ordered = [...nicNames].sort();
  return ordered.map((name) => {
    const rows = allNics.filter((n) => n.name === name && target.has(n.nodeName));
    const speeds = Array.from(
      new Set(
        rows.map((n) => n.speedMbps).filter((s): s is number => typeof s === 'number' && s > 0),
      ),
    );
    const states = Array.from(new Set(rows.map((n) => n.state || 'unknown')));
    const enslaved = rows.filter((n) => n.controller);
    const controllers = Array.from(
      new Set(enslaved.map((n) => n.controller).filter((c): c is string => Boolean(c))),
    );
    return {
      name,
      speedMbps: speeds.length === 1 ? speeds[0] : undefined,
      speedMixed: speeds.length > 1,
      state: states.length === 1 ? states[0] : 'mixed',
      stateMixed: states.length > 1,
      enslavedControllers: controllers,
      enslavedNodeCount: enslaved.length,
      targetNodeCount: nodeNames.length,
    };
  });
}

export function nnsInterfaces(nns: NodeNetworkStateKind): NmstateInterfaceStatus[] {
  return nns.status?.currentState?.interfaces || [];
}

type NicBlockReason = 'br-ex' | 'controller' | 'primary-route';

/** Most serious first. */
const NIC_BLOCK_ORDER: NicBlockReason[] = ['br-ex', 'controller', 'primary-route'];

type NicHit = { node: string; controller?: string; vlans?: string[]; nads?: string[] };

const nodeList = (hits: NicHit[]) => Array.from(new Set(hits.map((h) => h.node))).sort().join(', ');

/**
 * What stops or warns about putting each NIC into a new bond, over the nodes.
 *
 * Blocked (taking the NIC into a bond can cut the node off): on any node the
 * NIC is part of br-ex (the cluster default network), is already a port of
 * another bond or bridge (an OVS bond member counts even without a
 * `controller`), or holds the node's lowest-metric default route.
 *
 * Warned (only when not blocked): the NIC has an IP address (link-local
 * ignored) or a secondary default route, typically a DHCP lease on a spare
 * NIC, which is lost on bonding; VLAN interfaces are built on the NIC; NADs
 * attach pods to the NIC or one of its VLANs.
 *
 * NICs that are free on every node are in neither map. Each node is read once.
 */
export function nicChecks(
  nnsList: NodeNetworkStateKind[],
  nodeNames: string[],
  nicNames: string[],
  nads: NadLite[] = [],
): { blocks: Map<string, PlanMessage>; warnings: Map<string, PlanMessage[]> } {
  const want = new Set(nodeNames);
  type Reason = NicBlockReason | 'address-or-route' | 'shared';
  const perNic = new Map<string, Map<Reason, NicHit[]>>();
  const add = (nic: string, reason: Reason, hit: NicHit) => {
    const byReason = perNic.get(nic) || new Map<Reason, NicHit[]>();
    byReason.set(reason, [...(byReason.get(reason) || []), hit]);
    perNic.set(nic, byReason);
  };

  const nadsByHost = nadsByHostInterface(nads);
  for (const nns of nnsList) {
    const node = nns.metadata.name;
    if (!want.has(node)) continue;
    const facts = nodeNetFacts(nns);
    // Without br-ex the chain is only the default-route interfaces: primaryRoutes blocks the real primary.
    const chain = facts.hasBrEx ? facts.brExChain : new Set<string>();
    const ifaces = interfacesOf(nns);
    const defaultHops = defaultRouteInterfaces(nns);
    for (const nic of nicNames) {
      const own = ifaces.filter((iface) => iface.name === nic);
      if (chain.has(nic)) add(nic, 'br-ex', { node });
      const controller = own.find((iface) => iface.controller)?.controller || facts.ovsBondOf.get(nic);
      if (controller) add(nic, 'controller', { node, controller });
      if (facts.primaryRoutes.has(nic)) add(nic, 'primary-route', { node });
      if (defaultHops.has(nic) || own.some((iface) => configuredAddresses(iface).length > 0)) {
        add(nic, 'address-or-route', { node });
      }
      const shared = nicSharedUse(nns, nic, nadsByHost);
      if (shared.vlanChildren.length || shared.nads.length) {
        add(nic, 'shared', { node, vlans: shared.vlanChildren, nads: shared.nads });
      }
    }
  }

  const blocks = new Map<string, PlanMessage>();
  const warnings = new Map<string, PlanMessage[]>();
  for (const nic of nicNames) {
    const byReason = perNic.get(nic);
    if (!byReason) continue;
    const reason = NIC_BLOCK_ORDER.find((r) => byReason.has(r));
    if (reason) {
      const hits = byReason.get(reason)!;
      const nodes = nodeList(hits);
      if (reason === 'br-ex') {
        blocks.set(nic, {
          key: 'Cannot bond {{nic}}: it carries br-ex (cluster default network) on {{nodes}}.',
          values: { nic, nodes },
        });
      } else if (reason === 'controller') {
        const controller = Array.from(new Set(hits.map((h) => h.controller || ''))).sort().join(', ');
        blocks.set(nic, {
          key: 'Cannot bond {{nic}}: it is already a port of {{controller}} on {{nodes}}.',
          values: { nic, controller, nodes },
        });
      } else {
        blocks.set(nic, {
          key: 'Cannot bond {{nic}}: it carries the primary default route (lowest metric, not on br-ex) on {{nodes}}.',
          values: { nic, nodes },
        });
      }
      continue;
    }

    const notes: PlanMessage[] = [];
    const addressHits = byReason.get('address-or-route');
    if (addressHits) {
      notes.push({
        key: '{{nic}} has an IP address or a default route on {{nodes}}, usually a DHCP lease from the automatic NetworkManager profile of a spare NIC. Bonding it is normally safe because node API traffic runs over br-ex, but that address goes away once the NIC joins the bond.',
        values: { nic, nodes: nodeList(addressHits) },
      });
    }
    const sharedHits = byReason.get('shared') || [];
    const vlanHits = sharedHits.filter((h) => h.vlans?.length);
    if (vlanHits.length) {
      notes.push({
        key: '{{nic}} carries the VLAN interfaces {{vlans}} on {{nodes}}. VLAN interfaces on a bond member stop working once the NIC joins the bond: recreate them on the bond afterwards, or pick another NIC.',
        values: { nic, vlans: Array.from(new Set(vlanHits.flatMap((h) => h.vlans || []))).sort().join(', '), nodes: nodeList(vlanHits) },
      });
    }
    const nadHits = sharedHits.filter((h) => h.nads?.length);
    if (nadHits.length) {
      notes.push({
        key: 'Pods attached to {{nads}} use {{nic}} or a VLAN interface on it on {{nodes}}, and lose that network once the NIC joins the bond.',
        values: { nic, nads: Array.from(new Set(nadHits.flatMap((h) => h.nads || []))).sort().join(', '), nodes: nodeList(nadHits) },
      });
    }
    if (notes.length) warnings.set(nic, notes);
  }
  return { blocks, warnings };
}

/**
 * Every interface name on each of the nodes, of any type, plus OVS bridge port
 * names (an OVS bond is a bridge port, not an interface). A new bond must not
 * reuse any of them.
 */
export function interfaceNamesOnNodes(
  nnsList: NodeNetworkStateKind[],
  nodeNames: string[],
): Map<string, string[]> {
  const want = new Set(nodeNames);
  const out = new Map<string, string[]>();
  for (const nns of nnsList) {
    if (!want.has(nns.metadata.name)) continue;
    const names = interfaceNames(nns);
    if (names.length) out.set(nns.metadata.name, names);
  }
  return out;
}

function nncpInterfaceNames(nncp: NncpKind): string[] {
  const ifaces = nncp.spec?.desiredState?.interfaces || [];
  const names = ifaces.map((i) => i.name).filter((n): n is string => Boolean(n));
  ovsBondsInInterfaces(ifaces).forEach((b) => names.push(b.name));
  return Array.from(new Set(names));
}

/** Nodes (within nodeNames) whose NodeNetworkState has any interface called `name`. */
function nodesWithInterfaceName(
  nnsList: NodeNetworkStateKind[],
  nodeNames: string[],
  name: string,
): string[] {
  const want = new Set(nodeNames);
  return nnsList
    .filter(
      (nns) =>
        want.has(nns.metadata.name) &&
        (nns.status?.currentState?.interfaces || []).some((iface) => iface.name === name),
    )
    .map((nns) => nns.metadata.name)
    .sort();
}

export function nncpsDefiningNameForNodes(
  nncps: NncpKind[],
  nodes: NodeKindLite[],
  nodeNames: string[],
  interfaceName: string,
): string[] {
  const want = new Set(nodeNames);
  const nodeByName = new Map(nodes.map((n) => [n.metadata.name, n]));
  const hits: string[] = [];
  for (const nncp of nncps) {
    if (!nncpInterfaceNames(nncp).includes(interfaceName)) continue;
    const matches = Array.from(want).some((name) => {
      const node = nodeByName.get(name);
      return node ? nodeMatchesNncpSelector(node.metadata.labels, nncp.spec?.nodeSelector) : false;
    });
    if (matches) hits.push(nncp.metadata.name);
  }
  return hits.sort();
}

/** Interface names in use on the nodes or in policies for them (to suggest a free bond name). */
export function collectUsedBondNames(
  nnsList: NodeNetworkStateKind[],
  nncps: NncpKind[],
  nodes: NodeKindLite[],
  nodeNames: string[],
): Set<string> {
  const used = new Set<string>();
  Array.from(interfaceNamesOnNodes(nnsList, nodeNames).values()).forEach((names) => {
    names.forEach((n) => used.add(n));
  });
  const want = new Set(nodeNames);
  const nodeByName = new Map(nodes.map((n) => [n.metadata.name, n]));
  for (const nncp of nncps) {
    const applies = Array.from(want).some((name) => {
      const node = nodeByName.get(name);
      return node ? nodeMatchesNncpSelector(node.metadata.labels, nncp.spec?.nodeSelector) : false;
    });
    if (applies) nncpInterfaceNames(nncp).forEach((n) => used.add(n));
  }
  return used;
}

export function suggestBondName(used: Set<string>, preferred = 'bond0'): string {
  if (!used.has(preferred)) return preferred;
  for (let i = 1; i < 100; i += 1) {
    const candidate = `bond${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return 'bond99';
}

export type NncpTarget = {
  mcpName?: string;
  nodeSelector: Record<string, string>;
  nodeNames: string[];
};

/**
 * Cover selected MCP node sets exactly once.
 * Compact/SNO (same nodes in master+worker): one covering selector.
 * Disjoint pools (typical HA master vs worker): one NNCP per pool.
 * Partial overlap: per-hostname so the same bond is never applied twice.
 * A pool whose selector has matchExpressions cannot be written as a policy
 * nodeSelector (labels only) without reaching other nodes: per-hostname too.
 */
export function planNncpTargets(groups: McpNicGroup[]): {
  mode: 'mcp' | 'per-node';
  targets: NncpTarget[];
} {
  if (groups.length === 0) return { mode: 'mcp', targets: [] };
  const union = uniqueNodeNames(groups);
  const hasSelector = (g: McpNicGroup) =>
    Object.keys(g.nodeSelector).length > 0 && !g.selectorHasExpressions;
  const covers = groups.filter((g) => sameNodeSet(g.nodeNames, union) && hasSelector(g));
  if (covers.length > 0) {
    const cover =
      covers.find((g) => g.mcpName === 'worker') ||
      covers.find((g) => 'node-role.kubernetes.io/worker' in g.nodeSelector) ||
      [...covers].sort((a, b) => a.mcpName.localeCompare(b.mcpName))[0];
    return {
      mode: 'mcp',
      targets: [
        {
          mcpName: cover.mcpName,
          nodeSelector: cover.nodeSelector,
          nodeNames: union,
        },
      ],
    };
  }
  if (pairwiseDisjoint(groups.map((g) => g.nodeNames)) && groups.every(hasSelector)) {
    return {
      mode: 'mcp',
      targets: groups.map((g) => ({
        mcpName: g.mcpName,
        nodeSelector: g.nodeSelector,
        nodeNames: g.nodeNames,
      })),
    };
  }
  return {
    mode: 'per-node',
    targets: union.map((nodeName) => ({
      nodeSelector: { 'kubernetes.io/hostname': nodeName },
      nodeNames: [nodeName],
    })),
  };
}

/**
 * A warning when only matchExpressions on a selected pool force one policy
 * per node (a policy nodeSelector takes labels only, and the pool's labels
 * alone would reach nodes outside the pool). Same as in oct-network-bridge.
 */
export function matchExpressionsWarning(groups: McpNicGroup[]): PlanMessage | undefined {
  const pools = groups.filter((g) => g.selectorHasExpressions);
  if (pools.length === 0 || planNncpTargets(groups).mode !== 'per-node') return undefined;
  if (planNncpTargets(groups.map((g) => ({ ...g, selectorHasExpressions: false }))).mode !== 'mcp') return undefined;
  return {
    key: 'Pool {{pools}} selects its nodes with matchExpressions, which a policy nodeSelector cannot express, so one policy is created per node. Nodes that join the pool later are not covered.',
    values: { pools: pools.map((g) => g.mcpName).join(', ') },
  };
}

export function sanitizeK8sName(raw: string): string {
  const s = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  // NNCP names double as the nmstate.io/policy label value on enactments (max 63).
  return capPolicyName(s || 'netbond');
}

function ipv4Spec(ipv4: BondIpv4Config): Record<string, unknown> {
  if (ipv4.mode === 'dhcp') {
    return { ...DHCP_IPV4 };
  }
  if (ipv4.mode === 'static') {
    return {
      enabled: true,
      dhcp: false,
      address: [
        {
          ip: ipv4.address!.trim(),
          'prefix-length': ipv4.prefixLength ?? 24,
        },
      ],
    };
  }
  return { enabled: false };
}

export function buildBondDesiredState(opts: {
  bondName: string;
  bondMode: BondMode;
  miimon: string;
  ports: string[];
  ipv4: BondIpv4Config;
  xmitHashPolicy?: XmitHashPolicy;
  /** OVS only: `bond-rebalance-interval` in ms; "0" disables rebalancing. */
  rebalanceInterval?: string;
}): Record<string, unknown> {
  const uniquePorts = Array.from(new Set(opts.ports));
  const ethernetPorts = uniquePorts.map((port) => ({
    name: port,
    type: 'ethernet',
    state: 'up',
  }));

  let interfaces: Record<string, unknown>[];
  /** Interface that carries the IP (and default route). */
  let ipInterface = opts.bondName;

  if (isOvsBondMode(opts.bondMode)) {
    // OVS bond: a port with link-aggregation on bridge br-<bond>. With an IP,
    // an internal ovs-interface named after the bridge carries it (like br-ex).
    const bridge = ovsBridgeName(opts.bondName);
    const withIp = opts.ipv4.mode !== 'none';
    const interval = (opts.rebalanceInterval ?? '').trim() || String(OVS_DEFAULT_REBALANCE_INTERVAL_MS);
    const bridgePorts: Record<string, unknown>[] = [
      {
        name: opts.bondName,
        'link-aggregation': {
          mode: opts.bondMode,
          port: uniquePorts.map((name) => ({ name })),
          'ovs-db': {
            other_config: { 'bond-rebalance-interval': interval },
          },
        },
      },
    ];
    if (withIp) bridgePorts.push({ name: bridge });
    interfaces = [
      {
        name: bridge,
        type: 'ovs-bridge',
        state: 'up',
        ipv4: { enabled: false },
        ipv6: { enabled: false },
        bridge: {
          'allow-extra-patch-ports': true,
          port: bridgePorts,
        },
      },
    ];
    if (withIp) {
      interfaces.push({
        name: bridge,
        type: 'ovs-interface',
        state: 'up',
        ipv4: ipv4Spec(opts.ipv4),
        ipv6: { enabled: false },
      });
      ipInterface = bridge;
    }
    interfaces.push(...ethernetPorts);
  } else {
    const linkAggOptions: Record<string, string> = { miimon: String(opts.miimon) };
    if (
      opts.xmitHashPolicy &&
      xmitHashPoliciesForMode(opts.bondMode).some((p) => p.value === opts.xmitHashPolicy)
    ) {
      linkAggOptions.xmit_hash_policy = opts.xmitHashPolicy;
    }
    interfaces = [
      {
        name: opts.bondName,
        type: 'bond',
        state: 'up',
        ipv4: ipv4Spec(opts.ipv4),
        ipv6: { enabled: false },
        'link-aggregation': {
          mode: opts.bondMode,
          options: linkAggOptions,
          port: uniquePorts,
        },
      },
      ...ethernetPorts,
    ];
  }

  const desired: Record<string, unknown> = { interfaces };

  if (opts.ipv4.mode === 'static' && opts.ipv4.gateway?.trim()) {
    desired.routes = {
      config: [
        {
          destination: '0.0.0.0/0',
          'next-hop-address': opts.ipv4.gateway.trim(),
          'next-hop-interface': ipInterface,
          'table-id': 254,
        },
      ],
    };
  }

  return desired;
}

function buildNncp(opts: {
  name: string;
  nodeSelector: Record<string, string>;
  bondName: string;
  bondMode: BondMode;
  miimon: string;
  ports: string[];
  ipv4: BondIpv4Config;
  xmitHashPolicy?: XmitHashPolicy;
  rebalanceInterval?: string;
}): NncpResource {
  return {
    apiVersion: 'nmstate.io/v1',
    kind: 'NodeNetworkConfigurationPolicy',
    metadata: {
      name: opts.name,
      labels: { ...BOND_NNCP_LABELS },
    },
    spec: {
      nodeSelector: opts.nodeSelector,
      maxUnavailable: NNCP_MAX_UNAVAILABLE,
      desiredState: buildBondDesiredState({
        bondName: opts.bondName,
        bondMode: opts.bondMode,
        miimon: opts.miimon,
        ports: opts.ports,
        ipv4: opts.ipv4,
        xmitHashPolicy: opts.xmitHashPolicy,
        rebalanceInterval: opts.rebalanceInterval,
      }),
    },
  };
}

/**
 * Plan NNCPs from selected MachineConfigPools and shared NIC names.
 * Deduplicates compact clusters where the same node is in master and worker.
 */
export function planMcpNncps(opts: {
  selectedGroups: McpNicGroup[];
  selectedPorts: string[];
  nodes: NodeKindLite[];
  nnsList: NodeNetworkStateKind[];
  nncps: NncpKind[];
  bondName: string;
  bondMode: BondMode;
  miimon: string;
  ipv4: BondIpv4Config;
  xmitHashPolicy?: XmitHashPolicy;
  /** OVS only: `bond-rebalance-interval` in ms; "0" disables rebalancing. */
  rebalanceInterval?: string;
  /** NNCP names created in this browser session — do not treat as a name conflict. */
  ignoreNncpNames?: string[];
  /** Bond interface names created in this browser session — do not treat as a name conflict. */
  ignoreBondNames?: string[];
  /** Pool nodes to target; default all nodes of the selected pools. */
  targetNodeNames?: string[];
  /** Static IPv4: one address per node name (shared prefix length and gateway from `ipv4`). */
  nodeAddresses?: Record<string, string>;
  /** NetworkAttachmentDefinitions in all namespaces (warns about pods on a NIC or its VLANs). */
  nads?: NadLite[];
  /** The cluster's pod, service and OVN-Kubernetes ranges, for static addresses. */
  clusterRanges?: ClusterRanges;
}): NncpPlan {
  const issues: PlanMessage[] = [];
  const warnings: PlanMessage[] = [];
  const poolNodeNames = uniqueNodeNames(opts.selectedGroups);
  const targetNodeNames = opts.targetNodeNames
    ? opts.targetNodeNames.filter((n) => poolNodeNames.includes(n)).sort()
    : poolNodeNames;
  const usedNames = collectUsedBondNames(
    opts.nnsList,
    opts.nncps,
    opts.nodes,
    targetNodeNames,
  );
  const suggestedBondName = suggestBondName(usedNames);
  const empty: NncpPlan = {
    policies: [],
    strategy: 'mcp',
    issues,
    warnings,
    targetNodeNames,
    suggestedBondName,
  };

  const ovs = isOvsBondMode(opts.bondMode);
  const nameIssue = validateBondName(opts.bondName, opts.bondMode);
  if (nameIssue) issues.push(nameIssue);
  if (ovs) {
    const rebalanceIssue = validateRebalanceInterval(opts.rebalanceInterval ?? '');
    if (rebalanceIssue) issues.push(rebalanceIssue);
  } else {
    const miimonIssue = validateMiimon(opts.miimon);
    if (miimonIssue) issues.push(miimonIssue);
  }
  if (opts.ipv4.mode === 'static') {
    const addressCheck = checkNodeAddresses({
      nodeNames: targetNodeNames,
      addresses: opts.nodeAddresses || {},
      prefixLength: opts.ipv4.prefixLength ?? 24,
      gateway: opts.ipv4.gateway,
      nns: opts.nnsList,
      // The address goes on the bond, or on the bridge's internal interface for OVS.
      targetInterface: ovs ? ovsBridgeName(opts.bondName) : opts.bondName.trim(),
      clusterRanges: opts.clusterRanges,
    });
    issues.push(...addressCheck.issues);
    warnings.push(...addressCheck.warnings);
  } else {
    const ipv4Issue = validateIpv4(opts.ipv4);
    if (ipv4Issue) issues.push(ipv4Issue);
  }

  if (opts.selectedGroups.length === 0) {
    issues.push({ key: 'Select at least one MachineConfigPool' });
    return empty;
  }

  if (targetNodeNames.length === 0) {
    issues.push({ key: 'Select at least one node' });
    return empty;
  }

  if (opts.selectedGroups.some((g) => !g.identical)) {
    issues.push({
      key: 'Selected pools must have identical physical NIC names on every node',
    });
    return empty;
  }

  const fingerprints = new Set(opts.selectedGroups.map((g) => g.fingerprint));
  if (fingerprints.size > 1) {
    issues.push({
      key: 'Selected MachineConfigPools have different NIC layouts and cannot be combined',
    });
    return empty;
  }

  const ports = Array.from(new Set(opts.selectedPorts.map((p) => p.trim()).filter(Boolean)));
  if (ports.length < 1) {
    issues.push({ key: 'Select at least one NIC' });
  } else if (ports.length === 1) {
    warnings.push({
      key: 'Bonds typically require 2 or more NICs for redundancy and load balancing. A single-NIC bond provides no failover capability.',
    });
  }
  // The page disables blocked NICs; refuse them here too.
  const nicCheck = nicChecks(opts.nnsList, targetNodeNames, ports, opts.nads);
  issues.push(...Array.from(nicCheck.blocks.values()));
  warnings.push(...Array.from(nicCheck.warnings.values()).flat());

  const bondName = opts.bondName.trim();
  if (bondName && ports.includes(bondName)) {
    issues.push({
      key: 'Bond name {{name}} collides with a selected interface',
      values: { name: bondName },
    });
  }

  const ignoreNncp = new Set(opts.ignoreNncpNames || []);
  const ignoreBond = new Set(opts.ignoreBondNames || []);
  // Any interface with this name (bond, NIC, bridge, VLAN, OVS port...) on a target node.
  const nodesWithBond: string[] = [];
  const existingNames = interfaceNamesOnNodes(opts.nnsList, targetNodeNames);
  Array.from(existingNames.entries()).forEach(([nodeName, names]) => {
    if (names.includes(bondName) && !ignoreBond.has(bondName)) nodesWithBond.push(nodeName);
  });
  const conflictingNncps = bondName
    ? nncpsDefiningNameForNodes(opts.nncps, opts.nodes, targetNodeNames, bondName).filter(
        (name) => !ignoreNncp.has(name),
      )
    : [];

  if (nodesWithBond.length > 0 || conflictingNncps.length > 0) {
    const values: Record<string, string> = {
      name: bondName,
      suggestion: suggestedBondName,
    };
    if (nodesWithBond.length > 0 && conflictingNncps.length > 0) {
      issues.push({
        key: 'Bond name {{name}} already exists on {{nodes}} and is defined by policy {{policies}}. Pick another name, for example {{suggestion}}.',
        values: {
          ...values,
          nodes: nodesWithBond.join(', '),
          policies: conflictingNncps.join(', '),
        },
      });
    } else if (nodesWithBond.length > 0) {
      issues.push({
        key: 'Bond name {{name}} already exists on {{nodes}}. Pick another name, for example {{suggestion}}.',
        values: { ...values, nodes: nodesWithBond.join(', ') },
      });
    } else {
      issues.push({
        key: 'Bond name {{name}} is already defined by policy {{policies}} for these nodes. Pick another name, for example {{suggestion}}.',
        values: { ...values, policies: conflictingNncps.join(', ') },
      });
    }
  }

  const bondNameTaken = nodesWithBond.length > 0 || conflictingNncps.length > 0;
  if (ovs && bondName && !nameIssue && !bondNameTaken && !ignoreBond.has(bondName)) {
    const bridge = ovsBridgeName(bondName);
    const bridgeNodes = nodesWithInterfaceName(opts.nnsList, targetNodeNames, bridge);
    const bridgeNncps = nncpsDefiningNameForNodes(
      opts.nncps,
      opts.nodes,
      targetNodeNames,
      bridge,
    ).filter((name) => !ignoreNncp.has(name));
    if (ports.includes(bridge)) {
      issues.push({
        key: 'Bridge {{bridge}} collides with a selected interface',
        values: { bridge },
      });
    } else if (bridgeNodes.length > 0 || bridgeNncps.length > 0) {
      issues.push({
        key: 'OVS bridge {{bridge}} (derived from the bond name) already exists. Pick another bond name.',
        values: { bridge },
      });
    }
  }

  if (opts.selectedGroups.some(isControlPlaneMcp)) {
    warnings.push({
      key: 'Bonding NICs on control-plane nodes can disrupt cluster networking if you select the primary interface.',
    });
  }

  if (issues.length > 0) {
    return empty;
  }

  const mcpPlan = planNncpTargets(opts.selectedGroups);
  // One policy per node when the user narrowed the pools to some of their
  // nodes, when each node gets its own static address, or when pools overlap.
  const perNode =
    mcpPlan.mode === 'per-node' ||
    opts.ipv4.mode === 'static' ||
    targetNodeNames.length < poolNodeNames.length;
  const mode: 'mcp' | 'per-node' = perNode ? 'per-node' : 'mcp';
  const expressionsWarning = matchExpressionsWarning(opts.selectedGroups);
  if (expressionsWarning) warnings.push(expressionsWarning);
  const selectedMcpSuffix = opts.selectedGroups
    .map((g) => g.mcpName)
    .sort()
    .join('-');

  const targets: { name: string; nodeSelector: Record<string, string>; nodeName?: string }[] = perNode
    ? perNodeTargets(targetNodeNames, bondName, sanitizeK8sName).map((t) => ({
        name: t.policyName,
        nodeSelector: t.nodeSelector,
        nodeName: t.nodeName,
      }))
    : mcpPlan.targets.map((target) => ({
        name:
          mcpPlan.targets.length === 1
            ? sanitizeK8sName(`${bondName}-${selectedMcpSuffix}`)
            : sanitizeK8sName(`${bondName}-${target.mcpName || 'node'}`),
        nodeSelector: target.nodeSelector,
      }));

  const policies = targets.map((target) => {
    const ipv4: BondIpv4Config =
      opts.ipv4.mode === 'static' && target.nodeName
        ? { ...opts.ipv4, address: (opts.nodeAddresses?.[target.nodeName] || '').trim() }
        : opts.ipv4;
    return buildNncp({
      name: target.name,
      nodeSelector: target.nodeSelector,
      bondName,
      bondMode: opts.bondMode,
      miimon: opts.miimon,
      ports,
      ipv4,
      xmitHashPolicy: ovs ? undefined : opts.xmitHashPolicy,
      rebalanceInterval: ovs ? (opts.rebalanceInterval ?? '').trim() : undefined,
    });
  });

  return {
    policies,
    strategy: mode,
    issues,
    warnings,
    targetNodeNames,
    suggestedBondName,
  };
}
