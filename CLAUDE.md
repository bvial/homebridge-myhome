# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Homebridge platform plugin (`homebridge-myhome-unik`) that bridges **Legrand MyHome** (BTicino) home automation gateways with HomeKit and Matter via Homebridge. Uses the **Dynamic Platform API** (Homebridge >=2.4, 2.x). **TypeScript with strict mode** (Node.js 22 >=22.13.0, 24 or 26). Requires a build step: `npm run build` compiles `*.ts` → `dist/`.

## Commands

```bash
npm install          # Install dependencies
npm run build        # Compile TypeScript → dist/
npm test             # Build + run automated test suite (node --test)
npm run scan -- <host>  # Live-gateway discovery tool (scan.ts)
```

## Architecture

### Entry Point & Registration

[index.ts](index.ts) registers `OwnPlatform` using `api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, OwnPlatform)`. Re-exports `PLUGIN_NAME` and `PLATFORM_NAME` from [lib/constants.ts](lib/constants.ts).

### Dynamic Platform Lifecycle

1. **Startup**: Homebridge creates the platform, then calls `configureAccessory()` once per cached accessory (persisted from previous runs).
2. **`didFinishLaunching`**: The platform queries the gateway model (`detectGatewayModel`), sets `maxConcurrent` (from config or auto-detected), then calls `discoverDevices()` to reconcile config against cached accessories — creating new ones, updating existing, and removing stale.
3. **UUID generation**: `api.hap.uuid.generate('myhome-' + type + '-' + id)` ensures stable identifiers across restarts.
4. **Handler pattern**: Each accessory gets an `OwnXxxAccessory` handler (stored in `activeHandlers[]`) that attaches HomeKit services and characteristic handlers to the `platformAccessory`.

### Core Classes

| File | Class(es) | Role |
|------|-----------|------|
| [lib/OwnPlatform.ts](lib/OwnPlatform.ts) | `OwnPlatform` | Dynamic Platform; owns `OwnClient` (as `controller`), dispatches packets via `activeHandlers`, runs keep-alive watchdog |
| [lib/OwnNet.ts](lib/OwnNet.ts) | `OwnConnection`, `OwnMonitor`, `OwnClient` | TCP networking, OpenWebNet auth handshake, command queue (concurrency auto-detected or config-driven) |
| [lib/OwnAccessory.ts](lib/OwnAccessory.ts) | Stable accessory exports | Compatibility entrypoint for the platform and integrations |
| [lib/OwnAccessoryBase.ts](lib/OwnAccessoryBase.ts) | Shared HAP lifecycle | Write correction, command results and guarded status queries |
| [lib/OwnConfig.ts](lib/OwnConfig.ts) | Configuration and platform types | Type-only boundary independent of concrete accessories |
| [lib/OwnHapAccessories.ts](lib/OwnHapAccessories.ts) | Light/blind/sensor/action adapters | Concrete HAP presentation and shared device state |
| [lib/OwnStatusGuard.ts](lib/OwnStatusGuard.ts) | Status request epoch | Commands and monitor events invalidate earlier queries; query replies do not invalidate one another |
| [lib/OwnThermostatAccessory.ts](lib/OwnThermostatAccessory.ts) | `OwnThermostatAccessory` | Thermostat state, command ordering and HAP presentation |
| [lib/OwnTemperatureProtocol.ts](lib/OwnTemperatureProtocol.ts) | WHO 4 decoder and command builders | Pure parsing, 0.5°C setpoint normalization, separate 0.1°C measurements |
| [lib/OwnProtcol.ts](lib/OwnProtcol.ts) | `OwnProtcol` | Stateless packet parsing/encoding utilities and WHO constants |
| [lib/OwnDevice.ts](lib/OwnDevice.ts) | `OwnDevice` | Shared command, snapshot and event contract for both protocols |
| [lib/OwnMatterBridge.ts](lib/OwnMatterBridge.ts) | `OwnMatterBridge` | Matter descriptors, commands, state projection and cache reconciliation |
| [lib/OwnBlindController.ts](lib/OwnBlindController.ts) | `OwnBlindController` | Protocol-neutral motor operations, cancellation, calibration and position confidence |
| [lib/BlindPositionEstimator.ts](lib/BlindPositionEstimator.ts) | `BlindPositionEstimator` | Fractional monotonic travel-time integration with independent directional durations and slat zone |

