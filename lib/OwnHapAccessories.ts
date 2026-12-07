import type { Characteristic, CharacteristicValue, Logging, Perms, PlatformAccessory, Service } from 'homebridge';
import { OwnProtcol, WHO } from './OwnProtcol';
import type { DeviceCommand, DeviceCommandOptions, DeviceState } from './OwnDevice';
import { OwnBlindController, BlindError, type BlindConfig, type BlindState } from './OwnBlindController';
import { hapStatusForError } from './OwnCommandError';
import { OwnAccessory } from './OwnAccessoryBase';
import type { OwnPacketSource } from './OwnStatusGuard';
import type { OwnPlatformLike, LightConfig, ContactConfig, ScenarioConfig, EnergyConfig, DoorConfig } from './OwnConfig';
export { OwnAccessory } from './OwnAccessoryBase';
export * from './OwnConfig';
import {
    brightnessToOwnLevel,
    ownLevelToBrightness,
    errorMessage,
    IDENTIFY_BLINK_MS,
    SCENARIO_RESET_MS,
    DOOR_RESET_MS,
    ENERGY_POLL_INTERVAL_MS,
    ENERGY_POLL_QUEUE_THRESHOLD,
    ENERGY_OUTLET_IN_USE_THRESHOLD_W,
    ENERGY_MIN_LIGHT_LEVEL,
} from './utils';

/** WHO 1 p.8 / WHO 2 p.10: warn when one accessory is configured on a multi-device address. */
function warnMultiDeviceAddress(log: Logging, kind: 'light' | 'blind', id: number, where: string): void {
    const scope = OwnProtcol.lightingAddressScope(where);
    if (scope === 'point') return;
    log.warn('[%s] %s address "%s" is %s, not a single device: commands affect several devices and its state cannot be tracked. '
        + 'Use the two- or four-digit point address (e.g. 11, 0012) in "id" or "where".', id, kind === 'light' ? 'Light' : 'Blind', where,
        scope === 'invalid' ? 'outside the OpenWebNet WHERE table' : `a ${scope} address`);
}

export class OwnLightAccessory extends OwnAccessory {
    value: boolean;
    dimmer: boolean;
    brightness: number;
    /** OWN WHERE address — may differ from id for special relay configurations (e.g. "68#4#01"). */
    readonly where: string;
    private lightbulbService: InstanceType<typeof Service>;
    private identifyTimeout: ReturnType<typeof setTimeout> | undefined;
    private powerRevision = 0;
    private brightnessRevision = 0;

    get who(): number { return WHO.light; }

    checkWhere(where: string): boolean {
        return where === this.where;
    }

    constructor(platform: OwnPlatformLike, accessory: PlatformAccessory, config: LightConfig) {
        super(platform, accessory, config, 'light');

        this.value = false;
        this.dimmer = config.dimmer ?? false;
        this.brightness = 100;
        this.where = config.where ?? String(this.id);
        if (!OwnProtcol.isWhere(this.where)) throw new Error('Light where must be an OpenWebNet address');
        warnMultiDeviceAddress(this.log, 'light', this.id, this.where);
        this.identifyTimeout = undefined;

        this.accessory.removeAllListeners('identify');
        this.accessory.on('identify', () => {
            this.log.info(`[${this.id}] Identify — blink`);
            this.statusGuard.invalidate();
            const wasOn = this.value;
            const send = (command: string) => this.controller.sendCommand({ command, log: this.log, serialKey: this.commandKey });
            clearTimeout(this.identifyTimeout);
            this.identifyTimeout = undefined;
            // WHO 1 p.11 §3.1.10: WHAT 18 is ON for 0.5 s, visible when the light is off.
            if (!wasOn) { send(`*1*18*${this.where}##`); return; }
            send(`*1*0*${this.where}##`);
            this.identifyTimeout = setTimeout(() => {
                this.identifyTimeout = undefined;
                send(`*1*1*${this.where}##`);
            }, IDENTIFY_BLINK_MS);
        });

        this.lightbulbService = this.initPrimaryService(this.Service.Lightbulb, 'Light', true);

        this.lightbulbService.getCharacteristic(this.Characteristic.On)
            .onGet(() => this.value)
            .onSet((value: CharacteristicValue) => this.setFromHap({ type: 'power', value: value as boolean }));

        if (this.dimmer) {
            this.lightbulbService.getCharacteristic(this.Characteristic.Brightness)
                .onGet(() => this.brightness)
                .onSet((value: CharacteristicValue) => this.setFromHap({ type: 'brightness', value: value as number }));
        }
    }

