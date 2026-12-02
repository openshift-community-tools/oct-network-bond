/**
 * What a node's network looks like, read from NodeNetworkState: the br-ex
 * uplink chain, the node's primary default routes, bridge and bond ports,
 * what else sits on a NIC, and the interface names OpenShift networking owns.
 *
 * Shared file: the same file is in oct-network-bond and oct-network-bridge
 * (src/utils/node-net.ts). Keep the copies byte-identical; change both
 * together. It has no dependency on either page or tool.
 */

/** Bond member list: Linux bonds list names, OVS bonds `{ name }` objects. */
export type NetLagPorts = Array<string | { name?: string }>;

export type NetBridgePort = {
  name?: string;
  /** Present when this OVS bridge port is a bond. */
  'link-aggregation'?: { port?: NetLagPorts };
};

export type NetAddress = { ip?: string; 'prefix-length'?: number };

/** The parts of a NodeNetworkState interface these helpers read. */
export type NetInterface = {
  name?: string;
  type?: string;
  controller?: string;
  vlan?: { 'base-iface'?: string };
  bridge?: { port?: Array<NetBridgePort | string> };
  'link-aggregation'?: { port?: NetLagPorts };
  ipv4?: { address?: NetAddress[] };
  ipv6?: { address?: NetAddress[] };
};

export type NetRoute = {
  destination?: string;
  'next-hop-interface'?: string;
  'table-id'?: number;
  metric?: number;
};

/** The parts of a NodeNetworkState these helpers read. */
export type NetState = {
  metadata: { name: string };
  status?: {
    currentState?: {
      interfaces?: NetInterface[];
      routes?: { running?: NetRoute[]; config?: NetRoute[] };
    };
  };
};

/** Minimal NetworkAttachmentDefinition shape. */
export type NadLite = {
  metadata: { name: string; namespace?: string };
  spec?: { config?: string };
};

export const BR_EX = 'br-ex';

/** Interface names OpenShift networking (OVN-Kubernetes, OVS) owns on every node. */
const RESERVED_NAMES = new Set(['lo', BR_EX, 'br-int', 'br-local', 'ovs-system']);
const RESERVED_PREFIXES = ['genev_sys_', 'ovn-k8s-'];

export function isReservedInterfaceName(name: string): boolean {
  const trimmed = name.trim();
  return RESERVED_NAMES.has(trimmed) || RESERVED_PREFIXES.some((p) => trimmed.startsWith(p));
}

export function interfacesOf(nns: NetState): NetInterface[] {
  return nns.status?.currentState?.interfaces || [];
}

export function lagPortNames(ports: NetLagPorts | undefined): string[] {
  return (ports || []).map((p) => (typeof p === 'string' ? p : p?.name || '')).filter(Boolean);
}

/** Port names of a Linux or OVS bridge. An OVS bond is one port. */
export function bridgePortNames(iface: NetInterface): string[] {
  const names: string[] = [];
  for (const p of iface.bridge?.port || []) {
    if (typeof p === 'string' && p) names.push(p);
    else if (p && typeof p === 'object' && p.name) names.push(p.name);
  }
  return names;
}

/** Members of a Linux bond, or of every OVS bond port of an OVS bridge. */
export function lagMemberNames(iface: NetInterface): string[] {
  const names = lagPortNames(iface['link-aggregation']?.port);
  for (const p of iface.bridge?.port || []) {
    if (p && typeof p === 'object') names.push(...lagPortNames(p['link-aggregation']?.port));
  }
  return names;
}

/** Members of the node's OVS bonds, mapped to their bond (OVS bridge port) name. */
export function ovsBondMembers(nns: NetState): Map<string, string> {
  const out = new Map<string, string>();
  for (const iface of interfacesOf(nns)) {
    if ((iface.type || '').toLowerCase() !== 'ovs-bridge') continue;
    for (const p of iface.bridge?.port || []) {
      if (!p || typeof p !== 'object' || !p.name) continue;
      for (const member of lagPortNames(p['link-aggregation']?.port)) out.set(member, p.name);
    }
  }
  return out;
}

/**
 * Every interface name on the node, of any type, plus bridge port names (an
 * OVS bond is a bridge port, not an interface). A new interface must not reuse
 * any of them.
 */
export function interfaceNames(nns: NetState): string[] {
  const names = new Set<string>();
  for (const iface of interfacesOf(nns)) {
    if (iface.name) names.add(iface.name);
    bridgePortNames(iface).forEach((p) => names.add(p));
  }
  return Array.from(names);
}

