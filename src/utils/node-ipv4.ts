/**
 * Per-node targeting and per-node static IPv4 addresses.
 *
 * A MachineConfigPool selects many nodes, but a static address belongs to one
 * node. When the user narrows the pools to some of their nodes, or assigns
 * static addresses, the tool writes one NodeNetworkConfigurationPolicy per
 * node, pinned with `kubernetes.io/hostname`. This module holds the address
 * arithmetic and the checks; it has no dependency on the page so it is the
 * same file in oct-network-bridge and oct-network-bond.
 */

export type NodeIpv4Message = {
  key: string;
  values?: Record<string, string>;
};

/** Minimal NodeNetworkState shape: interface addresses per node. */
export type NodeIpv4NnsLite = {
  metadata: { name: string };
  status?: {
    currentState?: {
      interfaces?: Array<{
        name?: string;
        ipv4?: { address?: Array<{ ip?: string; 'prefix-length'?: number }> };
      }>;
    };
  };
};

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export const HOSTNAME_LABEL = 'kubernetes.io/hostname';

/**
 * nmstate `ipv4` for DHCP on the new interface. The node keeps its default
 * route and DNS servers on br-ex: a DHCP gateway would add a second default
 * route (traffic meant for br-ex could leave through this interface), and DHCP
 * DNS servers would be added to the node's resolver.
 */
export const DHCP_IPV4 = { enabled: true, dhcp: true, 'auto-gateway': false, 'auto-dns': false };

export function isIpv4(value: string | undefined): boolean {
  return Boolean(value && IPV4.test(value.trim()));
}

/** Unsigned 32-bit value of a dotted IPv4 address, or undefined. */
export function ipv4ToInt(value: string | undefined): number | undefined {
  if (!isIpv4(value)) return undefined;
  return (
    value!
      .trim()
      .split('.')
      .reduce((acc, octet) => acc * 256 + parseInt(octet, 10), 0) >>> 0
  );
}

