import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PlatformAccessory } from 'homebridge';
import { OwnContactAccessory, OwnEnergyAccessory, type OwnPlatformLike } from '../lib/OwnAccessory';
import { makeMockAccessory, makeMockPlatform } from './helpers';
import type { CommandParams } from '../lib/OwnNet';

describe('Shared status query guard', () => {
    for (const kind of ['contact', 'energy'] as const) {
        it(`does not overwrite a new ${kind} event with an older query reply`, t => {
            const platform = makeMockPlatform();
            const accessory = makeMockAccessory(); accessory.addService('AccessoryInformation');
            const device = kind === 'contact'
                ? new OwnContactAccessory(platform as unknown as OwnPlatformLike, accessory as unknown as PlatformAccessory, { id: 1, protocol: 'dry-contact' })
                : new OwnEnergyAccessory(platform as unknown as OwnPlatformLike, accessory as unknown as PlatformAccessory, { id: 51 });
            t.after(() => device.destroy());
            device.updateStatus();
            const query = platform.sendCommandSpy.calls[0][0] as CommandParams;
            device.onData(kind === 'contact' ? '*25*32#1*31##' : '*#18*51*113*0##');
            query.packet?.(kind === 'contact' ? '*25*31#0*31##' : '*#18*51*113*500##');
            assert.equal(kind === 'contact' ? device.snapshot().triggered : device.snapshot().watts, kind === 'contact' ? true : 0);
        });
    }
});