### HomeKit and Matter

The platform's `expose` option is `homekit` (default), `matter`, or `both`. Matter
also requires the bridge's Matter API to be enabled. Each physical device has
one controller in `activeHandlers`; both adapters call its `execute()` and
observe its `snapshot()`/`subscribe()` contract. Matter-only mode uses an
unpublished HAP service container for the existing device controller. Never
instantiate a second blind state machine or energy poller for the other protocol.

`configureMatterAccessory()` restores `context.deviceContext` into this container
when no HAP cache is available. Matter descriptors are registered after discovery
and before starting the monitor. Snapshot updates are deferred outside Matter
command transactions, and shutdown prevents pending startup work from reconnecting.

On Homebridge < 2.5.1, dimmers compose the public LevelControl behavior and
override its command logic hooks, including the WithOnOff variants that older
Homebridge versions do not forward through their handler registry (do not also
register `handlers.levelControl` there, or Homebridge would replace the composed
behavior; cached dimmer endpoints must be reconstructed to restore these hooks).
On Homebridge >= 2.5.1, dimmers use standard `handlers.levelControl` for all
eight commands and restore in place without losing their endpoint number or
`uniqueId`.

Thermostat `matterMode` (`heat`, `cool`, `both`; default `heat`) selects Matter
capabilities. MyHome's scheduled `auto` mode is exposed as a separate programme
switch, not Matter's automatic heat/cool mode. Temperature writes in scheduled
mode remain rejected. Scenarios use a commandable virtual outlet with auto-reset;
doorbells emit GenericSwitch events. Power is converted from W to Matter mW.

### Communication Model

The plugin connects to a Legrand gateway over **raw TCP on port 20000** using the **OpenWebNet (OWN) protocol**:

- **MONITOR connection** (`*99*1##`): persistent; receives all state-change events pushed by the gateway.
- **COMMAND connections** (`*99*9##`): short-lived, queued; concurrency limit auto-detected from gateway model at startup (see `maxConcurrent` below) or overridden via config.

**Authentication**: Trusted-IP connections are accepted immediately. Legacy nonces use `calcPass()` in `OwnNet.ts`. `*98*1##` / `*98*2##` negotiate SHA-1/SHA-256 mutual authentication implemented in `OwnAuth.ts` against Legrand HMAC v1.1. It is a hash of ASCII hex fields, not `crypto.createHmac`. Verify the server proof before emitting `connected`. Any authentication failure blocks the whole client, including queued discovery commands.

**Packet format**: `*WHO*WHAT*WHERE##` for commands, `*#WHO*WHERE*DIM*VAL##` for dimension reads. Multiple packets can arrive concatenated in one TCP data event; `OwnConnection` handles this with a while-loop regex scan.

### Accessory Behavior Notes

- **Protocol boundaries**: `OwnProtcol` decodes WHO 1/2/9/18/25 reports;
  `OwnTemperatureProtocol` decodes WHO 4. Apply decoded values only after exact
  address matching. A dimmer power command uses WHAT 1/0, never a derived level.
- **Blind plans**: `MotionPlan` distinguishes target, reference and identification
  courses; timings live in `blindConstants.ts`. DIM 10 measurements/faults must not
  be dropped as old simple echoes. Time-based motion downgrades `measured` to `estimated`.
- **HAP writes**: light, blind and thermostat use the shared `setFromHap` /
  `refreshHapState` mechanism so HAP's final commit cannot retain an obsolete target.
- **Blind refusals**: the pending transmission's rejection handles UP/DOWN/STOP alike.
  A late ACK releases its TCP slot but cannot revive a failed request. Hardware
  `shutterStatus` remains authoritative for motion even if `shutterInfo` reports failure.
