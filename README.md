# doimus-daikin

Daikin heat pumps and AC units via local API.

## Setup

1. Install via hub: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-daikin", "source": "github", "native": true`
2. Requires Daikin Wi-Fi controller (BRP069Axx) on your LAN.

## Config

| Field | Type | Description |
|---|---|---|
| `ip` | string | Daikin unit IP address |
| `port` | int | API port (default: 3000) |
| `name` | string | Device name shown in app |
| `pollInterval` | int | Poll interval in seconds (default: 30) |

## Devices

| Device | Type | Capabilities |
|---|---|---|
| Air conditioner | `air_conditioner` | `on`, `temperature`, `target_temp`, `mode` |

The unit registers as an air conditioner (not a heat-only thermostat): the app
shows its heating/cooling state and the real Fan/Heat/Cool/Auto/Dry modes declared
in the plugin's UI descriptor.

Based on [homebridge-daikin-local](https://github.com/cbrandlehner/homebridge-daikin-local) (MIT).

## License

MIT — see [LICENSE.md](./LICENSE.md).