    snapshot(): DeviceState {
        return { ...super.snapshot(), on: this.value, brightness: this.brightness };
    }

    protected refreshHapState(): void {
        this.lightbulbService.updateCharacteristic(this.Characteristic.On, this.value);
        if (this.dimmer) this.lightbulbService.updateCharacteristic(this.Characteristic.Brightness, this.brightness);
    }

    protected executeDeviceCommand(command: DeviceCommand, options?: DeviceCommandOptions): void | Promise<void> {
        let powerRevision = this.powerRevision;
        let brightnessRevision = this.brightnessRevision;
        const started = () => { powerRevision = this.powerRevision; brightnessRevision = this.brightnessRevision; };
        if (command.type === 'power') {
            this.log.info(`[${this.id}] Setting power state to ${command.value ? 'on' : 'off'}`);
            // WHO 1 §3.2.2: ON is WHAT 1; selecting a brightness is a separate action.
            const level = command.value ? 1 : 0;
            return this.sendOrThrow(`*1*${level}*${this.where}##`, () => {
                if (powerRevision === this.powerRevision) this.value = command.value;
                this.lightbulbService.updateCharacteristic(this.Characteristic.On, this.value);
            }, started, options);
        } else if (command.type === 'brightness' && this.dimmer) {
            const value = command.value;
            if (!Number.isFinite(value) || value < 0 || value > 100) {
                throw new this.HapStatusError(this.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
            }
            this.log.info(`[${this.id}] Setting brightness to ${value}`);
            const level = value === 0 ? 0 : brightnessToOwnLevel(value);
            return this.sendOrThrow(`*1*${level}*${this.where}##`, () => {
                const on = value !== 0;
                if (powerRevision === this.powerRevision) this.value = on;
                // A generic ON report conveys no brightness. Fill in that missing
                // value, while preserving newer level reports or a contrary OFF.
                if (brightnessRevision === this.brightnessRevision && this.value === on) {
                    this.brightness = level === 0 ? 0 : ownLevelToBrightness(level);
                }
                this.lightbulbService.updateCharacteristic(this.Characteristic.Brightness, this.brightness);
                this.lightbulbService.updateCharacteristic(this.Characteristic.On, this.value);
            }, started, options);
        } else {
            return super.executeDeviceCommand(command);
        }
    }

    setOnline(online: boolean): void {
        this.setFaultOnline(this.lightbulbService, online);
    }

    updateStatus(): void {
        this.log.info(`[${this.id}] Light updateStatus`);
        this.requestStatus(`*#1*${this.where}##`);
    }

    onData(packet: string, source: OwnPacketSource = 'monitor'): void {
        const state = OwnProtcol.decodeLightState(packet);
        if (state && state.where === this.where) {
            if (source === 'monitor') this.statusGuard.invalidate();
            this.powerRevision++;
            this.log.debug('id:%s onLight(%s)', this.id, packet);
            this.value = state.on;
            if (this.dimmer && state.brightness !== undefined) {
                this.brightnessRevision++;
                this.brightness = state.brightness;
                this.lightbulbService.updateCharacteristic(this.Characteristic.Brightness, this.brightness);
            }
            this.lightbulbService.updateCharacteristic(this.Characteristic.On, this.value);
            this.publishState();
        } else {
            this.log.debug('[%s] Light ignoring packet:%s', this.id, packet);
        }
    }

    destroy(): void {
        clearTimeout(this.identifyTimeout);
        super.destroy();
    }
}

export class OwnBlindAccessory extends OwnAccessory {
    readonly blind: OwnBlindController;
    private readonly windowCoveringService: Service;
    private readonly calibrationService?: Service;

