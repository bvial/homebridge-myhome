import type { Characteristic, HapStatusError, Logging, PlatformAccessory, Service } from 'homebridge';
import type { OwnClient } from './OwnNet';
import type { ContactProtocol } from './OwnProtcol';
export type { BlindConfig } from './OwnBlindController';

export interface OwnPlatformLike {
    log: Logging;
    controller: OwnClient;
    Service: typeof Service;
    Characteristic: typeof Characteristic;
    HapStatusError: new (status: number) => HapStatusError;
    HAPStatus: Record<string, number>;
    updateAccessory?(accessory: PlatformAccessory): void;
    persistAccessory?(accessory: PlatformAccessory, immediate: boolean): void;
}

export interface BaseConfig { id: number; name?: string }
export interface LightConfig extends BaseConfig { dimmer?: boolean; where?: string }
export interface ThermostatConfig extends BaseConfig {
    zone: number;
    /** Central/zone control address; defaults to #0#<zone>. */
    where?: string;
    matterMode?: 'heat' | 'cool' | 'both';
}
export interface ScenarioConfig extends BaseConfig { where?: string; scenario?: number }
export interface ContactConfig extends BaseConfig {
    sensorType?: 'contact' | 'motion' | 'occupancy' | 'leak' | 'smoke' | 'co';
    protocol?: ContactProtocol;
    where?: string;
}
export interface EnergyConfig extends BaseConfig { asOutlet?: boolean; where?: string }
export interface DoorConfig extends BaseConfig {
    openCommand?: string;
    doorbell?: boolean;
    /** WHO 7 event codes that ring the doorbell; any event except the open echo when absent. */
    ringEvents?: number[];
}
