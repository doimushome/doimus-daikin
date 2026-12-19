const http = require("http");
const os = require("os");

let savedApi = null;
let log = null;
let pollTimer = null;
let pollInFlight = false;
const DAIMODE = { FAN: 1, HEAT: 2, COOL: 3, AUTO: 6, DRY: 7 };

function httpRequest(base, path, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(base + path);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        timeout: 5000,
        // The adapter closes the connection after every response and refuses
        // (or resets) what it thinks is a reused one, so each request gets its
        // own socket instead of coming from the agent's keep-alive pool.
        agent: false,
        headers: {
          "X-Requested-With": "Doimus",
          // The only request with a body is the form-encoded control one.
          ...(body !== null ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          // An adapter that does not serve the control API answers 404 with an
          // HTML error page; parsing that as key=value state registers a
          // device with invented values.
          if (res.statusCode >= 400) reject(new Error(`HTTP ${res.statusCode}`));
          else resolve(data);
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });
    if (body) req.write(body);
    req.end();
  });
}

// Daikin answers with comma-separated key=value pairs ("ret=OK,pow=0,mode=3"),
// not with a query string, so URLSearchParams (which splits on "&") would
// collapse the whole response into a single key.
function parseFields(body) {
  const out = {};
  for (const pair of String(body).trim().split(",")) {
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

async function getControlInfo(base) {
  const res = await httpRequest(base, "/aircon/get_control_info");
  return parseFields(res);
}

async function getSensorInfo(base) {
  const res = await httpRequest(base, "/aircon/get_sensor_info");
  return parseFields(res);
}

async function setControlInfo(base, params) {
  const q = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
  ).toString();
  const res = await httpRequest(base, "/aircon/set_control_info", "POST", q);
  // The unit answers ret=PARAM NG for a rejected value; without this check a
  // failed command looks like a successful one.
  const ret = parseFields(res).ret;
  if (ret && ret !== "OK") throw new Error(`Daikin rejected the command: ${ret}`);
}

// Declarative UI descriptor — rendered generically by the mobile app.
// Surfaces the AC's real modes (Fan/Heat/Cool/Auto/Dry) which the built-in
// climate hero can't reach.
const DESCRIPTOR = {
  sections: [
    {
      title: "Air conditioner",
      rows: [
        { type: "toggle", key: "on", label: "On/Off" },
        {
          type: "segment",
          key: "mode",
          label: "Mode",
          options: [
            { value: DAIMODE.FAN, label: "Fan" },
            { value: DAIMODE.HEAT, label: "Heat" },
            { value: DAIMODE.COOL, label: "Cool" },
            { value: DAIMODE.AUTO, label: "Auto" },
            { value: DAIMODE.DRY, label: "Dry" },
          ],
        },
        {
          type: "stepper",
          key: "target_temp",
          label: "Target temperature",
          min: 16,
          max: 32,
          step: 1,
          unit: "celsius",
        },
        { type: "value", key: "temperature", label: "Room temperature", unit: "celsius" },
      ],
    },
  ],
};

// Test action: connect with the config the plugin currently holds.
async function testConfig() {
  const config = savedApi && typeof savedApi.getConfig === "function" ? savedApi.getConfig() || {} : {};
  const ip = config.ip;
  if (!ip) return { ok: false, message: "Daikin IP address is not set." };
  const base = `http://${ip}:${config.port || 3000}`;
  try {
    await getControlInfo(base);
    return { ok: true, message: `Connected to the Daikin unit at ${ip}.` };
  } catch (err) {
    return { ok: false, message: `Could not reach the Daikin unit at ${ip}: ${err.message}` };
  }
}

// The hub gives a plugin action 20s to answer, so the sweep is given a
// budget inside it. The startup path passes a longer one, since it is not
// bound by the action timeout.
const DEFAULT_BUDGET_MS = 14000;

// The subnets to try, most likely first. The host's own interfaces name
// the real LAN on a host that shares its network namespace (production runs
// network_mode: host); the well-known home ranges are the fallback for a
// container that only sees a docker bridge.
// One pass over os.networkInterfaces() collects both the candidate subnets
// and the host's own subnet, instead of walking the interface list twice.
function collectNetworkInfo() {
  const set = new Set();
  let own = null;
  for (const name of Object.keys(os.networkInterfaces())) {
    const skip = /^(lo|docker\d*|br-|veth|virbr)/.test(name);
    for (const iface of os.networkInterfaces()[name] || []) {
      if (iface.family !== "IPv4" && iface.family !== 4) continue;
      if (iface.internal) continue;
      if (own === null) own = iface.address.replace(/\.\d+$/, "");
      if (!skip && isPrivateIPv4(iface.address)) {
        set.add(iface.address.replace(/\.\d+$/, ""));
      }
    }
  }
  for (const p of ["192.168.1", "192.168.0", "192.168.2", "10.0.0", "10.0.1"]) {
    set.add(p);
  }
  return { subnets: Array.from(set), own };
}

// RFC 1918 private ranges only — a public address is never the LAN.
function isPrivateIPv4(address) {
  const octets = String(address).split(".").map(Number);
  const in10 = octets[0] === 10;
  const in172 = octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31;
  const in192 = octets[0] === 192 && octets[1] === 168;
  return in10 || in172 || in192;
}

// One GET against a unit on the LAN. The probes below differ only in the path
// they ask for and in how they read the answer, so the transport lives here.
// A unit that does not answer at all yields null rather than an error.
function getOnce(ip, port, path, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: ip, port, path, timeout: timeoutMs, agent: false }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
  });
}

