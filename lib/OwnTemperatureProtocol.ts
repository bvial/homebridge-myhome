import { OwnProtcol, WHO } from './OwnProtcol';
import type { DeviceMode } from './OwnDevice';

/** WHO 4 §1.2: a numeric probe and its central control address have distinct roles. */
export function temperatureAddresses(config: { id: number; zone: number; where?: string }): { probe: string; control: string } {
    return { probe: String(config.id), control: config.where ?? `#0#${config.zone}` };
}

/** WHO 4 §1.5.8: one actuator N (1..9) of zone Z (0..99), not a group or probe. */
export function temperatureActuatorAddress(where: string): { zone: number; actuator: number } | null {
    const match = where.match(/^(\d{1,2})#([1-9])$/);
    return match ? { zone: Number(match[1]), actuator: Number(match[2]) } : null;
}

export type TemperatureReport = { where: string } & (
    { kind: 'temperature'; value: number }
    | { kind: 'setpoint'; value: number; mode?: 'heat' | 'cool' }
    | { kind: 'activity'; mode: 'off' | 'heat' | 'cool' }
    | { kind: 'actuator'; zone: number; actuator: number; active: boolean }
    | { kind: 'mode'; mode: DeviceMode; temperature?: number; season?: 'heat' | 'cool' }
    | { kind: 'manual-generic'; temperature?: number }
    | { kind: 'season'; mode: 'heat' | 'cool' }
    | { kind: 'diagnostic'; value: string }
);

/** WHO 4 §1.4.1: writes use 0.5°C steps; measurements retain 0.1°C precision. */
export function normalizeSetpoint(value: number): number {
    if (!Number.isFinite(value) || value < 5 || value > 30) throw new RangeError('Setpoint must be in 5..30°C');
    return Math.round(value * 2) / 2;
}

export function manualTemperatureCommand(where: string, value: number, mode: 'heat' | 'cool' | 'generic'): { command: string; temperature: number } {
    const temperature = normalizeSetpoint(value);
    return { temperature, command: `*#4*${where}*#14*${OwnProtcol.encodeTemperature(temperature)}*${mode === 'heat' ? 1 : mode === 'cool' ? 2 : 3}##` };
}

export function temperatureModeCommand(where: string, mode: 'off' | 'auto'): string {
    const what = mode === 'off' ? 303 : /^#[1-9]\d*$/.test(where) ? 311 : 3100;
    return `*4*${what}*${where}##`;
}

const offModes = new Set([102, 202, 302, 103, 203, 303]);
/** Central system-status WHATs (§1.1, §1.7.2) that describe neither mode nor season. */
const centralDiagnostics = new Set([20, 21, 22, 23, 24, 30, 31, 40, 3000, 3100]);

/** §1.1 scheduled families: holiday plans, vacation days (xxx = 0..999) and memo scenarios. */
function scheduledSeason(what: number): 'heat' | 'cool' | 'generic' | undefined {
    if (what === 111 || what === 115 || (what >= 1101 && what <= 1103) || (what >= 1201 && what <= 1216) || (what >= 13000 && what <= 13999)) return 'heat';
    if (what === 211 || what === 215 || (what >= 2101 && what <= 2103) || (what >= 2201 && what <= 2216) || (what >= 23000 && what <= 23999)) return 'cool';
    if (what === 311 || what === 315 || (what >= 3101 && what <= 3103) || (what >= 3201 && what <= 3216) || (what >= 33000 && what <= 33999)) return 'generic';
    return undefined;
}
const activeValves = new Set(['1', '2', '6', '7', '8']);

/** Pure decoder: callers apply a report only after checking its exact WHERE. */
export function decodeTemperatureReport(packet: string): TemperatureReport | null {
    const { who, where } = OwnProtcol.extractPacketInfo(packet);
    if (who !== WHO.temperature || !where || !OwnProtcol.isWhere(where)) return null;
    const fields = packet.slice(1, -2).split('*');
    if (fields[0] === '#4') {
        const [, , dimension, value, extra] = fields;
        const temperature = /^[01]\d{3}$/.test(value ?? '') ? OwnProtcol.decodeTemperature(value) : undefined;
        switch (dimension) {
            case '0':
                if (temperature !== undefined && (fields.length === 4 || (fields.length === 5 && /^[123]$/.test(extra)))) {
                    return { kind: 'temperature', where, value: temperature };
                }
                break;
            case '14':
                if (temperature !== undefined && fields.length === 5 && /^[123]$/.test(extra)) {
                    return { kind: 'setpoint', where, value: temperature, mode: extra === '1' ? 'heat' : extra === '2' ? 'cool' : undefined };
                }
                break;
            case '19':
                if (fields.length === 5 && /^[0-8]$/.test(value) && /^[0-8]$/.test(extra)) {
                    return { kind: 'activity', where, mode: activeValves.has(extra) ? 'heat' : activeValves.has(value) ? 'cool' : 'off' };
                }
                break;
            case '12':
                if (temperature !== undefined && fields.length === 5 && extra === '3') return { kind: 'diagnostic', where, value: `temperature with local offset: ${temperature}` };
                break;
            case '13':
                if (fields.length === 4 && /^(00|01|11|02|12|03|13|0?4|0?5)$/.test(value)) return { kind: 'diagnostic', where, value: `DIM 13: ${value}` };
                break;
            case '20':
                if (fields.length === 4 && /^[0-9]$/.test(value)) {
                    const actuator = temperatureActuatorAddress(where);
                    if (actuator) return { kind: 'actuator', where, ...actuator, active: activeValves.has(value) || value === '9' };
                    if (/^\d{1,2}#0$/.test(where)) return { kind: 'diagnostic', where, value: `DIM 20 group: ${value}` };
                }
                break;
        }
        return null;
    }
    if (fields.length !== 3) return null;
    const [whatText, temperatureText] = fields[1].split('#');
    if (!/^\d+$/.test(whatText)) return null;
    const what = Number(whatText);
    // Probe season/status does not establish either central programme mode or valve activity.
    if (!where.startsWith('#')) {
        if (temperatureText !== undefined) return null;
        if (what === 0 || what === 1) return { kind: 'season', where, mode: what === 1 ? 'heat' : 'cool' };
        // §1.5.6: antifreeze only runs in heating, thermal protection only in conditioning.
        if (what === 102 || what === 202) return { kind: 'season', where, mode: what === 102 ? 'heat' : 'cool' };
        return [302, 303, 3100].includes(what) ? { kind: 'diagnostic', where, value: `probe mode: ${what}` } : null;
    }
    if (temperatureText !== undefined) {
        if (/^(110|210)#[01]\d{3}$/.test(fields[1])) {
            return { kind: 'mode', where, mode: what === 110 ? 'heat' : 'cool', temperature: OwnProtcol.decodeTemperature(temperatureText) };
        }
        if (/^310#[01]\d{3}$/.test(fields[1])) return { kind: 'manual-generic', where, temperature: OwnProtcol.decodeTemperature(temperatureText) };
        // §1.6.13-16: holiday plan 115#P and vacation 13xxx#P carry the program resumed afterwards.
        if (/^\d+#\d{1,4}$/.test(fields[1]) && (what === 115 || what === 215 || what === 315 || (what >= 13000 && what <= 33999))) {
            const season = scheduledSeason(what);
            if (season) return { kind: 'mode', where, mode: 'auto', ...(season !== 'generic' ? { season } : {}) };
        }
        return null;
    }
    if (offModes.has(what)) {
        const season = what < 200 ? 'heat' : what < 300 ? 'cool' : undefined;
        return { kind: 'mode', where, mode: 'off', ...(season ? { season } : {}) };
    }
    // §1.1: WHAT 0/1 name the season only. Central addresses are not listed for
    // them (§1.7.1-2); never treat them as a manual mode.
    if (what === 0 || what === 1) return { kind: 'season', where, mode: what === 1 ? 'heat' : 'cool' };
    const season = scheduledSeason(what);
    if (season) return { kind: 'mode', where, mode: 'auto', ...(season !== 'generic' ? { season } : {}) };
    if (what === 310) return { kind: 'manual-generic', where };
    if (what === 110) return { kind: 'mode', where, mode: 'heat' };
    if (what === 210) return { kind: 'mode', where, mode: 'cool' };
    return centralDiagnostics.has(what) ? { kind: 'diagnostic', where, value: `central mode: ${what}` } : null;
}
