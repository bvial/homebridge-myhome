import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';
import { OwnAccessory } from './OwnAccessoryBase';
import type { OwnPlatformLike, ThermostatConfig } from './OwnConfig';
import { OwnStatusGuard, type OwnPacketSource } from './OwnStatusGuard';
import { WHO } from './OwnProtcol';
import type { DeviceCommand, DeviceMode, DeviceState } from './OwnDevice';
import { decodeTemperatureReport, manualTemperatureCommand, temperatureActuatorAddress, temperatureAddresses, temperatureModeCommand } from './OwnTemperatureProtocol';

type ThermostatControlMode = DeviceMode | 'generic';
const SEASON_QUERY_ATTEMPTS = 3;
const SEASON_QUERY_RETRY_MS = 1000;

interface ThermostatWrite {
    mode: ThermostatControlMode;
    temperature?: number;
    signal: AbortSignal;
    sequence: number;
    modeRevision: number;
    temperatureRevision: number;
    echoed: boolean;
    expires: number;
}

export class OwnThermostatAccessory extends OwnAccessory {
    zone: number;
    address: string;
    readonly probeAddress: string;
    temperature = 0;
    /** False until the probe reports a measurement; Matter then publishes null instead of 0 °C. */
    private temperatureKnown = false;
    targetTemperature = 20;
    /** Last gateway/user setpoint inside 5..30; OFF zones may report 0, which must not seed a mode switch. */
    private lastValidSetpoint = 20;
    heatingCoolingState: number;
    targetHeatingCoolingState: number;
    displayUnits: number;
    private targetModeKnown = false;
    private pendingMode?: { value: DeviceMode };
    private modeRevision = 0;
    private temperatureRevision = 0;
    private writeSequence = 0;
    private season?: 'heat' | 'cool';
    private genericManual = false;
    private readonly actuators = new Map<number, boolean>();
    /** DIM 19 identifies both valve modes for the whole zone; prefer it when available. */
    private valveMode?: 'off' | 'heat' | 'cool';
    private readonly valveGuard = new OwnStatusGuard();
    private valveQueryPending = false;
    private valveQueryDirty = false;
    private seasonQueryPending = false;
    private readonly seasonGuard = new OwnStatusGuard();
    private seasonQueryAttempts = 0;
    private seasonRetry?: ReturnType<typeof setTimeout>;
    private intent = new AbortController();
    private writes: ThermostatWrite[] = [];
    private thermostatService: Service;
    private temperatureSensorService: Service;

    get who(): number { return WHO.temperature; }

