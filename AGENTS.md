# Network Bond — OCT extension

This is a **standalone ConsolePlugin** (`oct-network-bond`). It is **OpenShift Community Tools (OCT)**, a **community project, not officially supported by Red Hat**. Do not describe it as official Red Hat software.

Do not add Community Tools category nav here. Users open this page from the storefront Network hub (**Open** / `/community-tools/network/bond`).

## How this module fits OCT

This repository is an OCT extension. Build and release it as the guide says: **[Building an OCT extension](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md)** (oct-storefront `docs/extension-standard.md`). When this file and the guide disagree, the guide wins; fix this file. The exception: released identifiers (routes, proxy aliases, ports, Service and ServiceAccount names) stay as they are, even where they differ from the guide's conventions.

- **Shape:** plugin-only. The page does its work in the browser with the signed-in user's own permissions (console SDK); no backend, no companions.
- **Catalog entry:** oct-storefront `catalog/tools/oct-network-bond.yaml`. After editing it, run `python3 scripts/gen-catalog.py` there; `catalog/community.yaml` is generated from the tool files and never edited by hand.
- **Current release model: module-owned bundle, since 0.4.1.** Each release publishes a digest-pinned `deploy/bundle.yaml`, rendered from `deploy/install.yaml`, at its `v<x.y.z>` tag, and the catalog rows pin it by `deployURL` and `deploySHA256`. A release needs a catalog pull request but no storefront release ("Releasing" below). The storefront's `catalog/deploy/oct-network-bond.yaml` is frozen at 0.4.0, which the older rows still install from: never regenerate it or bump its image.

## Identifiers

| | Value |
| --- | --- |
| Plugin ID / ConsolePlugin / `package.json` `consolePlugin.name` | **`oct-network-bond`** |
| Image | `quay.io/openshift-community-tools/oct-network-bond:0.4.1-ocp4.22` (`<semver>-ocp<major.minor>`; optional aliases `:0.2.0` / `:4.22`) |
| Git | https://github.com/openshift-community-tools/oct-network-bond |
| i18n | `plugin__oct-network-bond` |

Old ID `community-network-bond` needs a cluster reinstall. Do not `oc apply` unless asked.

Display name is **Network Bond**. No PVC or discovery sidecar.

**Current version:** `0.4.1` (package.json / consolePlugin.version).

**NMState:** the page needs the Kubernetes NMState operator. If the `nodenetworkstates.nmstate.io` CRD is missing, it shows a one-click install (`src/components/NmstateSetup.tsx`, `src/utils/nmstate-install.ts`, kept byte-identical in bond, bridge, vlan and odf-macvlans: it reuses an existing `kubernetes-nmstate-operator` Subscription in any namespace; otherwise it creates a Subscription in `openshift-nmstate` whose catalog source and channel come from the package's PackageManifests in `openshift-marketplace` (listed with a `metadata.name` field selector and filtered by name, `redhat-operators` preferred when several catalogs carry it; `redhat-operators`/`stable` only when there is none). The Subscription's namespace gets an OperatorGroup (and, for a new install, the Namespace) only when it has none (not checked for a reused Subscription whose installed CSV has Succeeded); with more than one it stops at once with a message (TooManyOperatorGroups). Then the `NMState` instance), or **Finish NMState setup** when the operator is there but no NodeNetworkState is reported. The console SDK reports no error for a watch on a missing CRD, so detection is by the CRD itself. A watch error "Model does not exist" means NMState is missing only when the CRD is not known to exist; when the CRD is there, NMState was just installed and the page says to reload the console (`nmstateStatus()`), and the policy-list warning stays hidden.

## OpenShift and extension versions

Two axes in the catalog: git tag **`v1.x.x`** (semver) and optional branch **`ocp-X.Y`** when PatternFly or APIs diverge. Image tags **always** `<semver>-ocp<major.minor>` (e.g. `0.1.2-ocp4.22`). Storefront Add installs the newest stable semver compatible with the cluster; Update is explicit; one ConsolePlugin name runs one version.

