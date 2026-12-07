export const WHO = {
    scenario: 0,
    light: 1,
    automation: 2,
    load: 3,
    temperature: 4,
    alarm: 5,
    auxiliary: 9,
    videoDoor: 7,
    gateway: 13,
    soundSystem: 16,
    scene: 17,
    energy: 18,
    soundDiffusion: 22,
    CEN: 25,
    diagnostic: 1000,
    autoDiagnostic: 1001,
    heatingDiagnostic: 1004,
    deviceDiagnostic: 1013,
} as const;

export type WhoValue = typeof WHO[keyof typeof WHO];
const whoValues = new Set<number>(Object.values(WHO));
export type ContactProtocol = 'auxiliary' | 'dry-contact' | 'ir';

export interface PacketInfo {
    who: WhoValue | null;
    where: string | null;
}

export interface LightState {
    where: string;
    on: boolean;
    brightness?: number;
}

export interface BlindReport {
    where: string;
    direction: 'opening' | 'closing' | 'stopped';
    /** Present only on DIM 10; 255 is explicitly unknown. */
    position?: number | null;
    /** Persistent actuator configuration (shutterInfo 12/13). */
    disabled?: boolean;
    /** The last command was not executed (shutterInfo 14), not a disable flag. */
    rejected?: boolean;
}