    constructor(platform: OwnPlatformLike, accessory: PlatformAccessory, config: ThermostatConfig) {
        super(platform, accessory, config, 'thermostat');
        if (!Number.isInteger(config.zone) || config.zone <= 0) {
            throw new Error(`homebridge-myhome: thermostat id=${config.id} requires a positive integer "zone"`);
        }
        this.zone = config.zone;
        const addresses = temperatureAddresses(config);
        // WHO 4 §1.2 lists #0 (central unit) and #1..#99 (zone via central unit);
        // #0#<zone> is the 4-zone central-unit convention kept for compatibility.
        if (config.where === undefined) this.log.debug('[%s] Thermostat control address defaults to %s; 99-zone central units use "where": "#%s"', this.id, addresses.control, config.zone);
        this.address = addresses.control;
        this.probeAddress = addresses.probe;
        if (!/^#\d+(?:#\d+)?$/.test(this.address)) throw new Error('Thermostat where must be a central or zone address beginning with #');
        this.heatingCoolingState = this.Characteristic.CurrentHeatingCoolingState.OFF;
        this.targetHeatingCoolingState = this.Characteristic.TargetHeatingCoolingState.OFF;
        this.displayUnits = this.Characteristic.TemperatureDisplayUnits.CELSIUS;
        this.thermostatService = this.initPrimaryService(this.Service.Thermostat, 'Thermostat', true);
        this.temperatureSensorService = accessory.getService(this.Service.TemperatureSensor)
            ?? accessory.addService(this.Service.TemperatureSensor, `${this.name} Temperature`, 'temperature');
        this.temperatureSensorService.getCharacteristic(this.Characteristic.CurrentTemperature)
            .setProps({ minValue: -50, maxValue: 50, minStep: 0.1 }).onGet(() => this.temperature);
        this.thermostatService.addLinkedService(this.temperatureSensorService);
        this.thermostatService.getCharacteristic(this.Characteristic.CurrentHeatingCoolingState).onGet(() => {
            if (this.activityMode() === undefined) throw new this.HapStatusError(this.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
            return this.heatingCoolingState;
        });
        const target = this.Characteristic.TargetHeatingCoolingState;
        this.thermostatService.getCharacteristic(target)
            .setProps({ validValues: [target.OFF, target.HEAT, target.COOL, target.AUTO] })
            .onGet(() => {
                if (this.genericManual && !this.season) throw new this.HapStatusError(this.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
                return this.targetHeatingCoolingState;
            })
            .onSet(value => this.setFromHap({ type: 'mode', value: this.modeFromHap(value as number) }));
        this.thermostatService.getCharacteristic(this.Characteristic.CurrentTemperature)
            .setProps({ minValue: -50, maxValue: 50, minStep: 0.1 }).onGet(() => this.temperature);
        this.thermostatService.getCharacteristic(this.Characteristic.TargetTemperature)
            .setProps({ minValue: 5, minStep: 0.5, maxValue: 30 }).onGet(() => this.targetTemperature)
            .onSet((value: CharacteristicValue) => this.setFromHap({ type: 'temperature', value: value as number }));
        this.thermostatService.getCharacteristic(this.Characteristic.TemperatureDisplayUnits)
            .onGet(() => this.displayUnits).onSet(value => { this.displayUnits = value as number; });
    }

    private modeFromHap(value: number): DeviceMode {
        const target = this.Characteristic.TargetHeatingCoolingState;
        return value === target.HEAT ? 'heat' : value === target.COOL ? 'cool' : value === target.AUTO ? 'auto' : 'off';
    }

    snapshot(): DeviceState {
        return { ...super.snapshot(), temperature: this.temperatureKnown ? this.temperature : undefined, targetTemperature: this.targetTemperature,
            mode: this.genericManual && !this.season ? undefined : this.modeFromHap(this.targetHeatingCoolingState),
            activeMode: this.activityMode() };
    }

    private anyActuatorActive(): boolean { return [...this.actuators.values()].some(active => active); }

    private activityMode(): 'off' | 'heat' | 'cool' | undefined {
        if (this.valveMode !== undefined) return this.valveMode;
        if (this.actuators.size) return this.anyActuatorActive() ? this.season : 'off';
        return this.heatingCoolingState === this.Characteristic.CurrentHeatingCoolingState.HEAT ? 'heat'
            : this.heatingCoolingState === this.Characteristic.CurrentHeatingCoolingState.COOL ? 'cool' : 'off';
    }

    private refreshActivity(): void {
        if (!this.actuators.size && this.valveMode === undefined) return;
        const mode = this.activityMode();
        if (mode === undefined) {
            this.thermostatService.getCharacteristic(this.Characteristic.CurrentHeatingCoolingState)
                .updateValue(new this.HapStatusError(this.HAPStatus.SERVICE_COMMUNICATION_FAILURE));
            this.publishState();
        } else {
            const current = this.Characteristic.CurrentHeatingCoolingState;
            this.updateCharacteristicCurrentHeatingCoolingState(mode === 'heat' ? current.HEAT : mode === 'cool' ? current.COOL : current.OFF);
        }
    }

    /** A single output cannot replace a known whole-zone DIM 19 summary. Refresh it instead. */
    private requestValveActivity(): void {
        if (this.destroyed || this.fault || this.valveMode === undefined) return;
        if (this.valveQueryPending) { this.valveQueryDirty = true; return; }
        this.valveQueryPending = true;
        const done = () => {
            this.valveQueryPending = false;
            if (this.valveQueryDirty) {
                this.valveQueryDirty = false;
                this.requestValveActivity();
            }
        };
        const queued = this.controller.sendCommand({
            command: `*#4*${this.probeAddress}*19##`, log: this.log, priority: 'background',
            shouldSend: () => !this.destroyed && !this.fault && this.valveMode !== undefined,
            packet: this.valveGuard.capture(packet => {
                const report = decodeTemperatureReport(packet);
                if (report?.kind === 'activity' && report.where === this.probeAddress) this.onData(packet, 'status');
            }),
            done,
        });
        if (!queued) done();
    }

    protected refreshHapState(): void {
        const target = this.thermostatService.getCharacteristic(this.Characteristic.TargetHeatingCoolingState);
        if (this.genericManual && !this.season) target.updateValue(new this.HapStatusError(this.HAPStatus.SERVICE_COMMUNICATION_FAILURE));
        else target.updateValue(this.targetHeatingCoolingState);
        this.thermostatService.updateCharacteristic(this.Characteristic.TargetTemperature, this.targetTemperature);
    }

    private sendThermostat(packet: string, mode: ThermostatControlMode, temperature?: number): Promise<void> {
        const write: ThermostatWrite = { mode, temperature, signal: this.intent.signal, sequence: 0,
            modeRevision: this.modeRevision, temperatureRevision: this.temperatureRevision, echoed: false, expires: Infinity };
        this.writes = this.writes.filter(w => w.expires >= Date.now());
        this.writes.push(write);
        let result: Promise<void>;
        try {
            result = this.sendOrThrow(packet, () => {
                if (write.signal.aborted) return;
                if (write.modeRevision === this.modeRevision) this.setObservedMode(mode);
                if (temperature !== undefined && write.temperatureRevision === this.temperatureRevision) this.updateCharacteristicTargetTemperature(temperature);
            }, () => {
                write.sequence = ++this.writeSequence;
                write.modeRevision = this.modeRevision;
                write.temperatureRevision = this.temperatureRevision;
            }, { signal: write.signal });
        } catch (err) {
            write.expires = 0;
            throw err;
        }
        return result.then(() => { write.expires = Date.now() + 1000; }, err => { write.expires = 0; throw err; });
    }

    private setObservedMode(mode: ThermostatControlMode): void {
        if (mode === 'generic') {
            if (!this.genericManual) this.resetSeasonQuery();
            this.genericManual = true;
            this.targetModeKnown = true;
            if (this.season) this.showGenericSeason();
            else {
                this.refreshHapState();
                this.publishState();
                this.ensureSeasonQuery();
            }
            this.refreshActivity();
            return;
        }
        this.resetSeasonQuery();
        this.genericManual = false;
        if (mode === 'heat' || mode === 'cool') this.season = mode;
        const target = this.Characteristic.TargetHeatingCoolingState;
        this.updateCharacteristicTargetHeatingCoolingState(mode === 'heat' ? target.HEAT
            : mode === 'cool' ? target.COOL : mode === 'auto' ? target.AUTO : target.OFF);
        this.refreshActivity();
    }

    private observeMode(mode: ThermostatControlMode, temperature?: number, season?: 'heat' | 'cool', source: OwnPacketSource = 'monitor'): void {
        this.writes = this.writes.filter(w => w.expires >= Date.now());
        const echo = this.writes.find(w => w.sequence > 0 && !w.echoed && w.mode === mode
            && (temperature === undefined || temperature === w.temperature));
        if (echo) {
            echo.echoed = true;
            if (echo.sequence < this.writeSequence || echo.signal.aborted) return;
        } else {
            this.intent.abort();
            this.intent = new AbortController();
            this.pendingMode = undefined;
            // A repeated status snapshot is not a new control action. In
            // particular it must not invalidate a concurrent season lookup.
            if (mode !== 'generic' || !this.genericManual || source === 'monitor') this.resetSeasonQuery();
        }
        this.modeRevision++;
        if (season) this.season = season;
        this.setObservedMode(mode);
        if (temperature !== undefined) {
            this.temperatureRevision++;
            this.updateCharacteristicTargetTemperature(temperature);
        }
    }

    private observeSeason(season: 'heat' | 'cool'): void {
        this.resetSeasonQuery();
        this.season = season;
        this.showGenericSeason();
        this.refreshActivity();
    }

    private showGenericSeason(): void {
        if (this.genericManual) {
            const target = this.Characteristic.TargetHeatingCoolingState;
            this.updateCharacteristicTargetHeatingCoolingState(this.season === 'heat' ? target.HEAT : target.COOL);
        }
    }

    private resetSeasonQuery(): void {
        this.seasonGuard.invalidate();
        clearTimeout(this.seasonRetry);
        this.seasonRetry = undefined;
        this.seasonQueryAttempts = 0;
    }

    private needsSeason(): boolean {
        return !this.destroyed && !this.fault && !this.season && !this.pendingMode
            && (this.genericManual || (this.valveMode === undefined && this.anyActuatorActive()));
    }

    private ensureSeasonQuery(): void {
        if (!this.needsSeason() || this.seasonQueryPending || this.seasonRetry || this.seasonQueryAttempts >= SEASON_QUERY_ATTEMPTS) return;
        this.seasonQueryAttempts++;
        this.seasonQueryPending = true;
        let finished = false;
        const done = () => {
            if (finished) return;
            finished = true;
            this.seasonQueryPending = false;
            if (!this.needsSeason()) return;
            if (this.seasonQueryAttempts < SEASON_QUERY_ATTEMPTS) {
                this.seasonRetry = setTimeout(() => { this.seasonRetry = undefined; this.ensureSeasonQuery(); }, SEASON_QUERY_RETRY_MS);
            } else {
                this.log.warn('[%s] Season is still unknown after %s status requests', this.id, SEASON_QUERY_ATTEMPTS);
            }
        };
        // Temperature/offset samples may become stale independently of the
        // season. Only the dedicated season callback uses the narrower guard.
        const statePacket = this.statusGuard.capture(packet => this.onData(packet, 'status'));
        const seasonPacket = this.seasonGuard.capture(packet => {
            const report = decodeTemperatureReport(packet);
            if (this.needsSeason() && report?.kind === 'season') this.observeSeason(report.mode);
        });
        const queued = this.controller.sendCommand({
            command: `*#4*${this.probeAddress}##`, log: this.log, priority: 'background',
            shouldSend: () => this.needsSeason(),
            packet: packet => {
                const report = decodeTemperatureReport(packet);
                if (report?.where !== this.probeAddress) return;
                if (report.kind === 'season') seasonPacket(packet);
                else statePacket(packet);
            },
            done,
        });
        if (!queued) done();
    }

    protected executeDeviceCommand(command: DeviceCommand): void | Promise<void> {
        if (command.type === 'mode') {
            this.resetSeasonQuery();
            const mode = command.value;
            const manual = mode === 'heat' || mode === 'cool' ? manualTemperatureCommand(this.address, this.lastValidSetpoint, mode) : undefined;
            const packet = manual?.command ?? temperatureModeCommand(this.address, mode as 'off' | 'auto');
            // HomeKit can submit mode and setpoint together; remember the queued intent.
            const pending = { value: mode };
            const previous = this.pendingMode;
            this.pendingMode = pending;
            try {
                return this.sendThermostat(packet, mode, manual?.temperature).finally(() => {
                    if (this.pendingMode === pending) this.pendingMode = undefined;
                    this.ensureSeasonQuery();
                });
            } catch (err) {
                this.pendingMode = previous;
                this.ensureSeasonQuery();
                throw err;
            }
        }
        if (command.type === 'temperature') {
            if (!Number.isFinite(command.value) || command.value < 5 || command.value > 30) throw new this.HapStatusError(this.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
            const mode = this.pendingMode?.value ?? (this.genericManual ? 'generic' : this.snapshot().mode);
            if (mode !== 'heat' && mode !== 'cool' && mode !== 'generic') throw new this.HapStatusError(this.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
            const manual = manualTemperatureCommand(this.address, command.value, mode);
            return this.sendThermostat(manual.command, mode, manual.temperature);
        }
        return super.executeDeviceCommand(command);
    }

    setOnline(online: boolean): void {
        if (!online) {
            this.resetSeasonQuery();
            this.valveGuard.invalidate();
            this.valveQueryDirty = false;
            this.actuators.clear();
            this.valveMode = undefined;
        }
        this.setFaultOnline(this.thermostatService, online);
        if (online) this.ensureSeasonQuery();
    }

    updateStatus(): void {
        this.log.info(`[${this.id}] Thermostat updateStatus`);
        if (this.writes.some(write => write.expires === Infinity)) return;
        this.requestStatus(`*#4*${this.address}##`);
        if (this.needsSeason()) this.ensureSeasonQuery();
        else this.requestStatus(`*#4*${this.probeAddress}##`);
    }

    checkWhere(where: string): boolean {
        return where === this.address || where === this.probeAddress || temperatureActuatorAddress(where)?.zone === this.zone;
    }

    updateCharacteristicCurrentTemperature(value: number): void {
        this.log.info('[%s] update CurrentTemperature (%s)', this.id, value);
        this.temperatureKnown = true;
        this.temperature = value;
        this.thermostatService.updateCharacteristic(this.Characteristic.CurrentTemperature, value);
        this.temperatureSensorService.updateCharacteristic(this.Characteristic.CurrentTemperature, value);
        this.publishState();
    }

    updateCharacteristicTargetTemperature(value: number): void {
        this.log.info('[%s] update TargetTemperature (%s)', this.id, value);
        if (Number.isFinite(value) && value >= 5 && value <= 30) this.lastValidSetpoint = value;
        this.targetTemperature = Math.min(30, Math.max(5, value));
        this.thermostatService.updateCharacteristic(this.Characteristic.TargetTemperature, this.targetTemperature);
        this.publishState();
    }

    updateCharacteristicTargetHeatingCoolingState(value: number): void {
        this.log.info('[%s] update TargetHeatingCoolingState (%s)', this.id, value);
        this.targetHeatingCoolingState = value;
        this.targetModeKnown = true;
        this.thermostatService.updateCharacteristic(this.Characteristic.TargetHeatingCoolingState, value);
        this.publishState();
    }

    updateCharacteristicCurrentHeatingCoolingState(value: number): void {
        this.log.info('[%s] update CurrentHeatingCoolingState (%s)', this.id, value);
        this.heatingCoolingState = value;
        this.thermostatService.updateCharacteristic(this.Characteristic.CurrentHeatingCoolingState, value);
        this.publishState();
    }

    onData(packet: string, source: OwnPacketSource = 'monitor'): void {
        const report = decodeTemperatureReport(packet);
        if (!report || (report.kind === 'actuator' ? report.zone !== this.zone
            : report.where !== this.address && report.where !== this.probeAddress)) {
            this.log.debug('[%s] Thermostat ignoring packet: %s', this.id, packet);
            return;
        }
        if (source === 'monitor') this.statusGuard.invalidate();
        switch (report.kind) {
            case 'temperature': this.updateCharacteristicCurrentTemperature(report.value); break;
            case 'setpoint':
                this.temperatureRevision++;
                this.updateCharacteristicTargetTemperature(report.value);
                if (this.genericManual && report.mode) this.observeSeason(report.mode);
                // A passive setpoint can seed startup state but cannot override a known mode.
                if (!this.targetModeKnown && !this.pendingMode && this.targetHeatingCoolingState === this.Characteristic.TargetHeatingCoolingState.OFF && report.mode) {
                    this.setObservedMode(report.mode);
                }
                break;
            case 'mode': this.observeMode(report.mode, report.temperature, report.season, source); break;
            case 'manual-generic': this.observeMode('generic', report.temperature, undefined, source); break;
            case 'season': this.observeSeason(report.mode); break;
            case 'actuator':
                if (source === 'monitor') this.valveGuard.invalidate();
                this.actuators.set(report.actuator, report.active);
                this.refreshActivity();
                this.requestValveActivity();
                if (!this.genericManual && !this.anyActuatorActive()) this.resetSeasonQuery();
                else this.ensureSeasonQuery();
                break;
            case 'activity': {
                if (source === 'monitor') this.valveGuard.invalidate();
                this.valveMode = report.mode;
                this.valveQueryDirty = false;
                this.refreshActivity();
                break;
            }
            case 'diagnostic': this.log.debug('[%s] Thermostat %s', this.id, report.value); break;
        }
    }

    destroy(): void {
        this.resetSeasonQuery();
        this.valveGuard.invalidate();
        this.valveQueryDirty = false;
        this.intent.abort();
        super.destroy();
    }
}