- **F454 preparatory STOP**: a dispatched movement may first emit `1000#0` and
  ordinary `0`, then its movement echoes. Correlate one STOP per representation
  only when the pair begins before ACK/motion and within the dispatch echo window.
  The normal STOP copy may follow the extended movement echo and ACK. Preserve
  subsequent STOPs, DIM 10 and manual revision changes. Correlation belongs to the
  transmission even when a newer target adopts/waits for that already-sent command.
  Track normal/extended/dimension echoes separately; an old second representation
  must not undo an intervening wall action. Fixtures preserve all ten field traces.
- **WHO 4 WHAT 0/1**: season only, on probe and central addresses alike (spec §1.1,
  §1.7); never a manual mode. Probe 102/202 also give the season. Holiday,
  vacation (0..999 days) and memo-scenario programmes decode as AUTO.
- **Generic manual thermostat**: WHAT 310 is a typed event. Keep the season separately;
  if missing, query the probe instead of assuming heat/cool or retaining AUTO. Source-tag
  status replies so guarded batches remain usable until a newer command/monitor event.
  Temperature-only writes in this mode use M=3 and track generic echoes separately
  from explicit heat/cool intents. The season lookup has its own guard, consumes
  only season data through that guard, and retries at most three times per lookup.
  Other fields from the same response still use the general status guard.
- **Thermostat activity**: DIM 20 is a typed per-output report. Route `Z#N` by the
  configured `zone` with the strict address decoder; other dimensions at that
  address must not become probe data. Aggregate known outputs and combine with
  the observed season. Active outputs with unknown season reuse the bounded season
  lookup; HAP activity reads report an error and Matter omits running flags until
  resolved. A known DIM 19 aggregate takes precedence; output events trigger one
  guarded refresh, with a follow-up only when newer output events invalidated it.
  Never change target mode/setpoint or cancel user writes on actuator telemetry.
- **Dispatch callbacks**: `OwnClient.commandFailure` is checked both before and after
  `started`; the second check prevents subscriber-driven destruction/retargeting or
  expiry from allowing an obsolete packet to reach the gateway.
  TCP event handlers have their own exception boundary after `connect()` returns.
  `completeCommand` isolates completion callbacks so teardown and queued commands
  always proceed; finishing is idempotent even if callbacks or close listeners throw.
- **Observed motion on failure**: `motionObserved` distinguishes accepted bus
  reports from ACK fallback. All fault paths preserve online, bus-observed movement
  until its deadline or a new STOP report; disconnects and disposal invalidate it.
- **Blind notifications**: `notify` isolates adapter exceptions from motor control
  and command promises. HAP rendering, cache persistence and state publication must
  not prevent one another. Deferred persistence failures keep their batch until the
  next checkpoint/STOP/shutdown without starting an unbounded retry loop.
- **Thermostat addresses**: `temperatureAddresses` supplies distinct probe and
  central control addresses. Discovery deduplicates WHO 4 using the same numeric
  probe address that the controller queries; never strip `#` globally.

- **Matter restoration**: Homebridge >= 2.5.0 restores composed thermostat/occupancy
  features in place; Homebridge >= 2.5.1 also restores dimmers in place using
  standard `handlers.levelControl` for all eight commands. Detect both via
  `api.versionGreaterOrEqual`, preserving the older reconstruction paths. Bridge
  HAP/Matter enablement and `externalsOnly` flags (`isHapEnabled`,
  `isHapExternalsOnly`, `isMatterEnabled`, `isMatterExternalsOnly`) are checked
  with 2.4-safe fallbacks.

