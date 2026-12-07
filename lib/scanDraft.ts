import type { ScanFound } from './scanHelper';

export interface DraftConfig {
    lights:      Array<{ id: number; name: string }>;
    blinds:      Array<{ id: number; name: string; time: number; calibrateOnStart: false }>;
    thermostats: Array<{ id: number; zone: number; name: string }>;
    contacts:    Array<{ id: number; name: string; protocol?: 'dry-contact'; where?: string }>;
    energies:    Array<{ id: number; name: string }>;
}

/** Same defaults as auto-discovered placeholders in OwnPlatform. */
export function buildDraftConfig(found: readonly ScanFound[]): DraftConfig {
    const draft: DraftConfig = { lights: [], blinds: [], thermostats: [], contacts: [], energies: [] };
    const sorted = [...found].sort((a, b) => a.who - b.who || parseInt(a.where, 10) - parseInt(b.where, 10));
    // WHO 9 and WHO 25 contacts share one list, and HomeKit identity uses the id.
    const contactIds = new Set<number>();
    const contactId = (id: number): number => {
        while (contactIds.has(id)) id += 1000;
        contactIds.add(id);
        return id;
    };

    for (const { who, where } of sorted) {
        const id = parseInt(where, 10);
        if (isNaN(id)) continue;
        switch (who) {
            case 1:  draft.lights.push({ id, name: `Light ${id}` }); break;
            case 2:  draft.blinds.push({ id, name: `Blind ${id}`, time: 30, calibrateOnStart: false }); break;
            case 4:  draft.thermostats.push({ id, zone: id, name: `Thermostat ${id}` }); break;
            case 9:  draft.contacts.push({ id: contactId(id), name: `Contact ${id}` }); break;
            case 18: draft.energies.push({ id, name: `Energy ${id}` }); break;
            case 25: draft.contacts.push({ id: contactId(id), name: `Contact ${id}`, protocol: 'dry-contact', where }); break;
        }
    }
    return draft;
}
