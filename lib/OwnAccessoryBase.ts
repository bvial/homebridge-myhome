import type { Characteristic, CharacteristicValue, HapStatusError, Logging, PlatformAccessory, Service } from 'homebridge';
import { PKT, type OwnClient } from './OwnNet';
import { PLUGIN_VERSION } from './constants';
import type { BaseConfig, OwnPlatformLike } from './OwnConfig';
import type { DeviceCommand, DeviceCommandOptions, DeviceEvent, DeviceState, OwnDevice } from './OwnDevice';
import { commandFailureCode, hapStatusForError } from './OwnCommandError';
import { OwnStatusGuard, type OwnPacketSource } from './OwnStatusGuard';
import { errorMessage, COMMAND_QUEUE_BUSY_THRESHOLD } from './utils';

/** Shared HAP lifecycle, command completion and guarded status queries. */
export class OwnAccessory implements OwnDevice {
    protected log: Logging;
    protected controller: OwnClient;
    protected Service: typeof Service;
    protected Characteristic: typeof Characteristic;
    protected HapStatusError: new (status: number) => HapStatusError;
    protected HAPStatus: Record<string, number>;
    protected platform: OwnPlatformLike;
    protected readonly statusGuard = new OwnStatusGuard();
    accessory: PlatformAccessory;
    name: string;
    protected id: number;
    protected fault = false;
    destroyed = false;
    private readonly deviceListeners = new Set<(event: DeviceEvent) => void>();
    private hapCorrection?: ReturnType<typeof setTimeout>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private charWarningListener?: (warning: any) => void;

    constructor(platform: OwnPlatformLike, accessory: PlatformAccessory, config: BaseConfig, defaultType?: string) {
        this.log = platform.log;
        this.controller = platform.controller;
        this.Service = platform.Service;
        this.Characteristic = platform.Characteristic;
        this.HapStatusError = platform.HapStatusError;
        this.HAPStatus = platform.HAPStatus;
        this.platform = platform;
        this.accessory = accessory;
        if (config.name == null) config.name = defaultType ? `${defaultType}-${config.id}` : String(config.id);
        this.name = config.name ?? '';
        this.id = config.id;
        if (!Number.isInteger(this.id) || this.id <= 0) throw new Error(`homebridge-myhome: invalid accessory id "${config.id}" — must be a positive integer`);
        const persisted = accessory.context.configuredName;
        if (typeof persisted === 'string' && persisted.length > 0) this.name = persisted;
        accessory.getService(this.Service.AccessoryInformation)!
            .setCharacteristic(this.Characteristic.Manufacturer, 'Legrand / BTicino')
            .setCharacteristic(this.Characteristic.Model, 'Accessory')
            .setCharacteristic(this.Characteristic.SerialNumber, `MyHome-${this.id}`)
            .setCharacteristic(this.Characteristic.FirmwareRevision, PLUGIN_VERSION);
        accessory.on('identify', () => { this.log.info(`[${this.id}] Identify`); });
        // PlatformAccessory forwards HAP warnings on versions which expose this event.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const events = accessory as any;
        if (typeof events.on === 'function') {
            try {
                this.charWarningListener = (warning: { type: string; message: string; characteristic?: { displayName?: string } }) => {
                    this.log.warn('[%s] HAP warn (%s) on %s: %s', this.id, warning.type, warning.characteristic?.displayName ?? '?', warning.message);
                };
                events.on('characteristic-warning', this.charWarningListener);
            } catch { /* Older HAP versions do not expose characteristic warnings. */ }
        }
    }

    setHardwareRevision(label: string): void {
        this.accessory.getService(this.Service.AccessoryInformation)?.setCharacteristic(this.Characteristic.HardwareRevision, label);
    }

    protected initPrimaryService(serviceType: typeof Service, modelName: string, withFault = false, withStatusActive = false): Service {
        this.accessory.getService(this.Service.AccessoryInformation)!.setCharacteristic(this.Characteristic.Model, modelName);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const service = this.accessory.getService(serviceType as any) ?? this.accessory.addService(serviceType as any);
        service.setPrimaryService(true);
        service.setCharacteristic(this.Characteristic.Name, this.name);
        service.setCharacteristic(this.Characteristic.ConfiguredName, this.name);
        service.getCharacteristic(this.Characteristic.ConfiguredName).onSet((value: CharacteristicValue) => {
            const name = String(value);
            if (name === this.name) return;
            this.name = name;
            this.accessory.context.configuredName = name;
            this.accessory.displayName = name;
            this.platform.updateAccessory?.(this.accessory);
            this.log.info(`[${this.id}] Renamed to "${name}"`);
            this.publishState();
        });
        if (withStatusActive) service.getCharacteristic(this.Characteristic.StatusActive).onGet(() => !this.fault);
        if (withFault) service.getCharacteristic(this.Characteristic.StatusFault).onGet(() => this.fault
            ? this.Characteristic.StatusFault.GENERAL_FAULT : this.Characteristic.StatusFault.NO_FAULT);
        return service;
    }