- **`OwnLightAccessory`**: WHAT 2..10 means 20..100% (WHO 1 v1.2), not a remapped 1..100% scale. DIM 1 reports level 100..200 plus speed; subtract 100. Decode via `OwnProtcol.decodeLightState`, including `1000#WHAT`, and filter the exact WHERE. Relative/timed WHATs must not become brightness levels. Later bus observations take precedence over ACK fallback; HAP writes reassert the actual level after commit.
- **`OwnBlindAccessory`**: HAP facade over one `OwnBlindController`; Matter calls the same facade. `timeUp`/`timeDown` fall back to `time`. Position is fractional and monotonic-time-based, not callback-count-based. Each target replaces unsent older commands using generation guards, including after TCP handshake. STOP uses reserved capacity and priority, preserving per-device ordering. Monitor STOPs override automatic movement unless correlated with a sent STOP or a completed full run; status-channel replies never mask monitor events. Timed calibration (`always`, `whenUnknown`, `manual`) requires an uninterrupted full closing duration including slat time and either its natural end-stop or an acknowledged safety STOP. `calibrateOnStart` retains its legacy meaning when the new policy is absent. `blindState` holds confidence/timestamp/dirty marker, `blindPosition` remains for migration. Start/STOP persistence is immediate; intermediate checkpoints are batched. Timed partial targets use the last estimate even when confidence is unknown; only an explicit DIM 10 position 255 prevents them. Reference courses are reserved for calibration and endpoint targets, never partial targets. Direction mapping remains `*2*1*` = opening, `*2*2*` = closing. Tests inject the clock and exercise public commands/events, not obsolete timer flags.
  Natural end-stop STOPs after the full travel duration complete calibration without waiting for the extra margin. Advanced DIM 10 reports supply measured positions (255 = unknown) and disabled/rejected states. Never overwrite explicit unknown hardware feedback with a timed reference. `where` supports local buses; independent tilt and native GoToLevel writes are not exposed.
- **`OwnThermostatAccessory`**: Uses two addresses — `id` for the zone probe and `#0#<zone>` for central unit commands. Supports HEAT, COOL, OFF, and AUTO modes. TargetTemperature is writable in both HEAT and COOL modes (DIM 14 mode byte `*1` = Heat, `*2` = Cool). Linked `TemperatureSensor` service provides temperature history graphing in the Home app. `targetTemperature` is exposed to HomeKit with `minValue=5`/`maxValue=30` and clamped on every update so out-of-range setpoints from the gateway (e.g. `0` when the zone is OFF) do not trigger HAP warnings.
- **`OwnScenarioAccessory`**: Exposed as a `Switch` with auto-reset after 500ms (preserves automations). The historical `asButton` option (which used `StatelessProgrammableSwitch`) was removed in 0.4.7 because SPS is emit-only in HomeKit — it cannot receive taps from the Home app, so `asButton: true` silently disabled activation. Any pre-existing SPS service from an older install is cleaned up at startup.
- **`OwnContactAccessory`**: `protocol` selects legacy WHO 9 `auxiliary` or standard WHO 25 `dry-contact`/`ir`. WHO 25 uses 31#0/1 and 32#0/1 at 3N addresses. 31 means closed for a contact and detected for IR; polarity must not be conflated. `sensorType` selects the HAP/Matter presentation. CEN button frames are ignored rather than routed as contact events.
- **`OwnEnergyAccessory`**: Default mode is `LightSensor` with watts displayed as lux (legacy). Optional `asOutlet: true` config exposes it as `Outlet` with the Eve Consumption custom characteristic (UUID `E863F10D-079E-48FF-8F27-9C2605A29F52`) for proper Eve.app integration. Polls every 30s.

- **Lighting group commands**: WHO 1 general/area/group frames (`0`, `1`..`9`, `00`,
  `10`, `#G`, with optional `#4#I`) schedule one debounced status query of the
  covered point lights. Point addresses are the only accessory addresses.
- **`OwnDoorAccessory`**: the doorbell rings only for `ringEvents`; unmatched
  events are logged with their code. WHO 7 has no broadcast address `0`.

### Service-flip cleanup

When `asOutlet` or `sensorType` is changed in config, the accessory removes the previously-registered service of the other type at next startup so that only one primary service remains. This prevents both LightSensor+Outlet (or multiple sensor variants) from being attached to the same accessory. The scenario accessory also removes any leftover `StatelessProgrammableSwitch` service from the deprecated `asButton: true` mode.

### Reconnect Logic

`OwnMonitor` (in `OwnNet.ts`) is the single reconnect mechanism:
- After 30 s without a packet, sends a keep-alive probe (`*#13**15##` via WHO=13).
- WHO 13 forwards the probe reply to the monitor. Once `probeEchoSeen`, a command
  ACK alone no longer resets the failure count: only monitor traffic does.
- Successful keep-alive summaries are logged at most every ten minutes, with a
  fresh confirmation after a failed probe or reconnection.
- Incoming monitor traffic resets consecutive failures and cancels a pending
  reconnect backoff; a recovered live connection must not be torn down by an old timer.