/** IPv4 169.254.0.0/16 or IPv6 fe80::/10: present on idle NICs, not a sign of use. */
export function isLinkLocal(ip: string): boolean {
  const v = ip.trim().toLowerCase();
  return v.startsWith('169.254.') || /^fe[89ab][0-9a-f]:/.test(v);
}

/** IPv4 and IPv6 addresses on an interface, link-local ones left out. */
export function configuredAddresses(iface: NetInterface): string[] {
  return [...(iface.ipv4?.address || []), ...(iface.ipv6?.address || [])]
    .map((a) => a.ip || '')
    .filter((ip) => ip && !isLinkLocal(ip));
}

const DEFAULT_DESTINATIONS = ['0.0.0.0/0', '::/0'];

/**
 * Interfaces of any default route (running or configured, any table), IPv4
 * and IPv6 unless `destinations` narrows it.
 */
export function defaultRouteInterfaces(nns: NetState, destinations: string[] = DEFAULT_DESTINATIONS): Set<string> {
  const routes = nns.status?.currentState?.routes;
  return new Set(
    [...(routes?.running || []), ...(routes?.config || [])]
      .filter((r) => destinations.includes(r.destination || '') && r['next-hop-interface'])
      .map((r) => r['next-hop-interface'] as string),
  );
}

/**
 * Interface names br-ex is built on. Seeds from br-ex when present (also the
 * default-route next hop when that is br-ex, or when br-ex is missing), then
 * walks down: bridge ports, bond members (Linux bonds and OVS bond ports, also
 * when the members report no controller), VLAN base interfaces, and
 * interfaces whose controller is in the chain. Only the seeds climb to their
 * controller, so a bridge that merely shares a NIC with br-ex (for example
 * another bridge on bond0 next to br-ex's bond0.<vlan>) is not part of br-ex.
 */
export function brExUplinkChain(nns: NetState): Set<string> {
  const ifaces = interfacesOf(nns);
  const byName = new Map<string, NetInterface[]>();
  for (const iface of ifaces) {
    if (iface.name) byName.set(iface.name, [...(byName.get(iface.name) || []), iface]);
  }

  const seeds: string[] = [];
  if (byName.has(BR_EX)) seeds.push(BR_EX);
  for (const hop of Array.from(defaultRouteInterfaces(nns, ['0.0.0.0/0']))) {
    if ((hop === BR_EX || !byName.has(BR_EX)) && !seeds.includes(hop)) seeds.push(hop);
  }

  const chain = new Set<string>();
  const queue: Array<{ name: string; seed: boolean }> = seeds.map((name) => ({ name, seed: true }));
  while (queue.length > 0) {
    const { name, seed } = queue.pop() as { name: string; seed: boolean };
    if (!name || chain.has(name)) continue;
    chain.add(name);
    for (const iface of byName.get(name) || []) {
      for (const port of bridgePortNames(iface)) queue.push({ name: port, seed: false });
      for (const member of lagMemberNames(iface)) queue.push({ name: member, seed: false });
      const base = iface.vlan?.['base-iface'];
      if (base) queue.push({ name: base, seed: false });
      if (seed && iface.controller) queue.push({ name: iface.controller, seed: false });
    }
    for (const iface of ifaces) {
      if (iface.controller === name && iface.name) queue.push({ name: iface.name, seed: false });
    }
  }
  return chain;
}

/**
 * Default routes (IPv4 and IPv6) in the main table: the running ones, which
 * carry the kernel metrics, or the configured ones when none is running.
 */
function mainDefaultRoutes(nns: NetState): NetRoute[] {
  const routes = nns.status?.currentState?.routes;
  const isDefault = (r: NetRoute) =>
    DEFAULT_DESTINATIONS.includes(r.destination || '') &&
    Boolean(r['next-hop-interface']) &&
    (!r['table-id'] || r['table-id'] === 254);
  const running = (routes?.running || []).filter(isDefault);
  return running.length > 0 ? running : (routes?.config || []).filter(isDefault);
}

/**
 * Interfaces holding the lowest-metric main-table default route of each IP
 * family: the routes the node really uses. A family whose default route is
 * not on br-ex is skipped when another family's is (e.g. an IPv6 router
 * advertisement on a spare NIC of an IPv4 cluster).
 */