    get who(): number { return WHO.automation; }
    checkWhere(where: string): boolean { return where === this.blind.where; }

    constructor(platform: OwnPlatformLike, accessory: PlatformAccessory, config: BlindConfig) {
        super(platform, accessory, config, 'blind');
        this.windowCoveringService = this.initPrimaryService(this.Service.WindowCovering, 'WindowCovering', true);
        warnMultiDeviceAddress(this.log, 'blind', this.id, config.where ?? String(this.id));
        this.blind = new OwnBlindController(this.controller, this.log, config, accessory.context, (state, persist) => {
            try { this.render(state); } catch (err) {
                this.log.warn('[%s] Blind HAP update failed: %s', this.id, errorMessage(err));
            }
            try {
                if (persist) {
                    const cached = this.blind.serialize();
                    const previous = accessory.context.blindState;
                    accessory.context.blindState = Object.assign(typeof previous === 'object' && previous !== null && !Array.isArray(previous) ? previous : {}, cached);
                    accessory.context.blindPosition = Math.round(cached.position);
                    if (platform.persistAccessory) platform.persistAccessory(accessory, persist === 'now');
                    else platform.updateAccessory?.(accessory);
                }
            } finally {
                this.publishState();
            }
        });
        const service = this.windowCoveringService;
        service.getCharacteristic(this.Characteristic.CurrentPosition).onGet(() => this.snapshot().position!);
        service.getCharacteristic(this.Characteristic.TargetPosition)
            .onGet(() => this.snapshot().targetPosition!)
            .onSet(value => this.setFromHap({ type: 'position', value: Number(value) }));
        service.getCharacteristic(this.Characteristic.PositionState).onGet(() => this.hapMovement(this.blind.snapshot()));
        service.getCharacteristic(this.Characteristic.StatusFault).onGet(() => this.hapFault(this.blind.snapshot()));
        service.getCharacteristic(this.Characteristic.ObstructionDetected).onGet(() => false);
        service.getCharacteristic(this.Characteristic.HoldPosition).onSet(() => this.setFromHap({ type: 'stop' }));
        if (config.calibrationSwitch || config.calibration === 'manual') {
            this.calibrationService = accessory.getService(this.Service.Switch)
                ?? accessory.addService(this.Service.Switch, `${this.name} Calibration`, 'calibration');
            service.addLinkedService(this.calibrationService);
            this.calibrationService.getCharacteristic(this.Characteristic.On)
                .onGet(() => this.blind.snapshot().calibrating)
                .onSet(value => value ? this.execute({ type: 'calibrate' })
                    : this.blind.snapshot().calibrating ? this.execute({ type: 'stop' }) : undefined);
        } else {
            const old = accessory.getService(this.Service.Switch);
            if (old) { service.removeLinkedService(old); accessory.removeService(old); }
        }
        accessory.removeAllListeners('identify');
        accessory.on('identify', () => {
            void this.blind.identify().catch(err => this.log.warn('[%s] Identify failed: %s', this.id, errorMessage(err)));
        });
        this.render(this.blind.snapshot());
    }

    private hapMovement(state: BlindState): number {
        const values = this.Characteristic.PositionState;
        return state.moving === 'opening' ? values.INCREASING : state.moving === 'closing' ? values.DECREASING : values.STOPPED;
    }

    private render(state: BlindState): void {
        this.windowCoveringService.updateCharacteristic(this.Characteristic.CurrentPosition, Math.round(state.position));
        this.windowCoveringService.updateCharacteristic(this.Characteristic.TargetPosition, Math.round(state.targetPosition));
        this.windowCoveringService.updateCharacteristic(this.Characteristic.PositionState, this.hapMovement(state));
        this.windowCoveringService.updateCharacteristic(this.Characteristic.StatusFault, this.hapFault(state));
        this.calibrationService?.updateCharacteristic(this.Characteristic.On, state.calibrating);
    }

    protected refreshHapState(): void { this.render(this.blind.snapshot()); }

    private hapFault(state: BlindState): number {
        return !state.online || state.positionConfidence === 'unknown' || state.blindPhase === 'fault'
            ? this.Characteristic.StatusFault.GENERAL_FAULT : this.Characteristic.StatusFault.NO_FAULT;
    }