    protected setFaultOnline(service: Service, online: boolean, withStatusActive = false): void {
        this.statusGuard.invalidate();
        this.fault = !online;
        if (withStatusActive) service.updateCharacteristic(this.Characteristic.StatusActive, online);
        service.updateCharacteristic(this.Characteristic.StatusFault,
            online ? this.Characteristic.StatusFault.NO_FAULT : this.Characteristic.StatusFault.GENERAL_FAULT);
        this.publishState();
    }

    snapshot(): DeviceState { return { name: this.name, online: !this.fault && !this.destroyed }; }

    subscribe(listener: (event: DeviceEvent) => void): () => void {
        if (this.destroyed) return () => {};
        this.deviceListeners.add(listener);
        return () => { this.deviceListeners.delete(listener); };
    }

    protected publish(event: DeviceEvent): void {
        if (this.destroyed) return;
        for (const listener of this.deviceListeners) {
            try { listener(event); } catch (err) { this.log.warn('[%s] Device subscriber failed: %s', this.id, errorMessage(err)); }
        }
    }

    protected publishState(): void { this.publish({ type: 'state', state: this.snapshot() }); }

    execute(command: DeviceCommand, options?: DeviceCommandOptions): void | Promise<void> {
        if (this.destroyed) throw new this.HapStatusError(this.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        if (options?.signal?.aborted) throw new this.HapStatusError(this.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
        this.statusGuard.invalidate();
        if (command.type === 'identify') this.accessory.emit('identify');
        else {
            const result = this.executeDeviceCommand(command, options);
            this.publish({ type: 'command', command });
            if (result) return result;
        }
        this.publishState();
    }

    protected executeDeviceCommand(_command: DeviceCommand, _options?: DeviceCommandOptions): void | Promise<void> {
        throw new this.HapStatusError(this.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
    }

    protected setFromHap(command: DeviceCommand): Promise<void> {
        const result = this.execute(command);
        return Promise.resolve(result).then(() => {
            if (this.destroyed) return;
            clearTimeout(this.hapCorrection);
            this.hapCorrection = setTimeout(() => {
                this.hapCorrection = undefined;
                if (!this.destroyed) this.refreshHapState();
            }, 0);
        });
    }

    protected refreshHapState(): void {}
    protected get commandKey(): string { return `${this.who}:${this.id}`; }

    protected sendOrThrow(command: string, onAck: () => void = () => {}, onStarted?: () => void, options?: DeviceCommandOptions): Promise<void> {
        if (this.controller.queueSize() >= COMMAND_QUEUE_BUSY_THRESHOLD) {
            this.log.warn('[%s] Command dropped (queue full): %s', this.id, command);
            throw new this.HapStatusError(this.HAPStatus.RESOURCE_BUSY);
        }
        let resolve!: () => void;
        let reject!: (error: unknown) => void;
        const result = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
        let settled = false;
        const queued = this.controller.sendCommand({
            command, log: this.log, serialKey: this.commandKey, signal: options?.signal,
            started: () => { this.statusGuard.invalidate(); onStarted?.(); },
            done: (packet, _index, failure) => {
                if (settled) return;
                settled = true;
                this.statusGuard.invalidate();
                if (this.destroyed || packet !== PKT.ACK) {
                    if (failure === 'cancelled') this.log.debug('[%s] Command cancelled: %s', this.id, command);
                    else this.log.warn('[%s] Command failed (%s): %s', this.id, failure ?? 'gateway rejected or disconnected', command);
                    reject(new this.HapStatusError(hapStatusForError(commandFailureCode(failure), this.HAPStatus)));
                    return;
                }
                try { onAck(); this.publishState(); resolve(); } catch (err) { reject(err); }
            },
        });
        if (!queued) {
            this.log.warn('[%s] Command rejected (queue saturated): %s', this.id, command);
            throw new this.HapStatusError(this.HAPStatus.RESOURCE_BUSY);
        }
        return result;
    }

    protected requestStatus(command: string, done?: () => void): boolean {
        if (this.destroyed) return false;
        return this.controller.sendCommand({ command, log: this.log, done,
            packet: this.statusGuard.capture(packet => this.onData(packet, 'status')) });
    }

    updateStatus(): void { this.log.info(`[${this.id}] Accessory updateStatus`); }
    onData(packet: string, _source: OwnPacketSource = 'monitor'): void { this.log.debug('OwnAccessory.OnData', packet); }
    checkWhere(where: string): boolean { return where === String(this.id); }
    get who(): number | null { return null; }

    setOnline(online: boolean): void { this.statusGuard.invalidate(); this.fault = !online; this.publishState(); }

    destroy(): void {
        this.destroyed = true;
        this.statusGuard.invalidate();
        clearTimeout(this.hapCorrection);
        this.deviceListeners.clear();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const events = this.accessory as any;
        if (this.charWarningListener && typeof events.off === 'function') {
            try { events.off('characteristic-warning', this.charWarningListener); } catch { /* Optional HAP warning forwarding. */ }
        }
        this.charWarningListener = undefined;
        this.accessory.removeAllListeners('identify');
    }
}
