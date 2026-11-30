import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AggregatedMap } from "aggregated-map";
import {
  string_attribute,
  string_attribute_writable,
  priority_attribute_writable,
  enum_string_attribute_writable,
  architecture_attribute_writable,
  asArray
} from "pacc";
import { cidrAddresses, addresses, addType, assign } from "pmcf";
import {
  networkAddressAttributes,
  networkInterfaces_attribute,
  hosts_attribute,
  extends_attribute,
  weight_attribute_writable,
  locale_attribute,
  SOURCES_THIS_EXTENDS
} from "./common-attributes.mjs";
import { ServiceOwner } from "./service-owner.mjs";
import { addHook } from "./hooks.mjs";
import { domainFromDominName, domainName, writeLines } from "./utils.mjs";
import { generateKnownHosts } from "./host-utils.mjs";
import { DEFAULT_FILENAME_PATTERN } from "./constants.mjs";

export class host extends ServiceOwner {
  static priority = 1.9;
  static attributes = {
    ...networkAddressAttributes,
    networkInterfaces: networkInterfaces_attribute,
    os: {
      ...enum_string_attribute_writable,
      name: "os",
      values: new Set(["osx", "windows", "linux"]),
      sources: SOURCES_THIS_EXTENDS
    },
    id: { ...string_attribute_writable, name: "id" },
    distribution: {
      ...string_attribute_writable,
      name: "distribution",
      sources: SOURCES_THIS_EXTENDS
    },
    deployment: {
      ...enum_string_attribute_writable,
      name: "deployment",
      values: new Set(["production", "development"]),
      sources: SOURCES_THIS_EXTENDS
    },
    priority: priority_attribute_writable,
    weight: weight_attribute_writable,
    serial: {
      ...string_attribute_writable,
      name: "serial",
      sources: SOURCES_THIS_EXTENDS
    },
    vendor: {
      ...string_attribute_writable,
      name: "vendor",
      sources: SOURCES_THIS_EXTENDS
    },
    keymap: {
      ...string_attribute_writable,
      name: "keymap",
      sources: SOURCES_THIS_EXTENDS
    },
    chassis: {
      ...enum_string_attribute_writable,
      name: "chassis",
      values: new Set([
        "phone",
        "tablet",
        "router",
        "gateway",
        "desktop",
        "notebook",
        "server",
        "monitor",
        "camera",
        "inverter",
        "battery",
        "virtual",
        "dehumidifier"
      ]),
      sources: SOURCES_THIS_EXTENDS
    },
    architecture: {
      ...architecture_attribute_writable,
      sources: SOURCES_THIS_EXTENDS
    },
    locale: locale_attribute,
    extends: {
      ...extends_attribute,
      type: host
    },
    model: { ...string_attribute, name: "model" },
    dhcpUniqueIdentifier: {
      ...string_attribute_writable,
      name: "dhcpUniqueIdentifier",
      sources: SOURCES_THIS_EXTENDS
    }
  };

  static {
    addType(this);
  }

  _networkInterfaces = new Map();

  get isHost() {
    return true;
  }

  get isTemplate() {
    return this.isModel || super.isTemplate;
  }

  get isModel() {
    return this._vendor || this._chassis ? true : false;
  }

  get model() {
    for (const node of this.walkDirections(["this", "extends"])) {
      if (node.isModel) {
        return node;
      }
    }
  }

  get modelName() {
    return this.model?.hostName;
  }

  get hostName() {
    const parts = this.name.split(/\//);
    return parts[parts.length - 1].toLowerCase();
  }

  isMember(host) {
    return this === host;
  }

  get services() {
    return new AggregatedMap([
      this._services,
      ...[...this.networkInterfaces.values()]
        .filter(ni => ni._services.size > 0)
        .map(ni => ni._services)
    ]);
  }

  get descendantServices() {
    return new AggregatedMap([
      ...[...this.networkInterfaces.values()]
        .filter(ni => ni._services.size > 0)
        .map(ni => ni._services)
    ]);
  }

  get foreignDomainNames() {
    return [...this.aliases].filter(n => n.split(".").length > 1);
  }

  get foreignDomains() {
    return new Set(
      [...this.aliases]
        .map(n => domainFromDominName(n, this.domain))
        .filter(domain => domain !== undefined)
    );
  }

  get domains() {
    return this.foreignDomains.union(this.localDomains);
  }

  get directDomainNames() {
    return new Set(
      [this.hostName, ...this.aliases].map(n => domainName(n, this.domain))
    );
  }

  /**
   * @return {Set<string>}
   */
  get domainNames() {
    return new Set(
      [
        ...[...this.networkInterfaces.values()].reduce(
          (all, networkInterface) => all.union(networkInterface.domainNames),
          this.directDomainNames
        )
      ].map(n => domainName(n, this.domain))
    );
  }

  get domainName() {
    return domainName(this.hostName, this.domain);
  }

  *domainNamesIn(domain) {
    for (const domainName of this.domainNames) {
      if (domain === domainFromDominName(domainName)) {
        yield domainName;
      }
    }
  }

  get clusters() {
    const clusters = new Set();

    for (const ni of this.networkInterfaces.values()) {
      if (ni.cluster) {
        clusters.add(ni.cluster);
      }
    }

    return clusters;
  }

  get host() {
    return this;
  }

  get hosts() {
    return [this];
  }

  get network() {
    for (const ni of this.networkInterfaces.values()) {
      if (ni._network) {
        return ni._network;
      }
    }

    return super.network;
  }

  get networks() {
    return new Set(
      [...this.networkInterfaces.values()]
        .filter(ni => ni._network)
        .map(ni => ni._network)
    );
  }

  get networkInterfaces() {
    return this._networkInterfaces;
  }

  set networkInterfaces(networkInterface) {
    this._networkInterfaces.set(networkInterface.name, networkInterface);

    if (!this.isTemplate && networkInterface.network) {
      assign(hosts_attribute, networkInterface.network, this);
    }
  }

  *networkAddresses(filter) {
    for (const networkInterface of this.networkInterfaces.values()) {
      yield* networkInterface.networkAddresses(filter);
    }
  }

  get address() {
    return this.addresses[0];
  }

  get addresses() {
    return addresses(this.networkAddresses());
  }

  get cidrAddresses() {
    return cidrAddresses(this.networkAddresses());
  }

  get subnets() {
    return new AggregatedMap(
      [...this.networkInterfaces.values()].map(ni => ni.subnets)
    );
  }

  async publicKey(type = "ed25519") {
    return readFile(
      join(this.directory, "content", "etc", "ssh", `ssh_host_${type}_key.pub`),
      "utf8"
    );
  }

  async *preparePackages(dir) {
    const packageData = await this.preparePackage({
      dir,
      pattern: [...DEFAULT_FILENAME_PATTERN, "**/.ssh/*"]
    });

    for (const ni of this.networkInterfaces.values()) {
      await ni.systemdDefinitions(dir, packageData);
    }

    await generateKnownHosts(
      this.owner.hosts.values(),
      join(dir, "root", ".ssh")
    );

    for (const [name, service] of this.services) {
      if (service.systemdConfigs) {
        for (const { serviceName, configFileName, content } of asArray(
          service.expand(service.systemdConfigs(this.name))
        )) {
          await writeLines(dir, configFileName, content);

          addHook(
            packageData,
            "post_install",
            `systemctl enable ${serviceName}`
          );
        }
      }
    }

    yield packageData;
  }
}