    snapshot(): DeviceState {
        const state = this.blind.snapshot();
        return { ...super.snapshot(), ...state, position: Math.round(state.position), targetPosition: Math.round(state.targetPosition) };
    }

    protected executeDeviceCommand(command: DeviceCommand): void | Promise<void> {
        const result = command.type === 'position' ? this.blind.moveTo(command.value)
            : command.type === 'stop' ? this.blind.stop()
                : command.type === 'calibrate' ? this.blind.calibrate() : undefined;
        if (!result) return super.executeDeviceCommand(command);
        return result.catch(err => {
            const code = err instanceof BlindError ? err.code : 'communication';
            this.log.warn('[%s] Blind %s failed (%s): %s', this.id, command.type, code, errorMessage(err));
            throw new this.HapStatusError(hapStatusForError(code, this.HAPStatus));
        });
    }

    setOnline(online: boolean): void { this.blind.setOnline(online); super.setOnline(online); this.render(this.blind.snapshot()); }
    updateStatus(): void { this.blind.updateStatus(); }

    onData(packet: string): void { this.blind.onData(packet); }
    destroy(): void { this.blind.destroy(); super.destroy(); }
}

export class OwnScenarioAccessory extends OwnAccessory {
    private resetTimeout: ReturnType<typeof setTimeout> | undefined;
    private service: InstanceType<typeof Service>;
    private active = false;
    private readonly where?: string;
    private readonly scenario: number;