- Git: `main` tracks the newest supported minor (currently **4.22**). Optional `ocp-4.22`, `ocp-4.21`. Tags `v1.0.0`, `v1.1.0`.
- Images: `oct-network-bond:0.4.1-ocp4.22` and `:0.4.1-ocp4.21`. **Always publish both** OpenShift minor tags (same digest if bits match). Catalog `versions[].image` must be the combined tag. Never catalog `:0.2.0` or `:4.22` as the install image unless that exact combined tag exists and is public.
- PatternFly 6 on 4.22; do not mix PF majors on one branch.

## What this plugin owns

- Route `/community-tools/network/bond`
- NIC discovery from NodeNetworkState, grouping by MachineConfigPool
- Creating NodeNetworkConfigurationPolicy (implementation detail; UI says Network Bond)
- Removing a bond: apply NNCP `state: absent` first (NMState does **not** drop a live bond when the create-NNCP is deleted). Wait for NNCE/NNCP SuccessfullyConfigured, then delete the policy. **Never** absent the bond (or parent interface) that `br-ex` uses — that is the OVN default network and taking it absent bricks the node. Protection is per apply-set: if any selected MCP/node has br-ex on that bond, Remove is disabled.
- Every policy the tool writes (create, the absent patch, absent-only policies) sets `maxUnavailable: 1` (`NNCP_MAX_UNAVAILABLE`): NMState changes one node at a time.
- Every policy the tool creates carries `BOND_NNCP_LABELS`: `app.kubernetes.io/managed-by: oct-network-bond`, `app.kubernetes.io/name: network-bond` and `communitytools.io/extension: oct-network-bond` (for the storefront's admission policies and uninstall).
- **Shared node-network helpers** (`src/utils/node-net.ts`, byte-identical in `oct-network-bridge`, with its test `src/utils/__tests__/node-net.test.ts`): `brExUplinkChain`, `primaryDefaultRouteInterfaces`, `nodeNetFacts` (per-node chain, primary routes and OVS bond members, computed once per node), `defaultRouteInterfaces` (any default route, both families), `nicSharedUse` (VLAN interfaces and NADs on a NIC, from the `nadsByHostInterface` map built once per pass), `nadHostInterface`, `interfaceNames`, `isReservedInterfaceName`. The br-ex chain walks bridge ports, VLAN bases, `controller` links and bond members (a Linux bond's `link-aggregation.port` and an OVS bridge's `port[].link-aggregation.port`), so br-ex on an OVS bond is found even when the members report no `controller`.
- **NICs that cannot be bonded** (`nicChecks` in `network-bond.ts`), on any target node: a NIC on the `br-ex` uplink chain (only when NodeNetworkState reports br-ex; without it the primary default route check below covers the real primary), a NIC that already has a `controller` or is a member of an OVS bond (port of another bond or bridge), or a NIC that holds the node's lowest-metric default route in the main table (running routes, or the configured ones when no default route is running; the node's primary route is not on br-ex; IP families without a br-ex default route are skipped when another family has one). The page disables those checkboxes and shows the reason; `planMcpNncps` refuses them again. A blocked NIC that is still ticked stays enabled so it can be unticked. Leaving the node out unblocks it.
- **NICs that only get a warning:** a NIC with an IP address (link-local `169.254/16` and `fe80::/10` ignored) or a secondary default route, typically a DHCP lease from NetworkManager's automatic profile on a spare NIC. Bonding it is normally safe (node API traffic runs over br-ex); the address goes away when it joins the bond. Also a NIC that carries VLAN interfaces (they stop working on a bond member) or whose pods attach through macvlan/ipvlan/host-device NADs on the NIC or its VLANs; the warning lists them. Shown under the NIC and in Review.
- **Bond names** (`validateBondName`, `planMcpNncps`): Linux rules (≤15 characters, start with a letter, letters/digits/`_`/`-`), not reserved (`isReservedInterfaceName`: `lo`, `br-ex`, `br-int`, `br-local`, `ovs-system`, `genev_sys_*`, `ovn-k8s-*`; for OVS also the derived `br-<name>`), and not the name of any interface (any type, plus OVS bridge ports) in NodeNetworkState on a target node or in a policy for those nodes.
- **Remove** warns, listing them, about NetworkAttachmentDefinitions whose pods sit directly on the bond, its OVS bridge's internal interface or a VLAN on it (macvlan/ipvlan `master`, host-device `device`; `nadsOnInterfaces`). Policies it sets absent get `BOND_NNCP_LABELS` too (`absentPolicyUpdate`), so policies from older versions carry the extension label.