// Some adapters answer the identity endpoint but serve no control API at all:
// every /aircon path returns 404. They are still worth recognising, so the
// setup form can say why they cannot be added instead of "nothing found".
async function probeIdentityOnce(ip, port) {
  const res = await getOnce(ip, port, "/common/basic_info", 3000);
  if (!res) return null;
  const info = parseFields(res.body);
  if (info.ret !== "OK" || info.type !== "aircon") return null;
  return {
    name: `Daikin ${ip}`,
    ip,
    port,
    controllable: false,
    firmware: info.ver,
    adapter: info.adp_kind,
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// These adapters allow almost no simultaneous connections: a request opened
// back-to-back with the previous one is reset with ECONNRESET. Retrying after
// a short pause is what a separate manual request does successfully.
async function probeIdentity(ip, port) {
  const first = await probeIdentityOnce(ip, port);
  if (first) return first;
  await delay(500);
  return probeIdentityOnce(ip, port);
}

function unsupportedReason(device) {
  const detail = [
    device.adapter != null ? `adapter ${device.adapter}` : null,
    device.firmware ? `firmware ${String(device.firmware).replace(/_/g, ".")}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    `Found a Daikin adapter at ${device.ip}${detail ? ` (${detail})` : ""}, but it has no local ` +
    "control API — every /aircon endpoint returns 404. This adapter model is cloud-only and " +
    "cannot be controlled by the hub."
  );
}

async function probeDaikin(ip, port) {
  const res = await getOnce(ip, port, "/aircon/get_control_info", 2000);
  if (!res) return null;
  if (res.status >= 200 && res.status < 400 && /pow=/.test(res.body)) {
    return { name: `Daikin ${ip}`, ip, port, controllable: true };
  }
  // It speaks HTTP but not the control API — ask it what it is.
  return probeIdentity(ip, port);
}

// "192.168.1.50" and "192.168.1.0/24" both name the 192.168.1 range, and a
// bare "192.168.1" is already one — stripping the last octet unconditionally
// would sweep 192.168.0 by mistake.
// The addresses to sweep, one subnet at a time so a subnet that has nothing
// costs only its own share of the budget.
async function discoverDaikinCandidates(budgetMs = DEFAULT_BUDGET_MS) {
  const { subnets: allSubnets, own } = collectNetworkInfo();
  const prefixes = allSubnets.filter((p) => p !== own);

  const PORTS = [3000, 80];
  const BATCH = 32;
  const deadline = Date.now() + budgetMs;
  const identityOnly = [];

  for (const prefix of prefixes) {
    if (Date.now() >= deadline) break;
    const ips = [];
    for (let i = 1; i <= 254; i++) ips.push(prefix + "." + i);

    const found = [];
    const seen = new Set();
    for (let i = 0; i < ips.length; i += BATCH) {
      if (Date.now() >= deadline) break;
      const batch = ips.slice(i, i + BATCH);
      const probed = await Promise.all(
        batch.flatMap((ip) => PORTS.map((port) => probeDaikin(ip, port))),
      );
      for (const r of probed) {
        if (r && !seen.has(r.ip + ":" + r.port)) {
          seen.add(r.ip + ":" + r.port);
          found.push(r);
        }
      }
    }

    // A usable device ends the search; the remaining subnets are only worth
    // sweeping when this one had nothing. Adapters that answer identity but
    // expose no control API are kept aside for the "why not" message.
    const usable = found.filter((c) => c.controllable);
    if (usable.length > 0) return usable;
    identityOnly.push(...found);
  }
  return identityOnly;
}

module.exports = {
  async start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[Daikin] ${msg}`);

    api.onAction(async (action, params) => {
      if (action === "discover") {
        const found = await discoverDaikinCandidates();
        const usable = found.filter((c) => c.controllable);
        if (usable.length > 0) return { candidates: usable };
        if (found.length > 0) return { candidates: [], message: unsupportedReason(found[0]) };
        return { candidates: [] };
      }
      if (action === "testConfig") return testConfig();
      throw new Error(`unknown action: ${action}`);
    });

    let ip = config.ip;
    let port = config.port || 3000;
    if (!ip || typeof ip !== "string") {
      log("info", "No Daikin IP configured; scanning the LAN...");
      try {
        // Startup is not bound by the action timeout, so the sweep may take
        // longer than the button-driven one.
        const candidates = await discoverDaikinCandidates(60000);
        const usable = candidates.filter((c) => c.controllable);
        if (usable.length > 0) {
          ip = usable[0].ip;
          port = usable[0].port || port;
          log("info", `Auto-discovered Daikin at ${ip}:${port}`);
        } else if (candidates.length > 0) {
          log("error", unsupportedReason(candidates[0]));
          return;
        } else {
          log("error", "Daikin IP address is required in config and no device was found on the LAN.");
          return;
        }
      } catch (err) {
        log("error", `Discovery failed: ${err.message}`);
        return;
      }
    }

    const deviceId = `daikin-${ip.replace(/\\./g, "-")}`;
    const base = `http://${ip}:${port}`;

    try {
      await getControlInfo(base);
    } catch (err) {
      // A reachable adapter with no control API is a different failure from an
      // unreachable one, and the difference is what the user needs to see.
      const identity = await probeIdentity(ip, port);
      if (identity) log("error", unsupportedReason(identity));
      else log("error", `Cannot reach Daikin at ${ip}: ${err.message}`);
      return;
    }

    api.registerDevice({
      id: deviceId,
      name: config.name || "Daikin AC",
      type: "air_conditioner",
      capabilities: ["on", "temperature", "target_temp", "mode"],
      // The poll below fills the state in; registering it twice would only
      // report values the unit may have changed since.
      state: {},
      metadata: { ui: DESCRIPTOR },
    });

    async function poll() {
      try {
        const [control, sensor] = await Promise.all([
          getControlInfo(base),
          getSensorInfo(base).catch(() => ({})),
        ]);

        const isOnNow = control.pow === "1";
        const mode = Number(control.mode) || 3;
        const temp = Number(control.stemp) || 22;
        const roomTemp = Number(sensor.htemp) || 0;

        api.updateDeviceState(deviceId, {
          on: isOnNow,
          mode,
          temperature: roomTemp,
          target_temp: temp,
        });
      } catch (err) {
        log("debug", `Poll error: ${err.message}`);
      }
    }

    await poll();
    const interval = (config.pollInterval || 30) * 1000;
    pollTimer = setInterval(async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        await poll();
      } finally {
        pollInFlight = false;
      }
    }, interval);
    pollTimer.unref();

    api.onCommand(async (id, key, value) => {
      if (id !== deviceId) return;

      try {
        const params = {};
        const update = {};
        const current = await getControlInfo(base);

        switch (key) {
          case "target_temp":
            params.stemp = String(Math.round(value));
            update.target_temp = Number(params.stemp);
            break;
          case "heating_mode":
            // The legacy heating codes map onto the unit's own modes.
            params.mode = value === 1 ? "2" : value === 2 ? "3" : "6";
            params.pow = "1";
            break;
          case "mode":
            params.mode = String(value);
            params.pow = "1";
            update.mode = Number(params.mode);
            break;
          case "on":
            params.pow = value ? "1" : "0";
            break;
        }

        if (Object.keys(params).length > 0) {
          params.pow = params.pow || current.pow;
          params.mode = params.mode || current.mode;
          params.stemp = params.stemp || current.stemp;
          params.f_rate = current.f_rate || "5";
          params.f_dir = current.f_dir || "0";
          await setControlInfo(base, params);
          if (Object.keys(update).length > 0) api.updateDeviceState(deviceId, update);
        }
      } catch (err) {
        log("error", `Command error: ${err.message}`);
      }
    });

    log("info", `Daikin plugin started for ${ip}:${port}`);
  },

  stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollInFlight = false;
  },

  async setConfig(cfg) {
    this.stop();
    await this.start(cfg, savedApi);
  },
};
