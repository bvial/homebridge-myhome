import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Accessory, Characteristic, HapStatusError, Service, uuid } from '@homebridge/hap-nodejs';
import type { PlatformAccessory } from 'homebridge';
import { OwnBlindAccessory, type OwnPlatformLike } from '../lib/OwnAccessory';
import { makeMockClient, makeMockPlatform } from './helpers';
import { PKT } from '../lib/OwnNet';
import { f454ClosedStartup } from './fixtures/f454Startup';

describe('Blind HAP adapter', () => {
    it('calibrates an already closed F454 shutter and accepts the next HomeKit percentage', async t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
        t.mock.method(performance, 'now', () => Date.now());
        const mock = makeMockPlatform();
        const warnings: unknown[][] = [];
        mock.log.warn = (...args: unknown[]) => { warnings.push(args); };
        const network = makeMockClient(mock.log);
        const trace = f454ClosedStartup.find(item => item.where === '83')!;
        const accessory = Object.assign(new Accessory('Blind', uuid.generate(t.name)), { context: { blindPosition: 0 } });
        const handler = new OwnBlindAccessory({ ...mock, Service, Characteristic, HapStatusError, controller: network.client } as unknown as OwnPlatformLike,
            accessory as unknown as PlatformAccessory, { id: 83, time: 20, calibration: 'always' });
        t.after(() => { handler.destroy(); network.client.destroy(); });
        const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
        await settle();
        warnings.length = 0; // exclude HAP's notices about the existing optional custom characteristics
        handler.setOnline(true); handler.updateStatus();
        for (const frame of trace.frames) {
            t.mock.timers.tick(20);
            if (frame === PKT.ACK) network.connections[0].onData(frame);
            else handler.onData(frame);
            await settle();
        }
        assert.equal(handler.snapshot().calibrating, true);
        t.mock.timers.tick(20900); await settle();
        assert.deepEqual(network.sent, ['*2*2*83##', '*2*0*83##']);
        network.connections[1].onData(PKT.ACK); await settle();
        const service = accessory.getService(Service.WindowCovering)!;
        assert.equal(await service.getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(), 0);
        assert.equal(service.getCharacteristic(Characteristic.StatusFault).value, Characteristic.StatusFault.NO_FAULT);
        t.mock.timers.tick(1100); // old STOP correlation has expired
        const writing = service.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(50);
        handler.onData('*2*1000#0*83##');
        handler.onData('*2*1000#1*83##');
        network.connections[2].onData(PKT.ACK); await settle();
        handler.onData('*2*0*83##'); // delayed second representation of the preparatory STOP
        handler.onData('*2*1*83##');
        await writing;
        t.mock.timers.tick(10000); await settle();
        assert.deepEqual(network.sent, ['*2*2*83##', '*2*0*83##', '*2*1*83##', '*2*0*83##']);
        network.connections[3].onData(PKT.ACK); await settle();
        assert.equal(await service.getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(), 50);
        assert.equal(service.getCharacteristic(Characteristic.TargetPosition).value, 50);
        assert.equal(service.getCharacteristic(Characteristic.PositionState).value, Characteristic.PositionState.STOPPED);
        assert.deepEqual(warnings, []);
    });

    for (const phase of ['dispatch', 'ack', 'tracking', 'stop-ack', 'render'] as const) {
        it(`continues to the target STOP despite a ${phase} notification failure`, async t => {
            t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
            t.mock.method(performance, 'now', () => Date.now());
            const mock = makeMockPlatform();
            const network = makeMockClient(mock.log, false);
            let fail = false;
            let failures = 0;
            const inject = () => {
                if (fail) { fail = false; failures++; throw new Error('injected notification failure'); }
            };
            const platform = { ...mock, Service, Characteristic, HapStatusError, controller: network.client,
                persistAccessory: () => { if (phase !== 'render') inject(); },
            };
            const accessory = Object.assign(new Accessory('Blind', uuid.generate(t.name)), { context: { blindPosition: 50 } });
            const handler = new OwnBlindAccessory(platform as unknown as OwnPlatformLike, accessory as unknown as PlatformAccessory,
                { id: 2, time: 20, calibrateOnStart: false });
            t.after(() => { handler.destroy(); network.client.destroy(); });
            handler.setOnline(true);
            const service = accessory.getService(Service.WindowCovering)!;
            const published: string[] = [];
            handler.subscribe(event => { if (event.type === 'state') published.push(`${event.state.blindPhase}:${event.state.position}`); });
            if (phase === 'render') service.getCharacteristic(Characteristic.PositionState).on('change', inject);
            let completion = 'pending';
            const writing = service.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(80);
            void writing.then(() => { completion = 'success'; }, () => { completion = 'failure'; });
            fail = phase === 'dispatch';
            network.connections[0].emit('connected');
            fail = phase === 'ack' || phase === 'render';
            const beforeAck = published.length;
            network.connections[0].onData(PKT.ACK);
            assert.ok(published.length > beforeAck, 'the ACK state is published even when its render/save fails');
            for (let i = 0; i < 12; i++) await Promise.resolve();
            assert.equal(completion, 'success');
            assert.ok(published.includes('starting:50'), 'even a failed render/save must publish the state');
            t.mock.timers.tick(0);
            fail = phase === 'tracking';
            assert.doesNotThrow(() => t.mock.timers.tick(2000));
            assert.ok(published.includes('moving:60'));
            t.mock.timers.tick(4000);
            network.connections[1].emit('connected');
            assert.deepEqual(network.sent, ['*2*1*2##', '*2*0*2##']);
            fail = phase === 'stop-ack';
            network.connections[1].onData(PKT.ACK);
            for (let i = 0; i < 12; i++) await Promise.resolve();
            assert.equal(failures, 1);
            assert.equal(handler.snapshot().blindPhase, 'idle');
            assert.equal(handler.snapshot().position, 80);
            assert.equal(handler.snapshot().moving, 'stopped');
            assert.ok(published.includes('idle:80'));
            assert.equal(network.client.activeCommands, 0);
            t.mock.timers.tick(30000);
            assert.equal(network.sent.length, 2);
        });
    }

    for (const refusal of ['DIM10', 'NACK']) {
        it(`returns a ${refusal} STOP refusal to HomeKit and preserves the observed movement`, async t => {
            t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
            t.mock.method(performance, 'now', () => Date.now());
            const mock = makeMockPlatform();
            const network = makeMockClient(mock.log);
            const accessory = Object.assign(new Accessory('Blind', uuid.generate(t.name)), { context: { blindPosition: 50 } });
            const handler = new OwnBlindAccessory({ ...mock, Service, Characteristic, HapStatusError, controller: network.client } as unknown as OwnPlatformLike,
                accessory as unknown as PlatformAccessory, { id: 2, time: 20, calibrateOnStart: false });
            t.after(() => { handler.destroy(); network.client.destroy(); });
            handler.setOnline(true);
            const service = accessory.getService(Service.WindowCovering)!;
            const move = service.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(80);
            handler.onData('*2*1*2##'); network.connections[0].onData(PKT.ACK); await move;
            const stop = service.getCharacteristic(Characteristic.HoldPosition).handleSetRequest(true);
            const rejected = assert.rejects(stop, error => error === -70402);
            if (refusal === 'DIM10') handler.onData('*#2*2*10*11*60*0*14##');
            else {
                handler.onData('*2*1*2##');
                network.connections[1].onData(PKT.NACK);
            }
            await rejected;
            if (refusal === 'DIM10') network.connections[1].onData(PKT.ACK);
            t.mock.timers.tick(1000);
            assert.equal(await service.getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(), refusal === 'DIM10' ? 65 : 55);
            assert.equal(service.getCharacteristic(Characteristic.PositionState).value, Characteristic.PositionState.INCREASING);
            assert.equal(service.getCharacteristic(Characteristic.StatusFault).value, Characteristic.StatusFault.GENERAL_FAULT);
        });
    }

    for (const source of ['microtask', 'subscriber']) {
        it(`reasserts the current target if a STOP comes from a ${source} during HAP write finalization`, async t => {
            t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
            t.mock.method(performance, 'now', () => Date.now());
            const mock = makeMockPlatform();
            const network = makeMockClient(mock.log);
            const accessory = Object.assign(new Accessory('Blind', uuid.generate(t.name)), { context: { blindPosition: 50 } });
            const handler = new OwnBlindAccessory({ ...mock, Service, Characteristic, HapStatusError, controller: network.client } as unknown as OwnPlatformLike,
                accessory as unknown as PlatformAccessory, { id: 2, time: 20, calibrateOnStart: false });
            t.after(() => { handler.destroy(); network.client.destroy(); });
            handler.setOnline(true);
            let stopped = false;
            if (source === 'subscriber') handler.subscribe(event => {
                if (!stopped && event.type === 'state' && event.state.blindPhase === 'moving') {
                    stopped = true;
                    handler.onData('*2*0*2##');
                }
            });
            const target = accessory.getService(Service.WindowCovering)!.getCharacteristic(Characteristic.TargetPosition);
            const writing = target.handleSetRequest(80);
            handler.onData('*2*1*2##'); network.connections[0].onData(PKT.ACK);
            if (source === 'microtask') {
                await Promise.resolve();
                t.mock.timers.tick(1000);
                handler.onData('*2*0*2##');
            }
            await writing; t.mock.timers.tick(0);
            assert.equal(target.value, source === 'microtask' ? 55 : 50);
            assert.equal(target.value, handler.snapshot().targetPosition);
        });
    }

    for (const refused of [false, true]) {
        it(`opens a closed blind from a HomeKit target write${refused ? ' after a previous actuator refusal and wall control' : ' with the legacy cache'}`, async t => {
            t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
            t.mock.method(performance, 'now', () => Date.now());
            const mock = makeMockPlatform();
            const network = makeMockClient(mock.log);
            const platform = { ...mock, Service, Characteristic, HapStatusError, controller: network.client };
            const accessory = Object.assign(new Accessory('Blind', uuid.generate(t.name)), { context: { blindPosition: 0 } });
            const handler = new OwnBlindAccessory(platform as unknown as OwnPlatformLike, accessory as unknown as PlatformAccessory,
                { id: 2, time: 20, calibrateOnStart: false });
            t.after(() => { handler.destroy(); network.client.destroy(); });
            handler.setOnline(true);
            if (refused) {
                handler.onData('*#2*2*10*10*0*0*14##');
                handler.onData('*2*1*2##');
                t.mock.timers.tick(1000);
                handler.onData('*2*2*2##');
                t.mock.timers.tick(1000);
                handler.onData('*2*0*2##');
            }
            const covering = accessory.getService(Service.WindowCovering)!;
            assert.equal(await covering.getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(), 0);
            assert.equal(await covering.getCharacteristic(Characteristic.TargetPosition).handleGetRequest(), 0);
            const open = covering.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(100);
            void open.catch(() => {});
            assert.deepEqual(network.sent, ['*2*1*2##']);
            network.connections[0].onData(PKT.ACK); await open;
            t.mock.timers.tick(1000);
            assert.equal(await covering.getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(), 5);
            assert.equal(await covering.getCharacteristic(Characteristic.TargetPosition).handleGetRequest(), 100);
            assert.equal(covering.getCharacteristic(Characteristic.PositionState).value, Characteristic.PositionState.INCREASING);
        });
    }

    it('returns gateway errors and persists fractional position and confidence on a wall STOP', async t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        t.mock.method(performance, 'now', () => Date.now());
        const mock = makeMockPlatform();
        const network = makeMockClient(mock.log);
        const platform = { ...mock, Service, Characteristic, HapStatusError, controller: network.client };
        const accessory = Object.assign(new Accessory('Blind', uuid.generate('blind-hap')), { context: { blindPosition: 50 } as Record<string, unknown> });
        const handler = new OwnBlindAccessory(platform as unknown as OwnPlatformLike, accessory as unknown as PlatformAccessory,
            { id: 2, time: 20, calibrateOnStart: false });
        t.after(() => { handler.destroy(); network.client.destroy(); });
        handler.setOnline(true);
        const covering = accessory.getService(Service.WindowCovering)!;
        const set = covering.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(80);
        network.connections[0].onData(PKT.ACK); await set;
        t.mock.timers.tick(125);
        mock.updateAccessorySpy.calls.length = 0;
        handler.onData('*2*0*2##');
        assert.equal(handler.snapshot().position, 51);
        assert.equal(covering.getCharacteristic(Characteristic.CurrentPosition).value, 51);
        assert.equal((accessory.context.blindState as { position: number }).position, 50.625);
        assert.equal((accessory.context.blindState as { wasMoving: boolean }).wasMoving, false);
        assert.equal(mock.updateAccessorySpy.calls.length, 1);
        const failure = covering.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(20);
        const rejected = assert.rejects(failure, (err: unknown) => err === -70402);
        network.connections[1].onData(PKT.NACK); await rejected;
        assert.equal(covering.getCharacteristic(Characteristic.StatusFault).value, 1);
        assert.equal(await covering.getCharacteristic(Characteristic.StatusFault).handleGetRequest(), 1);
    });

    it('keeps fault reads consistent with notifications through unknown, calibrated and offline states', async t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        t.mock.method(performance, 'now', () => Date.now());
        const platform = { ...makeMockPlatform(), Service, Characteristic, HapStatusError };
        const accessory = Object.assign(new Accessory('Blind', uuid.generate('blind-hap-fault')), { context: {} });
        const handler = new OwnBlindAccessory(platform as unknown as OwnPlatformLike, accessory as unknown as PlatformAccessory,
            { id: 2, time: 20, calibration: 'manual' });
        t.after(() => handler.destroy());
        handler.setOnline(true);
        const fault = accessory.getService(Service.WindowCovering)!.getCharacteristic(Characteristic.StatusFault);
        assert.equal(fault.value, 1);
        assert.equal(await fault.handleGetRequest(), 1);
        await handler.execute({ type: 'calibrate' });
        t.mock.timers.tick(21000);
        for (let i = 0; i < 8; i++) await Promise.resolve();
        assert.equal(handler.snapshot().positionConfidence, 'calibrated');
        assert.equal(fault.value, 0);
        assert.equal(await fault.handleGetRequest(), 0);
        handler.setOnline(false);
        assert.equal(fault.value, 1);
        assert.equal(await fault.handleGetRequest(), 1);
        handler.setOnline(true);
        assert.equal(fault.value, 1);
        assert.equal(await fault.handleGetRequest(), 1, 'reconnection alone cannot restore position confidence');
    });

    it('exposes manual calibration and removes its linked control when disabled', async t => {
        const mock = makeMockPlatform();
        const platform = { ...mock, Service, Characteristic, HapStatusError };
        const accessory = Object.assign(new Accessory('Blind', uuid.generate('blind-calibration')), { context: {} });
        const handler = new OwnBlindAccessory(platform as unknown as OwnPlatformLike, accessory as unknown as PlatformAccessory,
            { id: 2, time: 20, calibration: 'manual' });
        handler.setOnline(true);
        const calibration = accessory.getService(Service.Switch)!;
        await calibration.getCharacteristic(Characteristic.On).handleSetRequest(true);
        assert.equal(handler.snapshot().calibrating, true);
        await calibration.getCharacteristic(Characteristic.On).handleSetRequest(false);
        assert.equal(handler.snapshot().calibrating, false);
        assert.equal(handler.snapshot().positionConfidence, 'unknown');
        handler.destroy();
        const restored = new OwnBlindAccessory(platform as unknown as OwnPlatformLike, accessory as unknown as PlatformAccessory,
            { id: 2, time: 20, calibrateOnStart: false });
        t.after(() => restored.destroy());
        assert.equal(accessory.getService(Service.Switch), undefined);
        assert.equal(accessory.getService(Service.WindowCovering)!.linkedServices.includes(calibration), false);
    });
});