## Supported bond modes

| Type | Mode | Description | Warnings |
| --- | --- | --- | --- |
| Linux | `active-backup` (1) | Active-backup | Safe default: the mode of a new bond (`DEFAULT_BOND_MODE`); works with any switch |
| Linux | `balance-xor` (2) | XOR | Not recommended; requires a static LAG on the switch (port-channel without LACP); exposes xmit hash policy (incl. `vlan+srcmac`) |
| Linux | `802.3ad` (4) | LACP | Requires LACP on the switch ports (without it the bond loses connectivity); exposes xmit hash policy |
| Linux | `balance-tlb` (5) | Adaptive transmit load balancing | Not recommended |
| Linux | `balance-alb` (6) | Adaptive load balancing | Not recommended |
| OVS | `balance-slb` | OVS source-load balancing on bridge `br-<bond>` | Exposes dynamic rebalancing interval (0 = disabled) |

- **Not-recommended warnings** are shown in the UI for `balance-xor`, `balance-tlb`, and `balance-alb`. The mode dropdown appends ⚠ to those labels and shows PatternFly warning HelperText.
- **Xmit hash policy** (`802.3ad` and `balance-xor`): `layer2`, `layer2+3`, `layer3+4`; `balance-xor` additionally offers `vlan+srcmac`. Allowed policies per mode come from `XMIT_HASH_POLICIES[].modes` (`xmitHashPoliciesForMode`); the FormSelect appears only for modes that have policies, and switching mode resets an unsupported policy to `layer2`.
- **OVS `balance-slb`:** `buildBondDesiredState` emits an `ovs-bridge` `br-<bondName>` (`ovsBridgeName`; bond name capped at 12 so the bridge fits in 15) with `allow-extra-patch-ports: true` and a bond port carrying `link-aggregation.ovs-db.other_config.bond-rebalance-interval` (default `10000`, `"0"` when **Disable dynamic rebalancing** is ticked). IPv4 None/DHCP/static as for Linux bonds; with an IP an internal `ovs-interface` named after the bridge carries it (and the default route). miimon is hidden for OVS. OVS bonds are bridge ports, not top-level interfaces: `bond-remove.ts` uses `BondRef` (`bondRefsInInterfaces`) for both kinds. Removing an OVS bond absents the bridge (plus its internal `ovs-interface`) and restores the NICs. br-ex protection covers the bond **and** its bridge, and other bridge ports (e.g. OVN patch ports) are dependents that block Remove. An absent payload has no bridge ports, so for tool-managed NNCPs an absent `br-<name>` ovs-bridge maps back to bond `<name>`.
- **Single-NIC bond** is allowed but shows a warning ("single-NIC bond provides no redundancy").

## MachineConfigPool targeting

MCPs are watched cluster-wide. `buildMcpNicGroups` fingerprints physical NIC names per pool (identical vs mixed NICs). UI checkboxes only allow combining MCPs with the same NIC fingerprint. `planNncpTargets`: one covering `nodeSelector` for compact/SNO overlap; one NNCP per MCP when disjoint; per-hostname selectors to avoid double-apply when MCPs overlap. An NNCP `nodeSelector` only takes labels, so a pool whose selector has `matchExpressions` (`selectorHasExpressions`) is never targeted by its labels (that would reach nodes outside the pool): it gets per-hostname policies, with a warning when that is the only reason.