    constructor(platform: OwnPlatformLike, accessory: PlatformAccessory, config: ScenarioConfig) {
        super(platform, accessory, config, 'scenario');

        this.where = config.where;
        this.scenario = config.scenario ?? config.id;
        if (!Number.isInteger(this.scenario) || this.scenario < 1 || this.scenario > 20) throw new Error('Scenario number must be in 1..20');
        if (this.where !== undefined && (!/^\d{1,2}(?:#4#\d{1,2})?$/.test(this.where) || Number(this.where.split('#')[0]) < 1)) {
            throw new Error('Scenario where must identify a module in 01..99');
        }

        this.resetTimeout = undefined;

        // Switch with auto-reset — preserves compatibility with existing HomeKit automations
        // and, unlike StatelessProgrammableSwitch, actually receives taps from the Home app.
        this.service = this.initPrimaryService(this.Service.Switch, 'Scenario');
        this.service.getCharacteristic(this.Characteristic.On)
            .onGet(() => false)
            .onSet((value: CharacteristicValue) => {
                if (value) return this.execute({ type: 'activate' });
            });
        // Remove a previously-registered StatelessProgrammableSwitch from installs
        // that used the deprecated `asButton: true` option.
        const existingSPS = this.accessory.getService(this.Service.StatelessProgrammableSwitch);
        if (existingSPS) this.accessory.removeService(existingSPS);
    }

    snapshot(): DeviceState {
        return { ...super.snapshot(), on: this.active };
    }

    protected executeDeviceCommand(command: DeviceCommand): void | Promise<void> {
        if (command.type !== 'activate') return super.executeDeviceCommand(command);
        if (!this.where) {
            this.log.error('[%s] Configure scenario "where" with its module address (01..99); WHO 0 has no general address 0.', this.id);
            throw new this.HapStatusError(this.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
        }
        this.log.info(`[${this.id}] Scenario activate`);
        return this.sendOrThrow(`*0*${this.scenario}*${this.where}##`, () => {
            this.active = true;
            this.service.updateCharacteristic(this.Characteristic.On, true);
            clearTimeout(this.resetTimeout);
            this.resetTimeout = setTimeout(() => {
                this.active = false;
                this.service.updateCharacteristic(this.Characteristic.On, false);
                this.publishState();
            }, SCENARIO_RESET_MS);
        });
    }

    onData(_packet: string): void {}
    checkWhere(_where: string): boolean { return false; }
    destroy(): void {
        clearTimeout(this.resetTimeout);
        super.destroy();
    }
}

type SensorTypeKey = 'contact' | 'motion' | 'occupancy' | 'leak' | 'smoke' | 'co';

export class OwnContactAccessory extends OwnAccessory {
    contactState: number;
    private sensorType: SensorTypeKey;
    private sensorService: InstanceType<typeof Service>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private stateChar: any;
    private readonly protocol: NonNullable<ContactConfig['protocol']>;
    private readonly where: string;

    get who(): number { return this.protocol === 'auxiliary' ? WHO.auxiliary : WHO.CEN; }
    checkWhere(where: string): boolean { return where === this.where; }

    constructor(platform: OwnPlatformLike, accessory: PlatformAccessory, config: ContactConfig) {
        super(platform, accessory, config, 'contact');

        this.sensorType = config.sensorType ?? 'contact';
        this.protocol = config.protocol ?? 'auxiliary';
        if (!['auxiliary', 'dry-contact', 'ir'].includes(this.protocol)) throw new Error('Invalid contact protocol');
        this.where = config.where ?? (this.protocol === 'auxiliary' ? String(this.id) : `3${this.id}`);
        if (!OwnProtcol.isWhere(this.where)) throw new Error('Contact where must be an OpenWebNet address');
        this.contactState = this.Characteristic.ContactSensorState.CONTACT_DETECTED;

        // Single mapping table: sensor type → (HAP service, model name, state characteristic).
        // Adding a new sensor type is a one-line entry here.
        const SENSOR_MAP: Record<SensorTypeKey, { svc: typeof Service; model: string; char: unknown }> = {
            contact:   { svc: this.Service.ContactSensor,         model: 'ContactSensor',         char: this.Characteristic.ContactSensorState },
            motion:    { svc: this.Service.MotionSensor,          model: 'MotionSensor',          char: this.Characteristic.MotionDetected },
            occupancy: { svc: this.Service.OccupancySensor,       model: 'OccupancySensor',       char: this.Characteristic.OccupancyDetected },
            leak:      { svc: this.Service.LeakSensor,            model: 'LeakSensor',            char: this.Characteristic.LeakDetected },
            smoke:     { svc: this.Service.SmokeSensor,           model: 'SmokeSensor',           char: this.Characteristic.SmokeDetected },
            co:        { svc: this.Service.CarbonMonoxideSensor,  model: 'CarbonMonoxideSensor',  char: this.Characteristic.CarbonMonoxideDetected },
        };
        const cfg = SENSOR_MAP[this.sensorType];

        // Remove stale sensor services if sensorType changed across restarts
        for (const t of Object.keys(SENSOR_MAP) as SensorTypeKey[]) {
            if (t !== this.sensorType) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const stale = this.accessory.getService(SENSOR_MAP[t].svc as any);
                if (stale) this.accessory.removeService(stale);
            }
        }

        this.sensorService = this.initPrimaryService(cfg.svc, cfg.model, true, true);
        this.stateChar = cfg.char;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        this.sensorService.getCharacteristic(cfg.char as any)
            .onGet(() => this.mapStateForSensor(this.contactState));
    }

    snapshot(): DeviceState {
        return { ...super.snapshot(), triggered: this.contactState !== this.Characteristic.ContactSensorState.CONTACT_DETECTED };
    }

    private mapStateForSensor(rawState: number): boolean | number {
        if (this.sensorType === 'contact') {
            return rawState; // 0=DETECTED, 1=NOT_DETECTED
        }
        // For motion/occupancy: contact CLOSED (0) → no motion/no occupancy; OPEN (1) → motion/occupancy
        // For leak/smoke/co: contact CLOSED (0) → safe (NOT_DETECTED=0); OPEN (1) → alarm (DETECTED=1)
        const triggered = rawState !== this.Characteristic.ContactSensorState.CONTACT_DETECTED;
        if (this.sensorType === 'motion' || this.sensorType === 'occupancy') return triggered;
        return triggered ? 1 : 0;
    }

    setOnline(online: boolean): void {
        this.setFaultOnline(this.sensorService, online, true);
    }

    updateStatus(): void {
        this.log.info(`[${this.id}] ${this.sensorType} updateStatus`);
        this.requestStatus(`*#${this.who}*${this.where}##`);
    }

    onData(packet: string, source: OwnPacketSource = 'monitor'): void {
        const state = OwnProtcol.decodeContactState(packet, this.protocol);
        if (state && state.where === this.where) {
            if (source === 'monitor') this.statusGuard.invalidate();
            this.contactState = state.triggered ? this.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
                : this.Characteristic.ContactSensorState.CONTACT_DETECTED;
            this.log.info(`[${this.id}] ${this.sensorType} state: ${this.contactState}`);
            this.sensorService.updateCharacteristic(this.stateChar, this.mapStateForSensor(this.contactState));
            this.publishState();
        } else {
            this.log.debug('[%s] Contact ignoring packet:%s', this.id, packet);
        }
    }
}

// Eve Consumption custom characteristic UUID (watts) — supported by Eve.app for energy graphing.
const EVE_CONSUMPTION_UUID = 'E863F10D-079E-48FF-8F27-9C2605A29F52';

export class OwnEnergyAccessory extends OwnAccessory {
    watts: number;
    private asOutlet: boolean;
    private energyService: InstanceType<typeof Service>;
    private pollInterval: ReturnType<typeof setInterval>;
    private eveWattsChar: Characteristic | undefined;
    private readonly where: string;

    get who(): number { return WHO.energy; }
    checkWhere(where: string): boolean { return where === this.where; }

    constructor(platform: OwnPlatformLike, accessory: PlatformAccessory, config: EnergyConfig) {
        super(platform, accessory, config, 'energy');

        this.watts = 0;
        this.where = config.where ?? String(this.id);
        if (!OwnProtcol.isWhere(this.where)) throw new Error('Energy where must be an OpenWebNet address');
        if (!OwnProtcol.isEnergyMeterWhere(this.where)) {
            this.log.warn('[%s] Energy address "%s" is not a WHO 18 power meter (5N) or actuator (7N#0), N = 1..255; set "where" accordingly', this.id, this.where);
        }
        this.asOutlet = config.asOutlet ?? false;

        if (this.asOutlet) {
            this.energyService = this.initPrimaryService(this.Service.Outlet, 'EnergyMonitor', true, true);
            this.energyService.getCharacteristic(this.Characteristic.On)
                .onGet(() => this.watts > ENERGY_OUTLET_IN_USE_THRESHOLD_W)
                .onSet(() => { /* read-only meter — ignore writes */ });
            this.energyService.getCharacteristic(this.Characteristic.OutletInUse)
                .onGet(() => this.watts > ENERGY_OUTLET_IN_USE_THRESHOLD_W);
            // Eve custom characteristic for watts
            try {
                this.eveWattsChar = this.energyService.characteristics.find(c => c.UUID === EVE_CONSUMPTION_UUID);
                if (!this.eveWattsChar) {
                    this.eveWattsChar = this.energyService.addCharacteristic(new this.Characteristic(
                        'Eve Consumption', EVE_CONSUMPTION_UUID, {
                            format: 'float',
                            perms: ['ev', 'pr'] as Perms[],
                            unit: 'W',
                            minValue: 0, maxValue: 100000, minStep: 0.1,
                        },
                    ));
                }
            } catch (err) {
                this.log.debug('[%s] Eve consumption characteristic unavailable: %s', this.id, errorMessage(err));
            }
            // Remove a previously-registered LightSensor service if config flipped
            const existing = this.accessory.getService(this.Service.LightSensor);
            if (existing) this.accessory.removeService(existing);
        } else {
            // Legacy mode: lux-hack on LightSensor (preserves existing automations)
            this.energyService = this.initPrimaryService(this.Service.LightSensor, 'EnergyMonitor', true, true);
            this.energyService.getCharacteristic(this.Characteristic.CurrentAmbientLightLevel)
                .onGet(() => Math.max(ENERGY_MIN_LIGHT_LEVEL, this.watts));
            // Remove a previously-registered Outlet service (asOutlet flipped true→false)
            const existingOutlet = this.accessory.getService(this.Service.Outlet);
            if (existingOutlet) this.accessory.removeService(existingOutlet);
        }

        this.pollInterval = setInterval(() => {
            if (!this.destroyed && this.controller.queueSize() < ENERGY_POLL_QUEUE_THRESHOLD) this.updateStatus();
        }, ENERGY_POLL_INTERVAL_MS);
    }

    snapshot(): DeviceState {
        return { ...super.snapshot(), watts: this.watts };
    }

    setOnline(online: boolean): void {
        this.setFaultOnline(this.energyService, online, true);
    }

    destroy(): void {
        this.destroyed = true;
        clearInterval(this.pollInterval);
        this.eveWattsChar = undefined;
        super.destroy();
    }

    updateStatus(): void {
        if (this.destroyed) return;
        this.log.debug(`[${this.id}] Energy updateStatus`);
        this.requestStatus(`*#18*${this.where}*113##`);
    }

    onData(packet: string, source: OwnPacketSource = 'monitor'): void {
        if (this.destroyed) return;
        const state = OwnProtcol.decodePowerState(packet);
        if (state && state.where === this.where) {
            if (source === 'monitor') this.statusGuard.invalidate();
            this.watts = state.watts;
            this.log.debug(`[${this.id}] Energy: ${this.watts}W`);
            if (this.asOutlet) {
                const inUse = this.watts > ENERGY_OUTLET_IN_USE_THRESHOLD_W;
                this.energyService.updateCharacteristic(this.Characteristic.On, inUse);
                this.energyService.updateCharacteristic(this.Characteristic.OutletInUse, inUse);
                this.eveWattsChar?.updateValue(this.watts);
            } else {
                this.energyService.updateCharacteristic(this.Characteristic.CurrentAmbientLightLevel, Math.max(ENERGY_MIN_LIGHT_LEVEL, this.watts));
            }
            this.publishState();
        } else {
            this.log.debug('[%s] Energy: ignoring packet %s', this.id, packet);
        }
    }
}

export class OwnDoorAccessory extends OwnAccessory {
    private openCommand: string;
    private openEventCode: string | null;
    private doorbellEnabled: boolean;
    private readonly ringEvents?: ReadonlySet<string>;
    private lockService: InstanceType<typeof Service>;
    private doorbellService: InstanceType<typeof Service> | null;
    private resetTimeout: ReturnType<typeof setTimeout> | undefined;
    private currentLockState: number;

    get who(): number { return WHO.videoDoor; }

    constructor(platform: OwnPlatformLike, accessory: PlatformAccessory, config: DoorConfig) {
        super(platform, accessory, config, 'door');

        this.openCommand = config.openCommand ?? `*7*19*${this.id}##`;
        this.doorbellEnabled = config.doorbell ?? false;
        if (config.ringEvents !== undefined) {
            if (!Array.isArray(config.ringEvents) || !config.ringEvents.every(e => Number.isInteger(e) && e >= 0)) {
                throw new Error('Door ringEvents must be a list of WHO 7 event codes');
            }
            if (config.ringEvents.length > 0) this.ringEvents = new Set(config.ringEvents.map(String));
        }
        // WHO 7 defines no "call" event: WHAT 0 is only "Receive Video" (p.5).
        if (this.doorbellEnabled && !this.ringEvents) {
            this.log.warn('[%s] Doorbell has no "ringEvents": it will not ring. Press the door entry button once; '
                + 'the event code received is logged, then add it to "ringEvents".', this.id);
        }
        this.resetTimeout = undefined;
        this.doorbellService = null;
        this.currentLockState = this.Characteristic.LockCurrentState.SECURED;

        // Extract the WHO=7 event code we send when releasing the door, so we can
        // filter the gateway echo from triggering a spurious doorbell ring.
        const m = this.openCommand.match(/^\*7\*(\d+)\*/);
        this.openEventCode = m ? String(Number(m[1])) : null;

        this.lockService = this.initPrimaryService(this.Service.LockMechanism, 'Door', true);

        this.lockService.getCharacteristic(this.Characteristic.LockCurrentState)
            .onGet(() => this.currentLockState);

        this.lockService.getCharacteristic(this.Characteristic.LockTargetState)
            .onGet(() => this.currentLockState === this.Characteristic.LockCurrentState.UNSECURED
                ? this.Characteristic.LockTargetState.UNSECURED
                : this.Characteristic.LockTargetState.SECURED)
            .onSet((value: CharacteristicValue) => {
                if (value === this.Characteristic.LockTargetState.UNSECURED) return this.execute({ type: 'unlock' });
            });

        if (this.doorbellEnabled) {
            this.doorbellService = this.accessory.getService(this.Service.Doorbell)
                ?? this.accessory.addService(this.Service.Doorbell, `${this.name} Doorbell`, 'doorbell');
            this.doorbellService.getCharacteristic(this.Characteristic.ProgrammableSwitchEvent)
                .setProps({ validValues: [this.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS] });
            // HAP-NodeJS deduplicates linked services by iid.
            this.lockService.addLinkedService(this.doorbellService);
        } else {
            // Remove a previously-registered Doorbell service if the config flipped.
            // removeLinkedService first, then removeService — keeps the HAP descriptor consistent.
            const existing = this.accessory.getService(this.Service.Doorbell);
            if (existing) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const lockAny = this.lockService as any;
                if (typeof lockAny.removeLinkedService === 'function') {
                    try { lockAny.removeLinkedService(existing); } catch { /* HAP version mismatch */ }
                }
                this.accessory.removeService(existing);
            }
        }
    }

    snapshot(): DeviceState {
        return { ...super.snapshot(), locked: this.currentLockState !== this.Characteristic.LockCurrentState.UNSECURED };
    }

    protected executeDeviceCommand(command: DeviceCommand): void | Promise<void> {
        if (command.type !== 'unlock') return super.executeDeviceCommand(command);
        this.log.info(`[${this.id}] Door open`);
        return this.sendOrThrow(this.openCommand, () => {
            this.currentLockState = this.Characteristic.LockCurrentState.UNSECURED;
            this.lockService.updateCharacteristic(this.Characteristic.LockCurrentState, this.currentLockState);
            this.lockService.updateCharacteristic(this.Characteristic.LockTargetState, this.Characteristic.LockTargetState.UNSECURED);
            clearTimeout(this.resetTimeout);
            this.resetTimeout = setTimeout(() => {
                this.resetTimeout = undefined;
                this.currentLockState = this.Characteristic.LockCurrentState.SECURED;
                this.lockService.updateCharacteristic(this.Characteristic.LockTargetState, this.Characteristic.LockTargetState.SECURED);
                this.lockService.updateCharacteristic(this.Characteristic.LockCurrentState, this.currentLockState);
                this.publishState();
            }, DOOR_RESET_MS);
        });
    }

    setOnline(online: boolean): void {
        this.setFaultOnline(this.lockService, online);
    }

    checkWhere(where: string): boolean {
        return parseInt(where, 10) === this.id;
    }

    onData(packet: string): void {
        if (!this.doorbellEnabled || !this.doorbellService) return;
        // WHO 7 p.5 events may end with an empty tag: *7*<event>*<where>*##.
        // Skip our own open command's event echo to avoid firing the doorbell on user-initiated opens.
        const m = packet.match(/^\*7\*(\d+)\*(\d+)\*?##$/);
        if (!m || parseInt(m[2], 10) !== this.id) return;
        const event = String(Number(m[1]));
        if (event === this.openEventCode) {
            this.log.debug('[%s] Doorbell ignoring open echo (event=%s)', this.id, event);
            return;
        }
        if (!this.ringEvents) {
            this.log.info('[%s] Door entry event %s received; add %s to "ringEvents" if it is the doorbell', this.id, event, event);
            return;
        }
        if (!this.ringEvents.has(event)) {
            this.log.debug('[%s] Doorbell ignoring event %s (not in ringEvents)', this.id, event);
            return;
        }
        this.log.info(`[${this.id}] Doorbell ring (event=${event})`);
        this.doorbellService.updateCharacteristic(
            this.Characteristic.ProgrammableSwitchEvent,
            this.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS,
        );
        this.publish({ type: 'doorbell' });
    }

    destroy(): void {
        clearTimeout(this.resetTimeout);
        super.destroy();
    }
}
