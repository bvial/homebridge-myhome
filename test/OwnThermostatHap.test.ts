import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Accessory, Characteristic, HapStatusError, Service, uuid } from '@homebridge/hap-nodejs';
import type { PlatformAccessory } from 'homebridge';
import { OwnThermostatAccessory, type OwnPlatformLike } from '../lib/OwnAccessory';
import { makeMockClient, makeMockPlatform } from './helpers';
import { PKT } from '../lib/OwnNet';

function fixture(t: TestContext, connectImmediately = true) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const mock = makeMockPlatform();
    const network = makeMockClient(mock.log, connectImmediately);
    const platform = { ...mock, Service, Characteristic, HapStatusError, controller: network.client };
    const accessory = Object.assign(new Accessory('Thermostat', uuid.generate(t.name)), { context: {} });
    const device = new OwnThermostatAccessory(platform as unknown as OwnPlatformLike, accessory as unknown as PlatformAccessory, { id: 1, zone: 1 });
    t.after(() => { device.destroy(); network.client.destroy(); });
    const service = accessory.getService(Service.Thermostat)!;
    return { ...network, device,
        activity: service.getCharacteristic(Characteristic.CurrentHeatingCoolingState),
        mode: service.getCharacteristic(Characteristic.TargetHeatingCoolingState),
        temperature: service.getCharacteristic(Characteristic.TargetTemperature),
    };
}