export function primaryDefaultRouteInterfaces(nns: NetState, brExChain: Set<string>): Set<string> {
  const defaults = mainDefaultRoutes(nns);
  const byFamily = DEFAULT_DESTINATIONS.map((d) => defaults.filter((r) => r.destination === d));
  const onBrEx = (list: NetRoute[]) => list.some((r) => brExChain.has(r['next-hop-interface'] as string));
  const anyOnBrEx = byFamily.some(onBrEx);
  const out = new Set<string>();
  for (const list of byFamily) {
    if (list.length === 0 || (anyOnBrEx && !onBrEx(list))) continue;
    const best = Math.min(...list.map((r) => r.metric ?? 0));
    list.filter((r) => (r.metric ?? 0) === best).forEach((r) => out.add(r['next-hop-interface'] as string));
  }
  return out;
}

/** What the port checks need to know about one node; compute it once per node. */
export type NodeNetFacts = {
  /** br-ex is reported on the node. */
  hasBrEx: boolean;
  /** Interfaces br-ex is built on ({@link brExUplinkChain}). */
  brExChain: Set<string>;
  /** Interfaces holding the node's primary default routes ({@link primaryDefaultRouteInterfaces}). */
  primaryRoutes: Set<string>;
  /** OVS bond members, mapped to their bond ({@link ovsBondMembers}). */
  ovsBondOf: Map<string, string>;
};

export function nodeNetFacts(nns: NetState): NodeNetFacts {
  const brExChain = brExUplinkChain(nns);
  return {
    hasBrEx: interfacesOf(nns).some((i) => i.name === BR_EX),
    brExChain,
    primaryRoutes: primaryDefaultRouteInterfaces(nns, brExChain),
    ovsBondOf: ovsBondMembers(nns),
  };
}

/**
 * Host interface a NAD attaches pods to directly (macvlan/ipvlan "master",
 * host-device "device"). Bridge-type NADs attach to a bridge, not a NIC.
 */
export function nadHostInterface(nad: NadLite): string | undefined {
  try {
    const cfg = JSON.parse(nad.spec?.config || '{}') as {
      type?: string;
      master?: string;
      device?: string;
      plugins?: Array<{ type?: string; master?: string; device?: string }>;
    };
    const first = cfg.plugins?.[0] || cfg;
    const type = (first.type || '').toLowerCase();
    if (type === 'macvlan' || type === 'ipvlan') return first.master || undefined;
    if (type === 'host-device') return first.device || undefined;
  } catch {
    /* unparsable config: not a direct user */
  }
  return undefined;
}

/**
 * NADs (namespace/name, sorted) by the host interface their pods sit on
 * directly. Build it once per pass instead of parsing every NAD per NIC.
 */
export function nadsByHostInterface(nads: NadLite[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const nad of nads) {
    const host = nadHostInterface(nad);
    if (host) out.set(host, [...(out.get(host) || []), `${nad.metadata.namespace || ''}/${nad.metadata.name}`]);
  }
  out.forEach((list) => list.sort());
  return out;
}

/** NADs (namespace/name) whose pods sit directly on one of the interfaces. */
export function nadsOnInterfaces(nads: NadLite[], names: Set<string>): string[] {
  return nads
    .filter((nad) => {
      const host = nadHostInterface(nad);
      return Boolean(host) && names.has(host as string);
    })
    .map((nad) => `${nad.metadata.namespace || ''}/${nad.metadata.name}`)
    .sort();
}

/**
 * What else sits on a NIC on one node: the VLAN interfaces built on it
 * (except `ignore`) and the NADs whose pods attach directly to the NIC or to
 * one of those VLANs ({@link nadsByHostInterface}). Re-activating the NIC
 * (adding it to a bond or bridge) takes all of them down.
 */
export function nicSharedUse(
  nns: NetState,
  nic: string,
  nadsByHost: Map<string, string[]>,
  ignore: string[] = [],
): { vlanChildren: string[]; nads: string[] } {
  const vlanChildren = Array.from(
    new Set(
      interfacesOf(nns)
        .filter((i) => i.name && i.vlan?.['base-iface'] === nic && !ignore.includes(i.name))
        .map((i) => i.name as string),
    ),
  ).sort();
  const nads = new Set([nic, ...vlanChildren].flatMap((name) => nadsByHost.get(name) || []));
  return { vlanChildren, nads: Array.from(nads).sort() };
}