export function intToIpv4(n: number): string {
  return [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join('.');
}

function maskFor(prefix: number): number {
  return prefix <= 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

/** True when the networks `a/aPrefix` and `b/bPrefix` share any address. */
export function ipv4Overlaps(a: string, aPrefix: number, b: string, bPrefix: number): boolean {
  const x = ipv4ToInt(a);
  const y = ipv4ToInt(b);
  if (x === undefined || y === undefined) return false;
  const mask = maskFor(Math.min(aPrefix, bPrefix));
  return (x & mask) >>> 0 === (y & mask) >>> 0;
}

/** Addresses a host interface must not use. */
const SPECIAL_RANGES: { ip: string; prefix: number; key: string }[] = [
  { ip: '0.0.0.0', prefix: 8, key: '{{address}} ({{node}}) is in 0.0.0.0/8, which hosts cannot use' },
  { ip: '127.0.0.0', prefix: 8, key: '{{address}} ({{node}}) is a loopback address (127.0.0.0/8)' },
  { ip: '169.254.0.0', prefix: 16, key: '{{address}} ({{node}}) is a link-local address (169.254.0.0/16)' },
  { ip: '224.0.0.0', prefix: 4, key: '{{address}} ({{node}}) is a multicast address (224.0.0.0/4)' },
];

/**
 * OVN-Kubernetes internal ranges (defaults): join subnet, transit switch
 * subnet and masquerade subnet. A node subnet overlapping them breaks pod and
 * service traffic.
 */
export const DEFAULT_OVN_INTERNAL_RANGES = ['100.64.0.0/16', '100.88.0.0/16', '169.254.0.0/17'];

/** Cluster address ranges a static node address must stay out of (IPv4 CIDRs). */
export type ClusterRanges = {
  /** OVN-Kubernetes join, transit switch and masquerade subnets. */
  ovnInternal: string[];
  /** Pod network (clusterNetwork). */
  clusterNetwork: string[];
  /** Service network. */
  serviceNetwork: string[];
};

/** Used until (or when) the cluster's network configuration cannot be read. */
export const DEFAULT_CLUSTER_RANGES: ClusterRanges = {
  ovnInternal: DEFAULT_OVN_INTERNAL_RANGES,
  clusterNetwork: [],
  serviceNetwork: [],
};

/** The parts of `networks.operator.openshift.io/cluster` read here. */
export type OperatorNetworkLite = {
  spec?: {
    defaultNetwork?: {
      ovnKubernetesConfig?: {
        v4InternalSubnet?: string;
        ipv4?: { internalJoinSubnet?: string; internalTransitSwitchSubnet?: string };
        gatewayConfig?: { ipv4?: { internalMasqueradeSubnet?: string } };
      };
    };
  };
};

/** The parts of `networks.config.openshift.io/cluster` read here. */
export type ConfigNetworkLite = {
  status?: { clusterNetwork?: Array<{ cidr?: string }>; serviceNetwork?: string[] };
};

/** `a.b.c.d/p` with p from 0 to 32. */
export function isIpv4Cidr(value: string | undefined): boolean {
  const [ip, prefix, extra] = (value || '').trim().split('/');
  return extra === undefined && isIpv4(ip) && /^\d{1,2}$/.test(prefix || '') && Number(prefix) <= 32;
}

/**
 * The cluster's ranges from its network configuration objects (either may be
 * missing or unreadable): OVN-Kubernetes internal subnets fall back to their
 * defaults, pod and service networks to none. IPv6 entries are ignored.
 */
export function clusterRangesFrom(operator?: OperatorNetworkLite, config?: ConfigNetworkLite): ClusterRanges {
  const ovn = operator?.spec?.defaultNetwork?.ovnKubernetesConfig;
  const pick = (value: string | undefined, fallback: string) => (isIpv4Cidr(value) ? value!.trim() : fallback);
  const [join, transit, masquerade] = DEFAULT_OVN_INTERNAL_RANGES;
  return {
    ovnInternal: [
      pick(ovn?.ipv4?.internalJoinSubnet || ovn?.v4InternalSubnet, join),
      pick(ovn?.ipv4?.internalTransitSwitchSubnet, transit),
      pick(ovn?.gatewayConfig?.ipv4?.internalMasqueradeSubnet, masquerade),
    ],
    clusterNetwork: (config?.status?.clusterNetwork || []).map((c) => (c?.cidr || '').trim()).filter(isIpv4Cidr),
    serviceNetwork: (config?.status?.serviceNetwork || []).map((s) => (s || '').trim()).filter(isIpv4Cidr),
  };
}

/** `a.b.c.d/p` network of an address. */
export function ipv4Subnet(address: string, prefix: number): string | undefined {
  const n = ipv4ToInt(address);
  if (n === undefined) return undefined;
  return `${intToIpv4((n & maskFor(prefix)) >>> 0)}/${prefix}`;
}

/** Nodes of the selected pools minus the ones the user left out, sorted. */
export function selectTargetNodes(poolNodeNames: string[], excludedNodeNames: string[]): string[] {
  const excluded = new Set(excludedNodeNames);
  return Array.from(new Set(poolNodeNames))
    .filter((n) => !excluded.has(n))
    .sort();
}

/**
 * Addresses counting up from `first`, one per node in the given order.
 * Stops (leaves the rest empty) instead of wrapping past 255.255.255.255.
 */
export function fillSequentialAddresses(first: string, nodeNames: string[]): Record<string, string> {
  const start = ipv4ToInt(first);
  const out: Record<string, string> = {};
  if (start === undefined) return out;
  nodeNames.forEach((node, i) => {
    if (start + i <= 0xffffffff) out[node] = intToIpv4(start + i);
  });
  return out;
}

/**
 * kubernetes-nmstate labels each enactment with its policy name
 * (`nmstate.io/policy`), and label values are at most 63 characters, so a
 * longer NNCP name never gets enacted. Longer names keep their head and get a
 * short hash of the full name so distinct names stay distinct.
 */
export const NNCP_NAME_MAX = 63;

function shortHash(value: string): string {
  // FNV-1a, 32 bit.
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, '0').slice(-7);
}

/** `name` cut to {@link NNCP_NAME_MAX} characters with a hash suffix when longer. */
export function capPolicyName(name: string): string {
  if (name.length <= NNCP_NAME_MAX) return name;
  const suffix = `-${shortHash(name)}`;
  const head = name.slice(0, NNCP_NAME_MAX - suffix.length).replace(/-+$/, '');
  return `${head}${suffix}`;
}

/** One NNCP per node: hostname selectors, unique policy names of at most 63 characters. */
export function perNodeTargets(
  nodeNames: string[],
  policyBase: string,
  sanitize: (raw: string) => string,
): { nodeName: string; nodeSelector: Record<string, string>; policyName: string }[] {
  const used = new Set<string>();
  return nodeNames.map((nodeName) => {
    const base = capPolicyName(sanitize(`${policyBase}-${nodeName}`));
    let policyName = base;
    // Long FQDNs can collide once sanitized/truncated; keep names unique. The
    // suffix replaces the tail so a length limit in sanitize cannot drop it.
    for (let i = 2; used.has(policyName); i++) {
      const suffix = `-${i}`;
      policyName = `${base.slice(0, Math.max(1, base.length - suffix.length))}${suffix}`;
    }
    used.add(policyName);
    return { nodeName, nodeSelector: { [HOSTNAME_LABEL]: nodeName }, policyName };
  });
}

export type NodeIpv4Check = {
  issues: NodeIpv4Message[];
  warnings: NodeIpv4Message[];
};

/**
 * Checks for static per-node addresses sharing one prefix length and an
 * optional gateway. Issues block Create; warnings do not.
 *
 * `targetInterface` is the interface the addresses go on (the new bridge or
 * bond). An address NodeNetworkState already reports anywhere else, on another
 * node or another interface, blocks Create: taking a node's br-ex address cuts
 * that node off. So do loopback, link-local, multicast and 0.0.0.0/8 addresses,
 * addresses inside the cluster's pod or service network, and subnets
 * overlapping OVN-Kubernetes internal ranges or the node's br-ex network.
 */
export function checkNodeAddresses(opts: {
  nodeNames: string[];
  addresses: Record<string, string>;
  prefixLength: number;
  gateway?: string;
  nns?: NodeIpv4NnsLite[];
  targetInterface?: string;
  /** From {@link clusterRangesFrom}; {@link DEFAULT_CLUSTER_RANGES} when omitted. */
  clusterRanges?: ClusterRanges;
}): NodeIpv4Check {
  const issues: NodeIpv4Message[] = [];
  const warnings: NodeIpv4Message[] = [];
  const prefix = opts.prefixLength;

  if (!Number.isInteger(prefix) || prefix < 1 || prefix > 32) {
    issues.push({ key: 'Prefix length must be an integer from 1 to 32' });
    return { issues, warnings };
  }
  const gateway = opts.gateway?.trim() || '';
  if (gateway && !isIpv4(gateway)) {
    issues.push({ key: 'Enter a valid gateway IPv4 address, or leave it empty' });
    return { issues, warnings };
  }

  const valid: { node: string; ip: string }[] = [];
  for (const node of opts.nodeNames) {
    const ip = (opts.addresses[node] || '').trim();
    if (!isIpv4(ip)) {
      issues.push({ key: 'Enter a valid IPv4 address for {{node}}', values: { node } });
    } else {
      valid.push({ node, ip });
    }
  }

  const byIp = new Map<string, string[]>();
  for (const { node, ip } of valid) byIp.set(ip, [...(byIp.get(ip) || []), node]);
  byIp.forEach((nodes, ip) => {
    if (nodes.length > 1) {
      issues.push({
        key: '{{address}} is assigned to more than one node: {{nodes}}',
        values: { address: ip, nodes: nodes.join(', ') },
      });
    }
  });

  // /31 and /32 have no network or broadcast address.
  if (prefix <= 30) {
    for (const { node, ip } of valid) {
      const n = ipv4ToInt(ip)!;
      const mask = maskFor(prefix);
      if ((n & ~mask) >>> 0 === 0 || (n | ~mask) >>> 0 === n) {
        issues.push({
          key: '{{address}} ({{node}}) is the network or broadcast address of {{subnet}}',
          values: { address: ip, node, subnet: ipv4Subnet(ip, prefix)! },
        });
      }
    }
  }

  if (gateway && prefix === 32) {
    issues.push({
      key: 'A /32 address has no gateway on its subnet. Leave the gateway empty or use a shorter prefix length.',
    });
  } else if (gateway) {
    const gwSubnet = ipv4Subnet(gateway, prefix)!;
    for (const { node, ip } of valid) {
      if (ip === gateway) {
        issues.push({
          key: '{{address}} ({{node}}) is the gateway address',
          values: { address: ip, node },
        });
      } else if (ipv4Subnet(ip, prefix) !== gwSubnet) {
        issues.push({
          key: '{{address}} ({{node}}) is not in the gateway subnet {{subnet}}',
          values: { address: ip, node, subnet: gwSubnet },
        });
      }
    }
  } else if (valid.length > 1) {
    const subnets = Array.from(new Set(valid.map(({ ip }) => ipv4Subnet(ip, prefix)!)));
    if (subnets.length > 1) {
      warnings.push({
        key: 'The node addresses are in different /{{prefix}} subnets: {{subnets}}',
        values: { prefix: String(prefix), subnets: subnets.join(', ') },
      });
    }
  }

  if (gateway) {
    warnings.push({
      key: 'The gateway adds a default route on {{iface}} next to the one on br-ex, the cluster default network. Traffic that should leave through br-ex may leave through this interface instead. Leave the gateway empty unless this network must carry the default route.',
      values: { iface: opts.targetInterface || '?' },
    });
  }

  for (const { node, ip } of valid) {
    const issue = reservedRangeIssue(node, ip, prefix, opts.nns || [], opts.clusterRanges || DEFAULT_CLUSTER_RANGES);
    if (issue) issues.push(issue);
  }

  const nodeOf = new Map(valid.map(({ node, ip }) => [ip, node]));
  for (const use of addressesInUse(opts.nns || [], valid.map(({ ip }) => ip))) {
    const sameSpot = use.node === nodeOf.get(use.address) && use.iface === opts.targetInterface;
    (sameSpot ? warnings : issues).push({
      key: '{{address}} is already configured on {{iface}} on node {{node}}',
      values: use,
    });
  }

  return { issues, warnings };
}

/** True when `ip/prefix` overlaps the CIDR `range`. */
function overlapsCidr(ip: string, prefix: number, range: string): boolean {
  const [rIp, rPrefix] = range.split('/');
  return ipv4Overlaps(ip, prefix, rIp, Number(rPrefix));
}

/**
 * The first reserved range `ip/prefix` hits: special-use addresses, then
 * OVN-Kubernetes internal ranges, then the cluster's pod and service networks
 * (an address inside them takes that part of the network away from OVN), then
 * the node's own br-ex networks (a second route to the machine network takes
 * the node's traffic away from br-ex).
 */
function reservedRangeIssue(
  node: string,
  ip: string,
  prefix: number,
  nns: NodeIpv4NnsLite[],
  ranges: ClusterRanges,
): NodeIpv4Message | undefined {
  const special = SPECIAL_RANGES.find((r) => ipv4Overlaps(ip, 32, r.ip, r.prefix));
  if (special) return { key: special.key, values: { address: ip, node } };
  const subnet = ipv4Subnet(ip, prefix)!;
  const ovn = ranges.ovnInternal.find((r) => overlapsCidr(ip, prefix, r));
  if (ovn) {
    return {
      key: '{{subnet}} ({{node}}) overlaps {{range}}, an OVN-Kubernetes internal range',
      values: { subnet, node, range: ovn },
    };
  }
  const pods = ranges.clusterNetwork.find((r) => overlapsCidr(ip, 32, r));
  if (pods) {
    return {
      key: '{{address}} ({{node}}) is inside {{range}}, the cluster pod network',
      values: { address: ip, node, range: pods },
    };
  }
  const services = ranges.serviceNetwork.find((r) => overlapsCidr(ip, 32, r));
  if (services) {
    return {
      key: '{{address}} ({{node}}) is inside {{range}}, the cluster service network',
      values: { address: ip, node, range: services },
    };
  }
  // NodeNetworkState reports br-ex twice, in no fixed order: the ovs-bridge
  // (no address) and the ovs-interface that holds the node's address.
  const brExAddresses = (nns.find((n) => n.metadata.name === node)?.status?.currentState?.interfaces || [])
    .filter((i) => i.name === 'br-ex')
    .flatMap((i) => i.ipv4?.address || []);
  for (const addr of brExAddresses) {
    const p = addr['prefix-length'];
    if (addr.ip && typeof p === 'number' && ipv4Overlaps(ip, prefix, addr.ip, p)) {
      return {
        key: '{{subnet}} ({{node}}) overlaps {{range}}, the br-ex network of the node',
        values: { subnet, node, range: ipv4Subnet(addr.ip, p)! },
      };
    }
  }
  return undefined;
}

/** Where the given addresses are already configured, from NodeNetworkState. */
export function addressesInUse(
  nns: NodeIpv4NnsLite[],
  addresses: string[],
): { address: string; node: string; iface: string }[] {
  const wanted = new Set(addresses.map((a) => a.trim()));
  const found: { address: string; node: string; iface: string }[] = [];
  for (const item of nns) {
    for (const iface of item.status?.currentState?.interfaces || []) {
      for (const addr of iface.ipv4?.address || []) {
        if (addr.ip && wanted.has(addr.ip)) {
          found.push({ address: addr.ip, node: item.metadata.name, iface: iface.name || '?' });
        }
      }
    }
  }
  return found;
}