describe('Thermostat bus precedence and cancellation', () => {
    it('projects the captured actuator ON/OFF reports without changing the central mode or setpoint', async t => {
        const f = fixture(t);
        f.device.onData('*#4*1*0*0203##');
        f.device.onData('*4*110#0220*#0#1##');
        f.device.onData('*4*1*1##');
        f.device.onData('*#4*1#1*20*1##');
        assert.equal(f.device.snapshot().activeMode, 'heat');
        assert.equal(f.activity.value, Characteristic.CurrentHeatingCoolingState.HEAT);
        assert.equal(await f.activity.handleGetRequest(), Characteristic.CurrentHeatingCoolingState.HEAT);
        f.device.onData('*4*1101*#0#1##');
        f.device.onData('*#4*1*14*0200*3##');
        assert.equal(f.device.snapshot().activeMode, 'heat', 'programme selection is not an actuator OFF');
        f.device.onData('*#4*1#1*20*0##');
        assert.equal(f.device.snapshot().activeMode, 'off');
        assert.equal(await f.activity.handleGetRequest(), Characteristic.CurrentHeatingCoolingState.OFF);
        assert.equal(f.device.snapshot().mode, 'auto');
        assert.equal(f.device.snapshot().targetTemperature, 20);
        assert.equal(f.device.snapshot().temperature, 20.3);
        assert.deepEqual(f.sent, [], 'known-season telemetry needs no control command');
    });

    it('aggregates known outputs instead of declaring the whole zone OFF when one output closes', t => {
        const f = fixture(t);
        f.device.onData('*4*210*#0#1##');
        f.device.onData('*#4*1#1*20*1##');
        f.device.onData('*#4*1#2*20*9##');
        f.device.onData('*#4*1#1*20*0##');
        assert.equal(f.device.snapshot().activeMode, 'cool');
        f.device.onData('*#4*1#2*20*5##');
        assert.equal(f.device.snapshot().activeMode, 'off');
        assert.equal(f.device.snapshot().mode, 'cool');
    });

    it('resolves an active actuator season before reporting HEAT/COOL without inventing central manual mode', async t => {
        const f = fixture(t);
        f.device.onData('*#4*1#1*20*1##');
        assert.equal(f.device.snapshot().activeMode, undefined);
        await assert.rejects(f.activity.handleGetRequest(), error => error === -70402);
        assert.deepEqual(f.sent, ['*#4*1##']);
        f.device.onData('*#4*1*0*0211##');
        f.connections[0].onData('*4*0*1##'); f.connections[0].onData(PKT.ACK);
        assert.equal(f.device.snapshot().activeMode, 'cool');
        assert.equal(await f.activity.handleGetRequest(), Characteristic.CurrentHeatingCoolingState.COOL);
        assert.equal(f.device.snapshot().mode, 'off', 'a probe season is not a central manual mode report');
        assert.equal(f.device.snapshot().temperature, 21.1);
    });

    it('updates active output season in programme mode without inferring activity from season alone', t => {
        const f = fixture(t);
        f.device.onData('*4*1101*#0#1##');
        assert.equal(f.device.snapshot().activeMode, 'off');
        f.device.onData('*#4*1#1*20*1##');
        assert.equal(f.device.snapshot().activeMode, 'heat');
        f.device.onData('*4*0*1##');
        assert.equal(f.device.snapshot().activeMode, 'cool');
        assert.equal(f.device.snapshot().mode, 'auto');
        f.device.onData('*#4*1#1*20*0##');
        f.device.onData('*4*1*1##');
        assert.equal(f.device.snapshot().activeMode, 'off');
    });

    it('bounds actuator season lookups and cancels the pending retry when the last output turns OFF', t => {
        const f = fixture(t);
        f.device.onData('*#4*1#1*20*1##');
        for (let attempt = 0; attempt < 3; attempt++) {
            f.connections[attempt].onData(PKT.NACK);
            t.mock.timers.tick(1000);
        }
        t.mock.timers.tick(60000);
        assert.equal(f.sent.length, 3);
        assert.equal(f.device.snapshot().activeMode, undefined);
        f.device.onData('*#4*1#1*20*0##');
        assert.equal(f.device.snapshot().activeMode, 'off');
        f.device.onData('*#4*1#1*20*1##');
        assert.equal(f.sent.length, 4, 'a new activity cycle can request the season again');
        f.connections[3].onData(PKT.NACK);
        f.device.onData('*#4*1#1*20*0##');
        t.mock.timers.tick(60000);
        assert.equal(f.sent.length, 4);
        assert.equal(f.device.snapshot().activeMode, 'off');
    });

    it('clears old output states on disconnect before applying new actuator telemetry', t => {
        const f = fixture(t);
        f.device.onData('*4*110*#0#1##');
        f.device.onData('*#4*1#1*20*1##');
        f.device.setOnline(false); f.device.setOnline(true);
        f.device.onData('*#4*1#2*20*0##');
        assert.equal(f.device.snapshot().activeMode, 'off', 'an old ON from another output must not survive reconnect');
    });

    it('does not switch an OFF zone to manual mode at the clamped 5 °C display value', async t => {
        const f = fixture(t);
        f.device.onData('*4*110#0215*#0#1##');
        f.device.onData('*4*303*#0#1##');
        f.device.updateCharacteristicTargetTemperature(0);
        assert.equal(f.device.snapshot().targetTemperature, 5, 'HAP display stays in range');
        const writing = f.mode.handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT);
        f.connections[0].onData(PKT.ACK); await writing;
        assert.deepEqual(f.sent, ['*#4*#0#1*#14*0215*1##'], 'the last valid setpoint is reused');
    });

    it('keeps a pending HomeKit setpoint write valid through actuator telemetry', async t => {
        const f = fixture(t);
        f.device.onData('*4*110#0220*#0#1##');
        const writing = f.temperature.handleSetRequest(22.5);
        f.device.onData('*#4*1#1*20*1##');
        f.connections[0].onData(PKT.ACK); await writing;
        assert.deepEqual(f.sent, ['*#4*#0#1*#14*0225*1##']);
        assert.equal(f.device.snapshot().activeMode, 'heat');
        assert.equal(f.device.snapshot().targetTemperature, 22.5);
    });

    it('rejects stale queried actuator data after newer monitoring and filters other zones/dimensions', t => {
        const f = fixture(t);
        f.device.onData('*4*110*#0#1##');
        f.device.updateStatus();
        f.device.onData('*#4*1#1*20*1##');
        f.connections[0].onData('*#4*1#1*20*0##'); f.connections[0].onData(PKT.ACK);
        f.connections[1].onData('*#4*1#1*20*0##'); f.connections[1].onData(PKT.ACK);
        f.device.onData('*#4*11#1*20*0##');
        f.device.onData('*#4*1#0*20*0##');
        f.device.onData('*#4*1#1*0*0999##');
        assert.equal(f.device.snapshot().activeMode, 'heat');
        assert.equal(f.device.snapshot().temperature, undefined, 'foreign data must not set a measurement');
    });

    it('refreshes authoritative DIM 19 data rather than replacing it with one output OFF', t => {
        const f = fixture(t);
        f.device.onData('*#4*1*19*0*1##');
        f.device.onData('*#4*1#1*20*0##');
        assert.equal(f.device.snapshot().activeMode, 'heat', 'other outputs may still be active');
        assert.deepEqual(f.sent, ['*#4*1*19##']);
        f.connections[0].onData('*#4*2*19*0*0##');
        f.connections[0].onData('*4*303*#0#1##');
        assert.equal(f.device.snapshot().activeMode, 'heat');
        f.connections[0].onData('*#4*1*19*0*0##'); f.connections[0].onData(PKT.ACK);
        assert.equal(f.device.snapshot().activeMode, 'off');
        t.mock.timers.tick(60000);
        assert.equal(f.sent.length, 1);
    });

    it('coalesces output changes during a valve query and discards its stale response', t => {
        const f = fixture(t);
        f.device.onData('*#4*1*19*0*1##');
        f.device.onData('*#4*1#1*20*0##');
        f.device.onData('*#4*1#2*20*0##');
        assert.equal(f.sent.length, 1);
        f.connections[0].onData('*#4*1*19*0*0##');
        assert.equal(f.device.snapshot().activeMode, 'heat');
        f.connections[0].onData(PKT.ACK);
        assert.equal(f.sent.length, 2);
        f.connections[1].onData('*#4*1*19*0*0##'); f.connections[1].onData(PKT.ACK);
        assert.equal(f.device.snapshot().activeMode, 'off');
        t.mock.timers.tick(60000);
        assert.equal(f.sent.length, 2);
    });

    it('does not loop on a refused valve lookup and retries only after another actuator event', t => {
        const f = fixture(t);
        f.device.onData('*#4*1*19*0*1##');
        f.device.onData('*#4*1#1*20*0##');
        f.connections[0].onData(PKT.NACK);
        t.mock.timers.tick(60000);
        assert.equal(f.sent.length, 1);
        assert.equal(f.device.snapshot().activeMode, 'heat', 'a failed lookup is not proof that every output is OFF');
        f.device.onData('*#4*1#2*20*0##');
        assert.equal(f.sent.length, 2);
        f.device.onData('*#4*1*19*0*0##'); // fresh aggregate arrives over the monitor first
        f.connections[1].onData('*#4*1*19*0*1##'); f.connections[1].onData(PKT.ACK);
        assert.equal(f.device.snapshot().activeMode, 'off');
        assert.equal(f.sent.length, 2);
    });

    for (const action of ['disconnect', 'destroy'] as const) {
        it(`does not restart a dirty valve query after ${action}`, t => {
            const f = fixture(t);
            f.device.onData('*#4*1*19*0*1##');
            f.device.onData('*#4*1#1*20*0##'); f.device.onData('*#4*1#2*20*0##');
            if (action === 'disconnect') f.device.setOnline(false);
            else f.device.destroy();
            f.connections[0].onData('*#4*1*19*0*0##'); f.connections[0].onData(PKT.ACK);
            t.mock.timers.tick(60000);
            assert.equal(f.sent.length, 1);
        });
    }

    for (const phase of ['handshake', 'ack']) {
        it(`keeps a generic setpoint generic when the season changes during ${phase}`, async t => {
            const f = fixture(t, false);
            f.device.onData('*4*110*#0#1##');
            f.device.onData('*4*310*#0#1##');
            const writing = f.temperature.handleSetRequest(23);
            if (phase === 'ack') f.connections[0].emit('connected');
            f.device.onData('*4*0*1##');
            if (phase === 'handshake') f.connections[0].emit('connected');
            assert.deepEqual(f.sent, ['*#4*#0#1*#14*0230*3##']);
            f.connections[0].onData(PKT.ACK); await writing; t.mock.timers.tick(0);
            assert.equal(f.device.snapshot().mode, 'cool');
            assert.equal(f.mode.value, Characteristic.TargetHeatingCoolingState.COOL);
            assert.equal(f.device.snapshot().targetTemperature, 23);
            f.device.onData('*4*1*1##');
            assert.equal(f.device.snapshot().mode, 'heat', 'setpoint ACK must not turn generic control into an explicit season');
        });
    }

    for (const late of [false, true]) {
        it(`does not let a ${late ? 'late' : 'prompt'} generic setpoint echo cancel a newer explicit mode`, async t => {
            const f = fixture(t);
            f.device.onData('*4*110*#0#1##'); f.device.onData('*4*310*#0#1##');
            const generic = f.device.execute({ type: 'temperature', value: 23 });
            const cool = f.device.execute({ type: 'mode', value: 'cool' });
            const setpoint = f.device.execute({ type: 'temperature', value: 24 });
            if (!late) f.device.onData('*4*310#0230*#0#1##');
            f.connections[0].onData(PKT.ACK); await generic;
            f.connections[1].onData(PKT.ACK); await cool;
            if (late) f.device.onData('*4*310#0230*#0#1##');
            f.connections[2].onData(PKT.ACK); await setpoint;
            assert.deepEqual(f.sent, ['*#4*#0#1*#14*0230*3##', '*#4*#0#1*#14*0200*2##', '*#4*#0#1*#14*0240*2##']);
            assert.equal(f.device.snapshot().mode, 'cool');
            assert.equal(f.device.snapshot().targetTemperature, 24);
        });
    }

    it('resolves the season independently of a newer temperature sample', async t => {
        const f = fixture(t);
        f.device.onData('*4*310*#0#1##');
        f.device.onData('*#4*1*0*0211##');
        f.connections[0].onData('*#4*1*0*0200##');
        f.connections[0].onData('*4*0*1##'); f.connections[0].onData(PKT.ACK);
        t.mock.timers.tick(1000);
        assert.equal(f.device.snapshot().mode, 'cool');
        assert.equal(f.device.snapshot().temperature, 21.1, 'season query must not replay its older temperature');
        assert.equal(f.connections.length, 1);
    });

    it('allows an M=3 setpoint while its display season is still unresolved', async t => {
        const f = fixture(t);
        f.device.onData('*4*310*#0#1##');
        const writing = f.temperature.handleSetRequest(22);
        assert.equal(f.sent[1], '*#4*#0#1*#14*0220*3##');
        f.connections[1].onData(PKT.ACK); await writing;
        assert.equal(f.device.snapshot().mode, undefined);
        f.connections[0].onData('*4*0*1##'); f.connections[0].onData(PKT.ACK);
        assert.equal(f.device.snapshot().mode, 'cool');
        assert.equal(f.device.snapshot().targetTemperature, 22);
    });

    it('retries an unsuccessful season query with a delay and stops after a valid response', async t => {
        const f = fixture(t);
        f.device.onData('*4*310*#0#1##');
        f.connections[0].onData(PKT.NACK);
        t.mock.timers.tick(999); assert.equal(f.connections.length, 1);
        t.mock.timers.tick(1); assert.equal(f.connections.length, 2);
        f.connections[1].onData(PKT.ACK); // no season in this answer
        t.mock.timers.tick(1000); assert.equal(f.connections.length, 3);
        f.connections[2].onData('*4*1*1##'); f.connections[2].onData(PKT.ACK);
        t.mock.timers.tick(60000);
        assert.equal(f.connections.length, 3);
        assert.equal(f.device.snapshot().mode, 'heat');
    });

    it('bounds unsuccessful season queries and resumes on a gateway reconnection', t => {
        const f = fixture(t);
        f.device.onData('*4*310*#0#1##');
        for (let attempt = 0; attempt < 3; attempt++) {
            f.connections[attempt].onData(PKT.ACK);
            t.mock.timers.tick(1000);
        }
        t.mock.timers.tick(60000);
        assert.equal(f.connections.length, 3);
        assert.equal(f.device.snapshot().mode, undefined);
        f.device.setOnline(false); f.device.setOnline(true);
        assert.equal(f.connections.length, 4);
        f.connections[3].onData('*4*0*1##'); f.connections[3].onData(PKT.ACK);
        assert.equal(f.device.snapshot().mode, 'cool');
    });

    for (const action of ['off', 'destroy'] as const) {
        it(`cancels a scheduled season retry on ${action}`, t => {
            const f = fixture(t);
            f.device.onData('*4*310*#0#1##'); f.connections[0].onData(PKT.NACK);
            if (action === 'off') f.device.onData('*4*303*#0#1##');
            else f.device.destroy();
            t.mock.timers.tick(60000);
            assert.equal(f.connections.length, 1);
        });
    }

    it('keeps a concurrent season lookup valid through a repeated generic status snapshot', t => {
        const f = fixture(t);
        f.device.onData('*4*310*#0#1##');
        f.device.updateStatus();
        assert.equal(f.connections.length, 2, 'probe query is shared with the season lookup');
        f.connections[1].onData('*4*310*#0#1##');
        f.connections[0].onData('*4*0*1##'); f.connections[0].onData(PKT.ACK);
        f.connections[1].onData(PKT.ACK);
        assert.equal(f.device.snapshot().mode, 'cool');
    });

    it('uses the season carried by an OFF/protection report before generic manual control', async t => {
        const f = fixture(t);
        f.device.onData('*4*210*#0#1##');
        f.device.onData('*4*102*#0#1##');
        f.device.onData('*4*310*#0#1##');
        assert.equal(f.device.snapshot().mode, 'heat');
        assert.equal(await f.mode.handleGetRequest(), Characteristic.TargetHeatingCoolingState.HEAT);
    });

    for (const season of ['heat', 'cool'] as const) {
        it(`leaves AUTO on generic manual mode using the known ${season} season`, async t => {
            const f = fixture(t);
            f.device.onData(`*4*${season === 'heat' ? 110 : 210}*#0#1##`);
            f.device.onData(`*4*${season === 'heat' ? 111 : 211}*#0#1##`);
            f.device.onData('*4*310*#0#1##');
            assert.equal(f.device.snapshot().mode, season);
            assert.equal(f.sent.length, 0, 'no season request is needed when it is known');
            const writing = f.temperature.handleSetRequest(23);
            assert.equal(f.sent[0], '*#4*#0#1*#14*0230*3##');
            f.connections[0].onData(PKT.ACK); await writing;
        });
    }

    it('queries an unknown season instead of inventing HEAT or retaining AUTO', async t => {
        const f = fixture(t);
        f.device.onData('*4*311*#0#1##');
        f.device.onData('*4*310*#0#1##');
        assert.equal(f.device.snapshot().mode, undefined);
        assert.deepEqual(f.sent, ['*#4*1##']);
        await assert.rejects(f.mode.handleGetRequest(), error => error === -70402);
        f.connections[0].onData('*#4*1*0*0211##');
        f.connections[0].onData('*4*0*1##'); f.connections[0].onData(PKT.ACK);
        assert.equal(f.device.snapshot().mode, 'cool');
        assert.equal(f.device.snapshot().temperature, 21.1);
        assert.equal(await f.mode.handleGetRequest(), Characteristic.TargetHeatingCoolingState.COOL);
        const writing = f.temperature.handleSetRequest(22);
        f.connections[1].onData(PKT.ACK); await writing;
        assert.equal(f.sent[1], '*#4*#0#1*#14*0220*3##');
    });

    it('cannot revive generic manual mode from a stale season query after a new OFF', async t => {
        const f = fixture(t);
        f.device.onData('*4*310*#0#1##');
        f.device.onData('*4*303*#0#1##');
        f.connections[0].onData('*4*1*1##'); f.connections[0].onData(PKT.ACK);
        assert.equal(f.device.snapshot().mode, 'off');
        assert.equal(await f.mode.handleGetRequest(), Characteristic.TargetHeatingCoolingState.OFF);
    });

    for (const [requested, expected] of [[5, 5], [21.1, 21], [21.25, 21.5], [21.74, 21.5], [29.99, 30]]) {
        it(`normalizes a ${requested}°C write to ${expected}°C without reducing measured precision`, async t => {
            const f = fixture(t);
            f.device.onData('*4*110*#0#1##');
            const writing = f.temperature.handleSetRequest(requested);
            assert.equal(f.sent[0], `*#4*#0#1*#14*${String(expected * 10).padStart(4, '0')}*1##`);
            f.connections[0].onData(PKT.ACK); await writing; t.mock.timers.tick(0);
            assert.equal(f.temperature.value, expected);
            assert.equal(f.device.snapshot().targetTemperature, expected);
            f.device.onData('*#4*1*0*0211##');
            assert.equal(f.device.snapshot().temperature, 21.1);
        });
    }

    it('filters foreign WHO/WHERE replies during status polling without invalidating a later valid reply', async t => {
        const f = fixture(t);
        f.device.onData('*#4*1*0*0210##');
        f.device.updateStatus();
        f.connections[0].onData('*#4*2*0*0280##');
        f.connections[0].onData('*4*1101*#0#2##');
        f.connections[0].onData('*1*1*1##');
        assert.equal(f.device.snapshot().temperature, 21);
        assert.equal(f.device.snapshot().mode, 'off');
        f.connections[0].onData('*4*1101*#0#1##');
        f.connections[0].onData(PKT.ACK);
        f.connections[1].onData('*#4*1*0*0221##');
        f.connections[1].onData(PKT.ACK);
        assert.equal(f.device.snapshot().mode, 'auto');
        assert.equal(f.device.snapshot().temperature, 22.1);
    });

    for (const mode of ['auto', 'off'] as const) {
        it(`preserves central ${mode} before a late mode ACK, including HAP reads and notifications`, async t => {
            const f = fixture(t);
            const writing = f.mode.handleSetRequest(Characteristic.TargetHeatingCoolingState.COOL);
            f.device.onData('*4*210#0200*#0#1##');
            f.device.onData(`*4*${mode === 'auto' ? 1101 : 103}*#0#1##`);
            assert.equal(f.device.snapshot().mode, mode);
            assert.throws(() => f.device.execute({ type: 'temperature', value: 23 }),
                (err: unknown) => err instanceof HapStatusError && Number(err.hapStatus) === -70412);
            f.connections[0].onData(PKT.ACK); await writing;
            t.mock.timers.tick(0);
            assert.equal(f.device.snapshot().mode, mode);
            const value = mode === 'auto' ? Characteristic.TargetHeatingCoolingState.AUTO : Characteristic.TargetHeatingCoolingState.OFF;
            assert.equal(f.mode.value, value);
            assert.equal(await f.mode.handleGetRequest(), value);
        });
    }

    it('cancels queued manual setpoints on central AUTO and accepts a subsequent explicit user choice', async t => {
        const f = fixture(t);
        const mode = f.device.execute({ type: 'mode', value: 'cool' });
        const temperature = f.temperature.handleSetRequest(23);
        const cancelled = assert.rejects(temperature, (err: unknown) => err === -70412);
        f.device.onData('*4*210#0200*#0#1##');
        f.device.onData('*4*1101*#0#1##');
        await cancelled;
        assert.equal(f.client.queueSize(), 0);
        f.connections[0].onData(PKT.ACK); await mode;
        assert.equal(f.device.snapshot().mode, 'auto');
        assert.deepEqual(f.sent, ['*#4*#0#1*#14*0200*2##']);
        const manual = f.mode.handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT);
        f.connections[1].onData(PKT.ACK); await manual;
        assert.equal(f.device.snapshot().mode, 'heat');
        const next = f.temperature.handleSetRequest(22);
        f.connections[2].onData(PKT.ACK); await next;
        assert.equal(f.device.snapshot().targetTemperature, 22);
    });

    it('cancels a manual-mode handshake before its packet can be sent', async t => {
        const f = fixture(t, false);
        const writing = f.mode.handleSetRequest(Characteristic.TargetHeatingCoolingState.COOL);
        const cancelled = assert.rejects(writing, (err: unknown) => err === -70412);
        f.device.onData('*4*1101*#0#1##');
        await cancelled;
        f.connections[0].emit('connected');
        assert.deepEqual(f.sent, []);
        assert.equal(f.device.snapshot().mode, 'auto');
    });

    it('preserves a newer DIM14 setpoint without treating it as a mode change', async t => {
        const f = fixture(t);
        f.device.onData('*4*110#0200*#0#1##');
        const writing = f.temperature.handleSetRequest(23);
        f.device.onData('*#4*1*14*0215*3##');
        f.connections[0].onData(PKT.ACK); await writing;
        t.mock.timers.tick(0);
        assert.equal(f.device.snapshot().mode, 'heat');
        assert.equal(f.device.snapshot().targetTemperature, 21.5);
        assert.equal(f.temperature.value, 21.5);
    });

    it('preserves a newer manual mode and setpoint before an earlier temperature ACK', async t => {
        const f = fixture(t);
        f.device.onData('*4*110#0200*#0#1##');
        const writing = f.temperature.handleSetRequest(23);
        f.device.onData('*4*210#0240*#0#1##');
        f.connections[0].onData(PKT.ACK); await writing;
        t.mock.timers.tick(0);
        assert.equal(f.device.snapshot().mode, 'cool');
        assert.equal(f.device.snapshot().targetTemperature, 24);
        assert.equal(f.mode.value, Characteristic.TargetHeatingCoolingState.COOL);
        assert.equal(f.temperature.value, 24);
    });

    for (const late of [false, true]) {
        it(`own ${late ? 'delayed' : 'prompt'} AUTO echoes do not cancel a newer queued manual choice`, async t => {
            const f = fixture(t);
            f.device.onData('*4*110#0200*#0#1##');
            const auto = f.device.execute({ type: 'mode', value: 'auto' });
            const cool = f.device.execute({ type: 'mode', value: 'cool' });
            const temperature = f.device.execute({ type: 'temperature', value: 23 });
            if (!late) f.device.onData('*4*1101*#0#1##');
            f.connections[0].onData(PKT.ACK); await auto;
            f.device.onData('*4*210#0200*#0#1##');
            f.connections[1].onData(PKT.ACK); await cool;
            if (late) f.device.onData('*4*1101*#0#1##');
            f.device.onData('*4*210#0230*#0#1##');
            f.connections[2].onData(PKT.ACK); await temperature;
            assert.equal(f.device.snapshot().mode, 'cool');
            assert.equal(f.device.snapshot().targetTemperature, 23);
            assert.deepEqual(f.sent, ['*4*3100*#0#1##', '*#4*#0#1*#14*0200*2##', '*#4*#0#1*#14*0230*2##']);
        });
    }

    it('ignores old query responses once a newer user write has been queued', async t => {
        const f = fixture(t);
        f.device.updateStatus();
        const writing = f.mode.handleSetRequest(Characteristic.TargetHeatingCoolingState.COOL);
        f.connections[0].onData('*4*1101*#0#1##');
        f.connections[0].onData(PKT.ACK);
        f.connections[1].onData(PKT.ACK);
        f.connections[2].onData(PKT.ACK); await writing;
        assert.equal(f.device.snapshot().mode, 'cool');
        assert.equal(f.sent.length, 3);
    });
});