- Retries up to 3 times; on the 3rd failure triggers a full reconnect.
- Reconnect delay grows with each failed attempt (`reconnectSeconds × reconnectAttempts`, capped at 300 s).
- If authentication fails (`auth-failed`), reconnection is permanently disabled until Homebridge restarts.

### WHO Codes in Use

| Code | Subsystem |
|------|-----------|
| 0 | Scenario |
| 1 | Lighting |
| 2 | Automation (blinds) |
| 4 | Thermostat/Temperature |
| 9 | Auxiliary (dry contacts) |
| 13 | Gateway (keep-alive probe, model query) |
| 15/25 | CEN / CEN PLUS; WHO 25 contact/IR states are routed, button events are ignored |
| 18 | Energy management |
| 3 | Load control — received on monitor, silently ignored |
| 5 | Alarm — received on monitor, silently ignored |
| 7 | Video door entry — routed to configured door adapters |
| 16 | Sound system — received on monitor, silently ignored |
| 17 | Scenario/scene activation — received on monitor, silently ignored |
| 22 | Sound diffusion — received on monitor, silently ignored |
| 1001 | Auto-diagnostic (SCS bus device presence/serial scan) — silently ignored |
| 1000/1004/1013 | Diagnostic / heating diagnostic / device diagnostic — silently ignored |

## Configuration

See [config.schema.json](config.schema.json). The platform config block requires `host`. Optional: `port` (default 20000), `password` (numeric legacy or alphanumeric HMAC), `maxConcurrent` (integer 1–10, default auto-detected). If `maxConcurrent` is omitted the plugin sends `*#13**15##` (DIM 15 = Device Type) at startup to identify the gateway model and sets the limit accordingly:

| Model code (DIM 15) | Gateway | `maxConcurrent` |
|---------------------|---------|-----------------|
| 200 | F454 | 4 |
| 6, 7 | F452, F452V | 3 |
| 4 | MH200 | 3 |
| 2, 11, 13 | MHServer, MHServer2, H4684 | 2 |
| unknown / no response | — | 2 |

The gateway responds with `*#13**15*<code>##`; if no data packet is received before ACK, model is treated as unknown. Startup log: `maxConcurrent auto-set to N (gateway: <Name> (code <N>))`. Accessories are declared under `lights[]`, `blinds[]`, `thermostats[]`, `scenarios[]`, `contacts[]`, `energies[]`, and `doors[]` arrays, each with a numeric `id` (OWN `WHERE` address).

### Auto-discovery

When `autoDiscover: true`, the STATUS scan probes WHO 1/2/9 at 1..N, WHO 4 up to min(N,99), WHO 18 at 5N and WHO 25 at 3N. An ACK alone never establishes device presence: a matching state reply is required. Placeholder UUIDs remain `myhome-auto-${who}-${id}` and promotion compares full bus addresses. Blinds default to `time: 30`, `calibrateOnStart: false`. WHO 25 placeholders use explicit raw WHERE and `protocol: "dry-contact"`; users should select IR presentation when appropriate. Scenarios and doors require manual configuration.

`startMonitor()` is deferred until the auto-discovery scan resolves (typically 2–9 s) to avoid saturating the command queue with concurrent monitor keep-alive probes during the scan. The shared scan logic lives in [lib/scanHelper.ts](lib/scanHelper.ts) and is also used by the standalone `scan.ts` CLI tool, together with [lib/scanDraft.ts](lib/scanDraft.ts) (draft config, same defaults as placeholders) and [lib/gatewayModels.ts](lib/gatewayModels.ts) (model names and concurrency).

## Known Issues / Quirks

- `lib/OwnProtcol.ts` is intentionally misspelled ("Protcol") throughout the codebase — do not rename.
- `tsconfig.json` keeps `"ignoreDeprecations": "6.0"` intentionally: `moduleResolution: "node10"` is deprecated in TypeScript 6 but migrating to `node16` requires either switching the project to ESM or adding `resolution-mode` attributes to all `homebridge` type imports (Homebridge 2 ships as ESM). Until the project migrates to ESM output, this suppression is load-bearing.