**Node targeting and per-node static IPv4** (`src/utils/node-ipv4.ts`, same file in `oct-network-bridge`): the pool card lists the nodes of the selected pools, all ticked; unticked names are kept in `excludedNodeNames` so new pool members start included. `planMcpNncps` takes `targetNodeNames` and `nodeAddresses`; when only some pool nodes are selected, when static IPv4 is chosen, or when pools overlap, it writes one NNCP per node (`perNodeTargets`: `kubernetes.io/hostname` selector, name `<bond>-<node>`, kept unique). Static IPv4 takes one address per node with a shared prefix length and gateway; `checkNodeAddresses` blocks invalid or duplicate addresses, network/broadcast addresses, the gateway itself and addresses outside the gateway's subnet, blocks addresses already present in NodeNetworkState on another node or interface (only a warning when it is already on the target interface, the bond or the OVS bridge's internal interface, of the same node), blocks /32 with a gateway, blocks loopback, link-local, multicast and 0.0.0.0/8 addresses, addresses inside the cluster's pod or service network, and subnets overlapping the OVN-Kubernetes internal ranges or the node's br-ex network (both br-ex entries NodeNetworkState reports, in any order). The page reads those ranges once (`clusterRangesFrom`): the OVN join, transit switch and masquerade subnets from `networks.operator.openshift.io/cluster` (`spec.defaultNetwork.ovnKubernetesConfig`, defaults when unset) and the IPv4 pod and service networks from `networks.config.openshift.io/cluster` status (no pod/service check when unreadable); and warns about addresses spread over different subnets and about any gateway (it competes with br-ex's default route). Because `maxUnavailable` only staggers nodes within one policy, the page creates per-node policies **one at a time**, waiting for each NNCP to apply before the next and stopping at the first failure. Policy names go through `sanitizeK8sName`, capped at 63 characters with a hash suffix (`capPolicyName` / `NNCP_NAME_MAX` in `node-ipv4.ts`), because NMState puts the policy name in the `nmstate.io/policy` label on each enactment. DHCP mode writes `DHCP_IPV4` (`auto-gateway: false`, `auto-dns: false`): the node keeps its default route and DNS on br-ex.

## Navigation (React Router v6 via v5-compat)

Uses `useNavigate` from `react-router-dom-v5-compat` (^6.30.0). Breadcrumb and "Back to Network" navigate to `/community-tools/network`. NNCP deep links use plain `href` to the console k8s resource path, not `useNavigate`. Route registered at `/community-tools/network/bond` via `console-extensions.json`.

## Storefront registration

Catalog pull request against oct-storefront `catalog/tools/oct-network-bond.yaml`, then `python3 scripts/gen-catalog.py` (`source: community`, `category: network`, `spec.git: https://github.com/openshift-community-tools/oct-network-bond`, `spec.versions[]` with `version`, `channel`, `openshift`, combined `image` and `gitRef`). `spec.href` must stay `/community-tools/network/bond` unless `console-extensions.json` changes.

## Add must go Ready

Storefront **Add** can succeed while the plugin never becomes Ready (**Open** 404s). Follow **oct-storefront** `docs/extension-standard.md`: catalog `versions[].image` must be the **combined** tag `<semver>-ocp<major.minor>`, **exist**, and be **public** (no pull secret); do not list `:0.1.2` if only `:4.22` exists; include every required volume/RBAC/Service in the bundle Add applies; confirm the plugin Deployment is Running. This plugin has no PVC or discovery sidecar.

## PatternFly 6

No PatternFly CSS imports. Prefix CSS `netbond-` / existing `network-bond-`.

## No environment-specific hardcoding

Never bake in lab networks, StorageClasses, hostnames, or similar. Bonds, VLANs, and interfaces come from the user’s form and live NMState — not from constants. See the guide's rule ([8.6](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#86-no-environment-hardcoding)).

## Releasing

From 0.4.1 on, Network Bond is a **module-owned release**: this repository publishes its own install bundle, `deploy/bundle.yaml`, at its `v<version>` tag, and the storefront catalog rows point at that commit. **A release needs no storefront release:** no storefront version bump, image or tag, only a catalog pull request with the new rows. The steps follow the guide, [3.7](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#37-release-images-bundle-tag-catalog-pull-request); the storefront side is in its AGENTS.md ("Module-owned bundles").

- **The bundle:** `deploy/bundle.yaml` is generated by the storefront's `scripts/render-module-bundle.sh` from `deploy/install.yaml`. It pins every container image to `tag@sha256` (the lookup is anonymous, so it also proves the images are public). Never edit it by hand: change the manifests and render again at the next release. Between releases it stays at the last release, while `deploy/` on `main` may move ahead.
- **The rows** (one per OpenShift minor) keep the plain combined tag in `image` and add `gitRef: v<version>`, `deployURL` (the raw GitHub URL of `deploy/bundle.yaml` at the 40-hex commit the tag names), `deploySHA256` (the file's sha256) and `minStorefront: "1.7.0"`. Both rows share the bundle, so the `-ocp4.21` and `-ocp4.22` plugin tags must be the same build (the render script refuses otherwise).
- **The storefront's copy is frozen:** its `catalog/deploy/oct-network-bond.yaml` stays at 0.4.0, which the older rows still install from. Never regenerate it or bump its image.
- **A published release never changes:** never move a tag and never change a published row; fix a mistake with a new version.
- **Module CI** (the `module-bundle` job in `.github/workflows/ci.yml`, the storefront's reusable `module-bundle.yml`; the guide's [4.1](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#41-without-a-cluster)): on every pull request it checks `deploy/` against `spec.security` in the storefront's `catalog/tools/oct-network-bond.yaml` and the module rules, so a change beyond the declaration fails here, not in the catalog pull request. If the tool really needs more, widen `spec.security` in a storefront catalog pull request first, then rerun. On a `v*` tag it also checks the release bundle (committed, pinned, public, the tag's version, no drift from its sources) and puts its sha256 and the catalog rows in the job summary. Locally, from a storefront checkout: `yarn check-module --tool oct-network-bond --module <this repository>` (add `--tag v<x.y.z>` with the tag checked out).

**Steps (maintainers):**

1. **Bump** the version: `package.json` in both places, the plugin image in `deploy/install.yaml`, README and this file.
2. **Publish images:** `oct-network-bond:<version>-ocp4.22` and `-ocp4.21` on one digest, public. Never overwrite a published tag.
3. **Render** from a clean checkout (needs git, Python 3 with PyYAML and `skopeo`; no credentials):

   ```bash
   <storefront>/scripts/render-module-bundle.sh --tool oct-network-bond --version <x.y.z> \
     deploy/install.yaml
   ```

   It writes `deploy/bundle.yaml` and prints its sha256. It never builds, pushes, commits or tags.
4. **Commit** `deploy/bundle.yaml` alone, open a pull request and squash-merge it.
5. **Tag** `v<x.y.z>` (annotated) on the squash commit and push the tag. Never create a branch with that name. Module CI runs on the tag and must pass; its summary shows the sha256 and the rows.
6. **Render again** with the same command, with `main` checked out at that commit: it prints the two catalog rows.
7. **Catalog pull request** in the storefront, from the checkout you rendered with: add the rows at the top of `versions` in `catalog/tools/oct-network-bond.yaml` (keep the older rows), run `python3 scripts/gen-catalog.py`, `yarn security-check --strict --local-bundles`, `scripts/validate-catalog.sh` and `yarn verify` (guide, 3.7, step 7). Then a maintainer seeds the public API; clusters on storefront 1.7.0 or later see the release within their one-hour sync.

**Limits of the storefront's apply engine** for anything in the bundle: never change an existing binding's `roleRef` or a Deployment's selector, use only kinds the storefront can apply, and put nothing in a namespace a cluster may lack. On update the bundle wins, except for the guide's preserve list ([section 5](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#5-updating-an-existing-extension)); objects a release drops stay on clusters.

## Verify

```bash
yarn install
yarn verify   # ts-check, check-i18n, check-repo, test (vitest), build (same as CI)
```

Unit tests live in `src/utils/__tests__/` (`yarn test`). Use documentation addresses (192.0.2.0/24, 198.51.100.0/24, 2001:db8::/32) and generic names in fixtures.

`yarn check-i18n --fix` adds missing translation keys. Contributor workflow and the maintainer-only release steps: [CONTRIBUTING.md](CONTRIBUTING.md).