export class OwnProtcol {
    static isWhere(value: unknown): value is string {
        return typeof value === 'string' && /^#?\d+(?:#\d+)*$/.test(value);
    }
    /**
     * WHO 1 p.8 / WHO 2 p.10 WHERE table. Single-digit, 0 and #G addresses target
     * several devices: their state reports do not describe one accessory.
     */
    static lightingAddressScope(where: string): 'point' | 'area' | 'general' | 'group' | 'invalid' {
        const base = where.replace(/#4#(0[1-9]|1[1-5]|[1-9])$/, '');
        if (base === '0') return 'general';
        if (/^#(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/.test(base)) return 'group';
        if (/^(?:00|[1-9]|10|100)$/.test(base)) return 'area';
        if (/^(?:[1-9][1-9]|00(?:0[1-9]|1[0-5])|10(?:0[1-9]|1[0-5])|0[1-9]1[0-5])$/.test(base)) return 'point';
        return 'invalid';
    }

    /** True when a general, area or group WHO 1/2 address covers a point address on the same bus. */
    static lightingAddressCovers(target: string, point: string): boolean {
        const split = (where: string) => {
            const m = where.match(/^(.*?)(?:#4#(\d{1,2}))?$/)!;
            return { base: m[1], bus: m[2] === undefined ? '' : m[2].padStart(2, '0') };
        };
        const t = split(target);
        const p = split(point);
        const scope = OwnProtcol.lightingAddressScope(target);
        if (scope === 'general' && t.bus === '') return true;
        if (t.bus !== p.bus || OwnProtcol.lightingAddressScope(point) !== 'point') return false;
        // Group membership is configured in the devices; any point on the bus may belong.
        if (scope === 'general' || scope === 'group' || t.base === '100') return true;
        if (scope !== 'area') return false;
        const area = p.base.length === 2 ? p.base[0] : p.base.startsWith('00') || p.base.startsWith('10') ? p.base.slice(0, 2) : String(Number(p.base.slice(0, 2)));
        return area === t.base;
    }

    /** WHO 18 p.4: DIM 113 applies to power meters 5N and actuators 7N#0 (N = 1..255). */
    static isEnergyMeterWhere(where: string): boolean {
        return /^(?:5(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])|7(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])#0)$/.test(where);
    }

    static getWhoType(who: string | number): WhoValue | null {
        const whoInt = parseInt(String(who), 10);
        return whoInt === 15 ? WHO.CEN : whoValues.has(whoInt) ? whoInt as WhoValue : null;
    }

    static extractPacketInfo(packet: string): PacketInfo {
        if (!/^\*[\d#*]+##$/.test(packet)) return { who: null, where: null };
        const fields = packet.slice(1, -2).split('*');
        const dimension = fields[0].startsWith('#');
        const who = dimension ? fields[0].slice(1) : fields[0];
        if (!/^\d+$/.test(who)) return { who: null, where: null };
        return { who: OwnProtcol.getWhoType(who), where: fields[dimension ? 1 : 2] ?? null };
    }

    /** Decode absolute light state; relative/timing WHATs must not become percentages. */
    static decodeLightState(packet: string): LightState | null {
        const dimension = packet.match(/^\*#1\*([\d#]+)\*1\*(\d+)\*(\d+)##$/);
        if (dimension) {
            const level = Number(dimension[2]);
            if (level < 100 || level > 200 || Number(dimension[3]) > 255) return null;
            // WHO 1 p.5: 100 means switching off; keep the last level for the next ON.
            return level === 100 ? { where: dimension[1], on: false } : { where: dimension[1], on: true, brightness: level - 100 };
        }
        const standard = packet.match(/^\*1\*(?:1000#)?(\d+)(?:#[\d#]+)?\*([\d#]+)##$/);
        if (!standard) return null;
        const what = Number(standard[1]);
        if (what === 0 || what === 1) return { where: standard[2], on: what === 1 };
        if (what >= 2 && what <= 10) return { where: standard[2], on: true, brightness: what * 10 };
        if ((what >= 11 && what <= 18) || (what >= 20 && what <= 29)) return { where: standard[2], on: true };
        return null;
    }

    static decodeBlindReport(packet: string): BlindReport | null {
        const dimension = packet.match(/^\*#2\*([\d#]+)\*10\*(\d+)\*(\d+)\*(\d+)\*(\d+)##$/);
        if (dimension) {
            const status = Number(dimension[2]);
            const position = Number(dimension[3]);
            const priority = dimension[4];
            const info = Number(dimension[5]);
            // WHO 2 p.8-9: the priority field holds flags (0/1, p1, p2, p3) whose
            // digit encoding is unspecified. It must not hide a measured position.
            if (status < 10 || status > 14 || (position > 100 && position !== 255)
                || !(/^[01]{1,4}$/.test(priority) || Number(priority) <= 15)) return null;
            return { where: dimension[1], direction: status === 10 ? 'stopped' : status === 11 || status === 13 ? 'opening' : 'closing',
                position: position === 255 ? null : position, disabled: [12, 13].includes(info), rejected: info === 14 };
        }
        const standard = packet.match(/^\*2\*(?:1000#)?(0|1|2|10|11|12)(?:#[\d#]+)?\*([\d#]+)##$/);
        if (!standard) return null;
        const what = Number(standard[1]) % 10;
        return { where: standard[2], direction: what === 0 ? 'stopped' : what === 1 ? 'opening' : 'closing' };
    }

    static decodeContactState(packet: string, protocol: ContactProtocol): { where: string; triggered: boolean } | null {
        const fields = protocol === 'auxiliary' ? packet.match(/^\*9\*([01])\*([\d#]+)##$/)
            : packet.match(/^\*25\*(31|32)#[01]\*([\d#]+)##$/);
        if (!fields) return null;
        return { where: fields[2], triggered: protocol === 'auxiliary' ? fields[1] === '1'
            : protocol === 'ir' ? fields[1] === '31' : fields[1] === '32' };
    }

    static decodePowerState(packet: string): { where: string; watts: number } | null {
        const fields = packet.match(/^\*#18\*([\d#]+)\*113\*(\d+)##$/);
        if (!fields || !Number.isSafeInteger(Number(fields[2]))) return null;
        return { where: fields[1], watts: Number(fields[2]) };
    }

    static decodeTemperature(data: string): number {
        const m = data.match(/^([01])(\d\d)(\d)$/);
        if (!m) return 0;
        let temperature = parseInt(m[2], 10) + (parseInt(m[3], 10) / 10);
        if (m[1] !== '0') {
            temperature *= -1;
        }
        return temperature;
    }

    static encodeTemperature(data: number): string {
        if (!Number.isFinite(data)) {
            throw new RangeError(`encodeTemperature: value must be a finite number, got ${data}`);
        }
        const clamped = Math.max(-99.9, Math.min(99.9, data));
        if (clamped >= 0) {
            return '0' + String(Math.round(clamped * 10)).padStart(3, '0');
        } else {
            return '1' + String(Math.round(clamped * -10)).padStart(3, '0');
        }
    }
}
