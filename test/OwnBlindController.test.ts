import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { OwnBlindController, BlindError, type BlindConfig, type BlindState } from '../lib/OwnBlindController';
import { makeMockClient, makeMockPlatform } from './helpers';
import { PKT } from '../lib/OwnNet';
import { f454ClosedStartup, f454OpenStartup88 } from './fixtures/f454Startup';

async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }
function approximately(actual: number, expected: number) { assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} should be close to ${expected}`); }
function fixture(t: TestContext, config: Partial<BlindConfig> = {}, context: Record<string, unknown> = { blindPosition: 50 }, connectImmediately = true) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
    const network = makeMockClient(makeMockPlatform().log, connectImmediately);
    const events: Array<{ state: BlindState; persist?: string }> = [];
    const blind = new OwnBlindController(network.client, network.client.log,
        { id: 2, time: 20, calibrateOnStart: false, ...config }, context,
        (state, persist) => events.push({ state, persist }), { now: () => Date.now() });
    blind.setOnline(true);
    t.after(async () => { blind.destroy(); network.client.destroy(); await settle(); });
    const track = (p: Promise<void>) => { void p.catch(() => {}); return p; };
    return { ...network, blind, events,
        move: (target: number) => track(blind.moveTo(target)),
        stop: () => track(blind.stop()),
        calibrate: () => track(blind.calibrate()),
        ack: async (index: number) => { network.connections[index].onData(PKT.ACK); await settle(); },
        tick: async (ms: number) => { t.mock.timers.tick(ms); await settle(); },
    };
}

describe('OwnBlindController', () => {
    it('finishes the open shutter 88 capture with a timed STOP even without an end-stop event', async t => {
        const trace = f454OpenStartup88;
        const f = fixture(t, { where: trace.where }, { blindPosition: 100 });
        const calibration = f.calibrate();
        for (const frame of trace.frames) {
            await f.tick(20);
            if (frame === PKT.ACK) await f.ack(0);
            else f.blind.onData(frame);
        }
        await calibration;
        await f.tick(20890); // 20.990 s after dispatch; no natural STOP is injected
        assert.deepEqual(f.sent, ['*2*2*88##']);
        assert.equal(f.blind.snapshot().calibrating, true);
        assert.equal(f.blind.snapshot().positionConfidence, 'unknown');
        await f.tick(10);
        assert.deepEqual(f.sent, ['*2*2*88##', '*2*0*88##']);
        assert.equal(f.blind.snapshot().calibrating, true, 'the timed STOP still needs its command ACK');
        await f.ack(1);
        assert.equal(f.blind.snapshot().position, 0);
        assert.equal(f.blind.snapshot().moving, 'stopped');
        assert.equal(f.blind.snapshot().calibrating, false);
        assert.equal(f.blind.snapshot().positionConfidence, 'calibrated');
        await f.tick(72000);
        assert.deepEqual(f.sent, ['*2*2*88##', '*2*0*88##'], 'no automatic movement is replayed during later monitor silence');
    });

    for (const trace of f454ClosedStartup) {
        it(`preserves calibration through the captured F454 startup sequence for ${trace.where}`, async t => {
            const f = fixture(t, { where: trace.where }, { blindPosition: 0 });
            const calibration = f.calibrate();
            for (const frame of trace.frames) {
                await f.tick(20);
                if (frame === PKT.ACK) await f.ack(0);
                else f.blind.onData(frame);
            }
            assert.equal(f.blind.snapshot().calibrating, true);
            await calibration;
            assert.equal(f.blind.snapshot().positionConfidence, 'unknown', 'an initial STOP is not a measured endpoint');
            await f.tick(21000 - trace.frames.length * 20);
            assert.deepEqual(f.sent, [`*2*2*${trace.where}##`, `*2*0*${trace.where}##`]);
            await f.ack(1);
            assert.equal(f.blind.snapshot().calibrating, false);
            assert.equal(f.blind.snapshot().moving, 'stopped');
            assert.equal(f.blind.snapshot().position, 0);
            assert.equal(f.blind.serialize().confidence, 'calibrated');
            assert.equal(f.blind.serialize().wasMoving, false);
        });
    }

    for (const interruption of ['before-dispatch', 'plain-stop', 'after-ack', 'after-movement', 'expired', 'DIM10', 'repeated-extended'] as const) {
        it(`preserves a genuine ${interruption} STOP around F454 startup`, async t => {
            const f = fixture(t, {}, { blindPosition: 50 }, interruption !== 'before-dispatch');
            const calibration = f.calibrate();
            const rejected = interruption === 'after-ack' ? undefined
                : assert.rejects(calibration, (error: unknown) => error instanceof BlindError && error.code === 'cancelled');
            if (interruption === 'after-ack') await f.ack(0);
            if (interruption === 'after-movement') f.blind.onData('*2*1000#2*2##');
            if (interruption === 'expired') await f.tick(1001);
            if (interruption === 'repeated-extended') f.blind.onData('*2*1000#0*2##');
            f.blind.onData(interruption === 'plain-stop' ? '*2*0*2##'
                : interruption === 'DIM10' ? '*#2*2*10*10*40*0*0##' : '*2*1000#0*2##');
            if (interruption === 'before-dispatch') f.connections[0].emit('connected');
            else if (interruption !== 'after-ack') await f.ack(0);
            // After ACK the public promise has already resolved; interruption
            // is checked through the operation state instead.
            if (rejected) await rejected;
            else await calibration;
            assert.equal(f.blind.snapshot().calibrating, false);
            assert.equal(f.blind.snapshot().moving, 'stopped');
            await f.tick(30000);
            assert.equal(f.sent.length, interruption === 'before-dispatch' ? 0 : 1);
        });
    }

    it('does not revive an interrupted movement from its second echo representation', async t => {
        const f = fixture(t);
        const calibration = f.calibrate();
        const rejected = assert.rejects(calibration);
        f.blind.onData('*2*1000#2*2##');
        f.blind.onData('*2*0*2##');
        await f.tick(200); // beyond the short F454 phantom window
        f.blind.onData('*2*2*2##'); // delayed normal copy of the extended DOWN
        await f.ack(0); await rejected;
        assert.equal(f.blind.snapshot().moving, 'stopped');
        assert.equal(f.blind.snapshot().calibrating, false);
        await f.tick(30000);
        assert.equal(f.sent.length, 1);
    });

    it('honors a STOP after the preparatory pair and drops both late movement echoes', async t => {
        const f = fixture(t);
        const calibration = f.calibrate();
        const rejected = assert.rejects(calibration);
        f.blind.onData('*2*1000#0*2##'); f.blind.onData('*2*0*2##');
        f.blind.onData('*2*0*2##'); // another STOP is not part of the initial pair
        await f.tick(200);
        f.blind.onData('*2*1000#2*2##'); f.blind.onData('*2*2*2##');
        await f.ack(0); await rejected;
        await f.tick(30000);
        assert.equal(f.blind.snapshot().moving, 'stopped');
        assert.equal(f.blind.snapshot().calibrating, false);
        assert.deepEqual(f.sent, ['*2*2*2##']);
    });

    it('does not correlate a late second preparatory STOP past the dispatch window', async t => {
        const f = fixture(t);
        const calibration = f.calibrate();
        f.blind.onData('*2*1000#0*2##'); f.blind.onData('*2*1000#2*2##');
        await f.ack(0); await calibration;
        await f.tick(1001);
        f.blind.onData('*2*0*2##');
        await f.tick(30000);
        assert.equal(f.blind.snapshot().calibrating, false);
        assert.equal(f.blind.snapshot().positionConfidence, 'unknown');
        assert.equal(f.blind.snapshot().moving, 'stopped');
        assert.deepEqual(f.sent, ['*2*2*2##']);
    });

    it('still rejects a movement NACK after its preparatory STOP', async t => {
        const f = fixture(t);
        const calibration = f.calibrate();
        const rejected = assert.rejects(calibration, (error: unknown) => error instanceof BlindError && error.code === 'communication');
        f.blind.onData('*2*1000#0*2##'); f.blind.onData('*2*0*2##');
        f.connections[0].onData(PKT.NACK); await rejected;
        await f.tick(30000);
        assert.equal(f.blind.snapshot().calibrating, false);
        assert.equal(f.blind.snapshot().positionConfidence, 'unknown');
        assert.equal(f.blind.snapshot().blindPhase, 'fault');
        assert.deepEqual(f.sent, ['*2*2*2##']);
    });

    for (const target of [90, 20]) {
        it(`preserves a replacement target ${target} while the earlier command emits its F454 prelude`, async t => {
            const f = fixture(t);
            const first = f.move(80);
            const latest = f.move(target);
            await assert.rejects(first);
            f.blind.onData('*2*1000#0*2##'); f.blind.onData('*2*0*2##');
            f.blind.onData('*2*1000#1*2##'); await f.ack(0);
            f.blind.onData('*2*1*2##');
            assert.equal(f.blind.snapshot().targetPosition, target);
            if (target === 20) {
                assert.equal(f.sent[1], '*2*0*2##');
                await f.ack(1);
                f.blind.onData('*2*1000#0*2##'); f.blind.onData('*2*0*2##');
                f.blind.onData('*2*1000#2*2##'); await f.ack(2);
                f.blind.onData('*2*2*2##');
            }
            await latest;
            await f.tick(target === 90 ? 8000 : 6000);
            assert.equal(f.sent[f.sent.length - 1], '*2*0*2##');
            await f.ack(f.connections.length - 1);
            approximately(f.blind.snapshot().position, target);
            assert.equal(f.blind.snapshot().moving, 'stopped');
        });
    }

    for (const direction of ['opening', 'closing'] as const) {
        it(`preserves a newer wall ${direction} after a STOP NACK`, async t => {
            const f = fixture(t);
            const code = direction === 'opening' ? 1 : 2;
            f.blind.onData(`*2*${code}*2##`); await f.tick(1000);
            const stopping = f.stop();
            const rejected = assert.rejects(stopping, (err: unknown) => err instanceof BlindError && err.code === 'communication');
            f.blind.onData(`*2*${code}*2##`);
            f.connections[0].onData(PKT.NACK); await rejected;
            await f.tick(1000);
            assert.equal(f.blind.snapshot().moving, direction);
            approximately(f.blind.snapshot().position, direction === 'opening' ? 60 : 40);
            assert.equal(f.blind.snapshot().blindPhase, 'fault');
            assert.equal(f.blind.serialize().wasMoving, true);
            assert.deepEqual(f.sent, ['*2*0*2##'], 'a failed STOP must not cause an automatic retry');
            await f.tick(19000);
            assert.equal(f.blind.snapshot().moving, 'stopped', 'tracking still has a finite deadline');
            assert.equal(f.blind.snapshot().blindPhase, 'fault');
        });
    }

    it('preserves observed movement when an automatic target STOP is rejected', async t => {
        const f = fixture(t);
        const move = f.move(60); f.blind.onData('*2*1*2##'); await f.ack(0); await move;
        await f.tick(2000);
        assert.equal(f.sent[1], '*2*0*2##');
        f.blind.onData('*2*1*2##');
        f.connections[1].onData(PKT.NACK); await settle();
        await f.tick(1000);
        assert.equal(f.blind.snapshot().moving, 'opening');
        approximately(f.blind.snapshot().position, 65);
        assert.equal(f.blind.snapshot().blindPhase, 'fault');
        assert.equal(f.sent.length, 2);
    });

    it('keeps a bus-confirmed STOP after a later command NACK', async t => {
        const f = fixture(t);
        f.blind.onData('*2*1*2##'); await f.tick(1000);
        const stopping = f.stop();
        const rejected = assert.rejects(stopping);
        f.blind.onData('*2*0*2##');
        f.connections[0].onData(PKT.NACK); await rejected;
        await f.tick(1000);
        assert.equal(f.blind.snapshot().moving, 'stopped');
        approximately(f.blind.snapshot().position, 55);
    });

    it('does not transmit if a dispatch subscriber destroys the controller', async t => {
        const network = makeMockClient(makeMockPlatform().log);
        let starting = 0;
        const blind = new OwnBlindController(network.client, network.client.log,
            { id: 2, time: 20, calibrateOnStart: false }, { blindPosition: 50 }, state => {
                if (state.blindPhase === 'starting' && ++starting === 2) blind.destroy();
            });
        t.after(() => { blind.destroy(); network.client.destroy(); });
        blind.setOnline(true);
        await assert.rejects(blind.moveTo(80));
        assert.deepEqual(network.sent, []);
        assert.equal(network.client.activeCommands, 0);
        assert.equal(blind.snapshot().online, false);
    });

    for (const direction of ['opening', 'closing'] as const) {
        it(`keeps ${direction} telemetry after a refusal and rejects a pending STOP before ACK`, async t => {
            const f = fixture(t);
            const move = f.move(direction === 'opening' ? 80 : 20);
            f.blind.onData(`*2*${direction === 'opening' ? 1 : 2}*2##`); await f.ack(0); await move;
            const stopping = f.stop();
            const rejected = assert.rejects(stopping, (err: unknown) => err instanceof BlindError && err.code === 'communication');
            f.blind.onData(`*#2*2*10*${direction === 'opening' ? 11 : 12}*60*0*14##`);
            await rejected;
            assert.equal(f.blind.snapshot().moving, direction);
            assert.equal(f.blind.snapshot().blindPhase, 'fault');
            approximately(f.blind.snapshot().position, 60);
            assert.equal(f.client.activeCommands, 1, 'transport remains in flight until its ACK');
            await f.ack(1);
            assert.equal(f.client.activeCommands, 0);
            assert.equal(f.blind.snapshot().moving, direction, 'late ACK cannot manufacture a STOP');
            await f.tick(1000);
            approximately(f.blind.snapshot().position, direction === 'opening' ? 65 : 55);
            assert.equal(f.sent.length, 2, 'a refusal must not trigger an automatic retry');
            await f.tick(20000);
            assert.equal(f.blind.snapshot().moving, 'stopped', 'lost final telemetry has a bounded tracking duration');
            assert.equal(f.blind.snapshot().blindPhase, 'fault', 'a timer cannot clear the fault');
            f.blind.onData('*#2*2*10*10*50*0*0##');
            assert.equal(f.blind.snapshot().blindPhase, 'idle');
            assert.equal(f.blind.snapshot().positionConfidence, 'measured');
        });
    }

    it('preserves an explicitly reported movement when the command has already been ACKed', async t => {
        const f = fixture(t);
        const move = f.move(80); f.blind.onData('*2*1*2##'); await f.ack(0); await move;
        f.blind.onData('*#2*2*10*11*60*0*14##');
        await f.tick(1000);
        assert.equal(f.blind.snapshot().moving, 'opening');
        approximately(f.blind.snapshot().position, 65);
        assert.equal(f.blind.snapshot().blindPhase, 'fault');
    });

    for (const info of [0, 12, 13, 14]) {
        it(`applies a DIM10 stop with info=${info} instead of discarding it as an old STOP echo`, async t => {
            const f = fixture(t);
            const first = f.move(80); f.blind.onData('*2*1*2##'); await f.ack(0); await first;
            const stop = f.stop(); await f.ack(1); await stop;
            const next = f.move(100); await f.ack(2); await next;
            f.blind.onData(`*#2*2*10*10*60*0*${info}##`);
            assert.equal(f.blind.snapshot().moving, 'stopped');
            assert.equal(f.blind.snapshot().position, 60);
            assert.equal(f.blind.snapshot().blindPhase, info === 0 ? 'idle' : 'fault');
            // A delayed simple UP echo cannot revive the movement after the measurement.
            f.blind.onData('*2*1*2##');
            assert.equal(f.blind.snapshot().moving, 'stopped');
        });
    }

    it('accepts DIM10 telemetry during the F454 phantom window', async t => {
        const f = fixture(t);
        f.blind.onData('*2*2*2##'); await f.tick(1000); f.blind.onData('*2*0*2##');
        f.blind.onData('*#2*2*10*12*40*0*0##');
        assert.equal(f.blind.snapshot().position, 40);
        assert.equal(f.blind.snapshot().moving, 'closing');
    });

    it('treats movement after a measured position as estimated until new absolute feedback', async t => {
        const f = fixture(t);
        f.blind.onData('*#2*2*10*10*50*0*0##');
        const move = f.move(80); await f.ack(0); await move;
        assert.equal(f.blind.snapshot().positionConfidence, 'estimated');
        await f.tick(1000);
        f.blind.onData('*#2*2*10*10*80*0*0##');
        assert.equal(f.blind.snapshot().positionConfidence, 'measured');
    });

    it('accepts the first DIM10 movement before ACK without cancelling the command', async t => {
        const f = fixture(t);
        const move = f.move(80);
        f.blind.onData('*#2*2*10*11*55*0*0##');
        await f.ack(0); await move;
        assert.equal(f.blind.snapshot().targetPosition, 80);
        approximately(f.blind.snapshot().position, 55);
        assert.equal(f.blind.snapshot().moving, 'opening');
    });

    it('does not move the estimate before motion and catches up after delayed callbacks', async t => {
        const f = fixture(t);
        const accepted = f.move(80);
        assert.equal(f.blind.snapshot().position, 50);
        await f.ack(0); await accepted;
        assert.equal(f.blind.snapshot().position, 50);
        await f.tick(1000);
        approximately(f.blind.snapshot().position, 55);
        f.blind.onData('*2*1*2##'); // duplicate direction echo must not reset the origin
        await f.tick(1000);
        assert.equal(f.blind.snapshot().position, 60);
    });

    it('keeps estimating during a queued STOP and retains actual overshoot', async t => {
        const f = fixture(t); f.client.maxConcurrent = 1;
        const accepted = f.move(80);
        await f.ack(0); await accepted;
        f.client.sendCommand({ command: '*#1*9##' }); // occupy the TCP slot
        await f.tick(6000);
        assert.equal(f.blind.snapshot().blindPhase, 'stopping');
        assert.equal(f.connections.length, 2);
        await f.tick(1000);
        assert.equal(f.blind.snapshot().position, 85);
        await f.ack(1); // STOP only reaches the bus now
        assert.equal(f.sent[2], '*2*0*2##');
        await f.ack(2);
        assert.equal(f.blind.snapshot().position, 85);
        assert.equal(f.blind.snapshot().targetPosition, 85);
        assert.equal(f.blind.snapshot().moving, 'stopped');
    });

    it('preserves the latest target when reversing before the first echo', async t => {
        const f = fixture(t);
        const first = f.move(80);
        const second = f.move(20);
        await assert.rejects(first, (e: unknown) => e instanceof BlindError && e.code === 'cancelled');
        f.blind.onData('*2*1*2##');
        await f.ack(0);
        assert.deepEqual(f.sent, ['*2*1*2##', '*2*0*2##']);
        f.blind.onData('*2*0*2##');
        await f.ack(1);
        assert.deepEqual(f.sent, ['*2*1*2##', '*2*0*2##', '*2*2*2##']);
        f.blind.onData('*2*2*2##');
        await f.ack(2); await second;
        assert.equal(f.blind.snapshot().targetPosition, 20);
        await f.tick(6000);
        assert.equal(f.sent[3], '*2*0*2##');
        await f.ack(3);
        assert.equal(f.blind.snapshot().position, 20);
        await f.tick(2000);
        assert.equal(f.sent.length, 4);
    });

    for (const ackFirst of [false, true]) {
        it(`ignores an old reversal STOP echo ${ackFirst ? 'after' : 'before'} the DOWN ACK`, async t => {
            const f = fixture(t);
            const up = f.move(80);
            f.blind.onData('*2*1*2##'); await f.ack(0); await up;
            await f.tick(1000);
            const down = f.move(20);
            await f.ack(1); // reversal STOP confirmed without its monitor echo
            assert.equal(f.sent[2], '*2*2*2##');
            if (ackFirst) await f.ack(2);
            await f.tick(100);
            f.blind.onData('*2*0*2##'); // STOP belongs to the previous transmission
            if (!ackFirst) await f.ack(2);
            await down;
            assert.equal(f.blind.snapshot().moving, 'closing');
            assert.equal(f.blind.snapshot().blindPhase, 'moving');
            assert.equal(f.blind.snapshot().targetPosition, 20);
            approximately(f.blind.snapshot().position, 54.5);
            await f.tick(6900);
            assert.deepEqual(f.sent, ['*2*1*2##', '*2*0*2##', '*2*2*2##', '*2*0*2##']);
            await f.ack(3);
            assert.equal(f.blind.snapshot().moving, 'stopped');
            approximately(f.blind.snapshot().position, 20);
        });

        it(`keeps STOP authoritative when an old UP echo arrives ${ackFirst ? 'after' : 'before'} its ACK`, async t => {
            const f = fixture(t);
            const up = f.move(80); await f.ack(0); await up;
            await f.tick(100);
            const stop = f.stop();
            if (ackFirst) await f.ack(1);
            f.blind.onData('*2*1*2##');
            if (!ackFirst) await f.ack(1);
            await stop;
            assert.equal(f.blind.snapshot().moving, 'stopped');
            assert.equal(f.blind.snapshot().blindPhase, 'idle');
            await f.tick(1000);
            approximately(f.blind.snapshot().position, 50.5);
            assert.equal(f.sent.length, 2);
        });
    }

    it('ignores an old UP echo after a genuine wall STOP', async t => {
        const f = fixture(t);
        const up = f.move(80); await f.ack(0); await up;
        await f.tick(100);
        f.blind.onData('*2*0*2##'); // no STOP was sent: this is a wall command
        f.blind.onData('*2*1*2##'); // late echo of our UP
        await f.tick(1000);
        assert.equal(f.blind.snapshot().moving, 'stopped');
        approximately(f.blind.snapshot().position, 50.5);
        assert.equal(f.sent.length, 1);
    });

    it('does not let a STOP ACK overwrite a later manual restart', async t => {
        const f = fixture(t);
        const up = f.move(80); f.blind.onData('*2*1*2##'); await f.ack(0); await up;
        const stop = f.stop();
        f.blind.onData('*2*0*2##'); // current STOP echo
        f.blind.onData('*2*2*2##'); // subsequent wall DOWN
        await f.ack(1); await stop;
        assert.equal(f.blind.snapshot().moving, 'closing');
        assert.equal(f.blind.snapshot().blindPhase, 'moving');
        assert.equal(f.blind.snapshot().targetPosition, 0);
        await f.tick(1000);
        approximately(f.blind.snapshot().position, 45);
        assert.equal(f.sent.length, 2);
    });

    for (const waiting of ['queue', 'handshake'] as const) {
        it(`a wall reversal cancels an older STOP waiting in the ${waiting}`, async t => {
            const f = fixture(t, {}, undefined, waiting !== 'handshake');
            f.client.maxConcurrent = 1;
            const up = f.move(80);
            if (waiting === 'handshake') f.connections[0].emit('connected');
            f.blind.onData('*2*1*2##'); await f.ack(0); await up;
            if (waiting === 'queue') f.client.sendCommand({ command: 'blocker' });
            const stop = f.stop();
            const cancelled = assert.rejects(stop, (err: unknown) => err instanceof BlindError && err.code === 'cancelled');
            f.blind.onData('*2*2*2##');
            if (waiting === 'handshake') f.connections[1].emit('connected');
            else await f.ack(1);
            await cancelled;
            await f.tick(1000);
            assert.equal(f.sent.includes('*2*0*2##'), false);
            assert.equal(f.blind.snapshot().moving, 'closing');
            assert.equal(f.blind.snapshot().blindPhase, 'moving');
            assert.equal(f.blind.snapshot().targetPosition, 0);
            approximately(f.blind.snapshot().position, 45);
        });
    }

    it('retargets an ongoing movement without resetting its fractional estimate', async t => {
        const f = fixture(t);
        const first = f.move(80); await f.ack(0); await first;
        await f.tick(125);
        const second = f.move(90); await second;
        assert.equal(f.sent.length, 1);
        await f.tick(1000);
        assert.equal(f.blind.snapshot().position, 55.625);
        assert.equal(f.blind.snapshot().targetPosition, 90);
    });

    it('duplicate direction reports after the echo window do not discard an automatic target', async t => {
        const f = fixture(t);
        const move = f.move(80); await f.ack(0); await move;
        await f.tick(2000);
        f.blind.onData('*2*1*2##'); f.blind.onData('*2*1000#1*2##');
        assert.equal(f.blind.snapshot().targetPosition, 80);
        await f.tick(4000);
        assert.equal(f.sent[1], '*2*0*2##'); await f.ack(1);
        assert.equal(f.blind.snapshot().position, 80);
    });

    it('retargeting to the current position stops instead of reversing', async t => {
        const f = fixture(t);
        const move = f.move(80); await f.ack(0); await move;
        await f.tick(1000);
        const hold = f.move(f.blind.snapshot().position); await f.ack(1); await hold;
        await f.tick(1000);
        assert.deepEqual(f.sent, ['*2*1*2##', '*2*0*2##']);
    });

    it('handles many rapid targets without sending obsolete queued movements', async t => {
        const f = fixture(t); f.client.maxConcurrent = 1;
        f.client.sendCommand({ command: 'blocker' });
        const old = [f.move(80), f.move(20), f.move(90)];
        const latest = f.move(30);
        for (const promise of old) await assert.rejects(promise);
        await f.ack(0);
        assert.deepEqual(f.sent, ['blocker', '*2*2*2##']);
        await f.ack(1); await latest;
        assert.equal(f.blind.snapshot().targetPosition, 30);
    });

    it('a wall STOP wins even if an older status request is still outstanding', async t => {
        const f = fixture(t);
        f.blind.updateStatus();
        const accepted = f.move(80);
        f.blind.onData('*2*1*2##'); await f.ack(1); await accepted;
        await f.tick(1000);
        f.blind.onData('*2*0*2##');
        f.connections[0].onData('*2*1*2##'); // stale command-channel reply
        await f.ack(0); await f.tick(2000);
        assert.deepEqual(f.sent, ['*#2*2##', '*2*1*2##']);
        approximately(f.blind.snapshot().position, 55);
        approximately(f.blind.snapshot().targetPosition, 55);
        assert.equal(f.blind.snapshot().moving, 'stopped');
    });

    it('a rejected calibration keeps the old position and marks it uncertain', async t => {
        const f = fixture(t);
        const calibration = f.calibrate();
        assert.equal(f.blind.snapshot().position, 50);
        f.connections[0].onData(PKT.NACK);
        await assert.rejects(calibration);
        assert.equal(f.blind.serialize().position, 50);
        assert.equal(f.blind.serialize().confidence, 'unknown');
        await f.tick(30000);
        assert.equal(f.sent.length, 1);
    });

    it('times calibration from dispatch, includes slats, and commits only after final STOP', async t => {
        const f = fixture(t, { timeDown: 25, timeSlat: 2, slatPercent: 10 });
        f.client.maxConcurrent = 1;
        f.client.sendCommand({ command: '*#1*9##' });
        const calibration = f.calibrate();
        await f.tick(3000);
        assert.equal(f.blind.snapshot().position, 50);
        await f.ack(0); await f.ack(1); await calibration;
        await f.tick(27990);
        assert.equal(f.sent.length, 2);
        assert.notEqual(f.blind.serialize().confidence, 'calibrated');
        await f.tick(10);
        assert.equal(f.sent[2], '*2*0*2##');
        await f.ack(2);
        assert.equal(f.blind.serialize().confidence, 'calibrated');
        assert.equal(f.blind.serialize().wasMoving, false);
        assert.equal(f.blind.snapshot().calibrating, false);
    });

    it('an interrupted calibration never establishes a zero reference', async t => {
        const f = fixture(t);
        const calibration = f.calibrate(); await f.ack(0); await calibration;
        await f.tick(1000);
        f.blind.onData('*2*0*2##');
        assert.equal(f.blind.snapshot().position, 45);
        assert.equal(f.blind.snapshot().positionConfidence, 'unknown');
        await f.tick(30000);
        assert.equal(f.sent.length, 1);
    });

    it('accepts the specified natural end-stop at full travel before the safety margin expires', async t => {
        const f = fixture(t, {}, { blindPosition: 100 });
        const calibration = f.calibrate(); await f.ack(0); await calibration;
        await f.tick(20000);
        f.blind.onData('*2*0*2##');
        assert.equal(f.blind.snapshot().position, 0);
        assert.equal(f.blind.snapshot().positionConfidence, 'calibrated');
        assert.equal(f.blind.snapshot().calibrating, false);
        await f.tick(2000);
        assert.deepEqual(f.sent, ['*2*2*2##']);
    });

    it('uses DIM10 positions to correct travel and complete at the hardware target', async t => {
        const f = fixture(t);
        const move = f.move(80); await f.ack(0); await move;
        await f.tick(1000);
        f.blind.onData('*#2*2*10*11*60*0*0##');
        approximately(f.blind.snapshot().position, 60);
        assert.equal(f.blind.snapshot().targetPosition, 80);
        await f.tick(4000);
        assert.equal(f.sent[1], '*2*0*2##');
        f.blind.onData('*#2*2*10*10*80*0*0##'); await f.ack(1);
        assert.equal(f.blind.snapshot().positionConfidence, 'measured');
        assert.equal(f.blind.snapshot().position, 80);
        assert.equal(f.blind.snapshot().moving, 'stopped');
    });

    it('still awaits the command ACK if DIM10 reports the target first', async t => {
        const f = fixture(t);
        let completed = false;
        const move = f.move(80).then(() => { completed = true; });
        f.blind.onData('*#2*2*10*10*80*0*0##');
        await settle();
        assert.equal(completed, false);
        assert.equal(f.blind.snapshot().position, 80);
        await f.ack(0); await move;
        assert.equal(f.blind.snapshot().blindPhase, 'idle');
        assert.deepEqual(f.sent, ['*2*1*2##']);
    });

    it('does not treat unchanged DIM10 movement telemetry as a wall command during STOP', async t => {
        const f = fixture(t);
        const move = f.move(80); f.blind.onData('*2*1*2##'); await f.ack(0); await move;
        const stop = f.stop();
        f.blind.onData('*#2*2*10*11*55*0*0##');
        await f.ack(1); await stop;
        assert.equal(f.blind.snapshot().moving, 'stopped');
        approximately(f.blind.snapshot().position, 55);
    });

    it('does not turn a hardware unknown-position report into an invented timed reference', async t => {
        const f = fixture(t);
        f.blind.onData('*#2*2*10*10*255*0*0##');
        assert.equal(f.blind.snapshot().positionConfidence, 'unknown');
        const calibration = f.calibrate(); await f.ack(0); await calibration;
        await f.tick(21000); await f.ack(1);
        assert.equal(f.blind.snapshot().positionConfidence, 'unknown');
        f.blind.onData('*#2*2*10*10*0*0*0##');
        assert.equal(f.blind.snapshot().positionConfidence, 'measured');
    });

    for (const info of [12, 13]) {
        it(`respects disabled actuator state ${info} and recovers on a normal report`, async t => {
            const f = fixture(t);
            f.blind.onData(`*#2*2*10*10*50*0*${info}##`);
            assert.equal(f.blind.snapshot().blindPhase, 'fault');
            await assert.rejects(f.move(100));
            assert.equal(f.sent.length, 0);
            f.blind.onData('*#2*2*10*10*50*0*0##');
            const move = f.move(80); await f.ack(0); await move;
            assert.deepEqual(f.sent, ['*2*1*2##']);
        });
    }

    it('accepts commands again once a plain report shows the disabled motor moving', async t => {
        const f = fixture(t);
        f.blind.onData('*#2*2*10*10*50*0*12##');
        await assert.rejects(f.move(80));
        f.blind.onData('*2*1*2##');
        f.blind.onData('*2*0*2##');
        const move = f.move(80); await f.ack(0); await move;
        assert.deepEqual(f.sent, ['*2*1*2##']);
    });

    it('does not keep a disabled state across a gateway reconnect', async t => {
        const f = fixture(t);
        f.blind.onData('*#2*2*10*10*50*0*13##');
        f.blind.onData('*2*0*2##');
        await assert.rejects(f.move(80), 'a plain STOP alone does not re-enable the actuator');
        f.blind.setOnline(false);
        f.blind.setOnline(true);
        const move = f.move(80); await f.ack(0); await move;
        assert.deepEqual(f.sent, ['*2*1*2##']);
    });

    it('allows an explicit opening after an earlier command-not-executed report', async t => {
        const f = fixture(t, {}, { blindPosition: 0 });
        f.blind.onData('*#2*2*10*10*0*0*14##');
        assert.equal(f.blind.snapshot().blindPhase, 'fault');
        assert.equal(f.sent.length, 0, 'a refusal must not trigger an automatic retry');
        const open = f.move(100);
        assert.deepEqual(f.sent, ['*2*1*2##'], 'a new user request must reach the gateway');
        await f.ack(0); await open;
        assert.equal(f.blind.snapshot().moving, 'opening');
        assert.equal(f.blind.snapshot().targetPosition, 100);
    });

    it('fails a rejected movement without latching the refusal onto a later opening', async t => {
        const f = fixture(t, {}, { blindPosition: 0 });
        const first = f.move(100);
        f.blind.onData('*#2*2*10*10*0*0*14##');
        await assert.rejects(first, (err: unknown) => err instanceof BlindError && err.code === 'communication');
        await f.ack(0);
        assert.equal(f.blind.snapshot().moving, 'stopped', 'late ACK must not erase the rejection');
        const retry = f.move(100);
        assert.deepEqual(f.sent, ['*2*1*2##', '*2*1*2##']);
        await f.ack(1); await retry;
        assert.equal(f.blind.snapshot().moving, 'opening');
    });

    it('supports a shutter on a local bus using its exact WHERE address', async t => {
        const f = fixture(t, { where: '68#4#01' });
        const move = f.move(80); await f.ack(0); await move;
        assert.equal(f.sent[0], '*2*1*68#4#01##');
        f.blind.onData('*#2*68#4#01*10*10*80*0*0##');
        assert.equal(f.blind.snapshot().position, 80);
    });

    it('allows a timed percentage from the last estimate after starting without a reference', async t => {
        const f = fixture(t, {}, {});
        const partial = f.move(40);
        assert.deepEqual(f.sent, ['*2*1*2##']);
        await f.ack(0); await partial;
        await f.tick(8000);
        assert.deepEqual(f.sent, ['*2*1*2##', '*2*0*2##'], 'partial movement must not use a full calibration duration');
        await f.ack(1);
        assert.equal(f.blind.snapshot().position, 40);
        assert.equal(f.blind.snapshot().positionConfidence, 'unknown', 'a timed move is not a measured reference');
    });

    it('allows a timed percentage after startup calibration stops on an already closed blind', async t => {
        const f = fixture(t, { calibration: 'always' }, { blindPosition: 0 });
        f.blind.updateStatus();
        await f.ack(0);
        f.blind.onData('*2*0*2##'); // already at its closed end-stop
        assert.equal(f.blind.snapshot().positionConfidence, 'unknown');
        const partial = f.move(50);
        assert.equal(f.sent[1], '*2*1*2##');
        await f.ack(1); await partial;
        await f.tick(10000);
        assert.equal(f.sent[2], '*2*0*2##'); await f.ack(2);
        approximately(f.blind.snapshot().position, 50);
    });

    it('keeps a stale cached estimate usable for percentage targets after reconnecting', async t => {
        const f = fixture(t, {}, { blindState: { position: 20, confidence: 'estimated', updatedAt: 100000 - 86400001, wasMoving: false } });
        f.blind.setOnline(false); f.blind.setOnline(true);
        assert.equal(f.blind.snapshot().positionConfidence, 'unknown');
        const partial = f.move(50);
        assert.deepEqual(f.sent, ['*2*1*2##']); await f.ack(0); await partial;
        await f.tick(6000); assert.equal(f.sent[1], '*2*0*2##'); await f.ack(1);
        approximately(f.blind.snapshot().position, 50);
    });

    it('still rejects a percentage when an advanced actuator explicitly reports unknown position', async t => {
        const f = fixture(t);
        f.blind.onData('*#2*2*10*10*255*0*0##');
        await assert.rejects(f.move(40), (e: unknown) => e instanceof BlindError && e.code === 'invalid');
        assert.equal(f.sent.length, 0);
    });

    it('allows a full run to establish a timed reference', async t => {
        const f = fixture(t, {}, {});
        const full = f.move(100); await f.ack(0); await full;
        await f.tick(21000); await f.ack(1);
        assert.equal(f.blind.snapshot().position, 100);
        assert.equal(f.blind.snapshot().positionConfidence, 'calibrated');
    });

    it('does not snap a manual STOP near an endpoint to a false reference', async t => {
        const f = fixture(t, {}, { blindPosition: 5 });
        f.blind.onData('*2*2*2##'); await f.tick(400);
        f.blind.onData('*2*0*2##');
        assert.equal(f.blind.snapshot().position, 3);
        assert.equal(f.blind.snapshot().positionConfidence, 'estimated');
    });

    it('filters one F454 phantom but accepts the opposite direction and a later re-press', async t => {
        const f = fixture(t);
        f.blind.onData('*2*2*2##'); await f.tick(1000); f.blind.onData('*2*0*2##');
        f.blind.onData('*2*2*2##');
        assert.equal(f.blind.snapshot().moving, 'stopped');
        f.blind.onData('*2*1*2##');
        assert.equal(f.blind.snapshot().moving, 'opening');
        await f.tick(1000); f.blind.onData('*2*0*2##'); await f.tick(151);
        f.blind.onData('*2*1*2##');
        assert.equal(f.blind.snapshot().moving, 'opening');
    });

    it('a redundant STOP closes the phantom window so a same-direction re-press passes', async t => {
        const f = fixture(t);
        f.blind.onData('*2*2*2##'); await f.tick(1000);
        f.blind.onData('*2*0*2##'); f.blind.onData('*2*0*2##');
        f.blind.onData('*2*2*2##');
        assert.equal(f.blind.snapshot().moving, 'closing');
    });

    it('a missing manual end-stop echo eventually stops reporting movement without claiming calibration', async t => {
        const f = fixture(t);
        f.blind.onData('*2*1*2##'); await f.tick(21000);
        assert.equal(f.blind.snapshot().position, 100);
        assert.equal(f.blind.snapshot().moving, 'stopped');
        assert.equal(f.blind.snapshot().positionConfidence, 'estimated');
        assert.equal(f.sent.length, 0);
    });

    it('a STOP refusal leaves a fault rather than reporting success', async t => {
        const f = fixture(t);
        const move = f.move(80); await f.ack(0); await move;
        const stop = f.stop(); f.connections[1].onData(PKT.NACK);
        await assert.rejects(stop);
        assert.equal(f.blind.snapshot().blindPhase, 'fault');
        assert.equal(f.blind.serialize().confidence, 'unknown');
        assert.equal(f.blind.serialize().wasMoving, true);
        assert.equal(f.blind.snapshot().moving, 'stopped', 'an ACK-only estimate is not a fresh movement observation');
    });

    it('ignores wrong addresses and unsupported packets and handles extended directions', async t => {
        const f = fixture(t);
        f.blind.onData('*2*1*9##'); f.blind.onData('*2*1000#7*2##');
        assert.equal(f.blind.snapshot().moving, 'stopped');
        f.blind.onData('*2*1000#1*2##'); await f.tick(1000);
        approximately(f.blind.snapshot().position, 55);
        f.blind.onData('*2*1000#0*2##');
        assert.equal(f.blind.snapshot().moving, 'stopped');
    });

    it('a disconnect invalidates the position, attempts STOP and never resumes the old target', async t => {
        const f = fixture(t);
        f.blind.updateStatus(); await f.ack(0);
        const move = f.move(80); await f.ack(1); await move;
        await f.tick(1000);
        f.blind.setOnline(false);
        assert.equal(f.sent[2], '*2*0*2##'); await f.ack(2);
        assert.equal(f.blind.snapshot().positionConfidence, 'unknown');
        f.blind.setOnline(true); f.blind.updateStatus();
        f.connections[3].onData('*2*0*2##'); await f.ack(3); await f.tick(30000);
        assert.deepEqual(f.sent, ['*#2*2##', '*2*1*2##', '*2*0*2##', '*#2*2##']);
    });

    it('saves a dirty movement marker and restores it as unknown after restart', async t => {
        const f = fixture(t);
        const move = f.move(80); await f.ack(0); await move;
        await f.tick(1000);
        const context = JSON.parse(JSON.stringify({ blindState: f.blind.serialize() }));
        const restored = new OwnBlindController(f.client, f.client.log, { id: 3, time: 20 }, context, () => {}, { now: () => Date.now() });
        approximately(restored.snapshot().position, 55);
        assert.equal(restored.snapshot().positionConfidence, 'unknown');
        restored.destroy();
        f.blind.onData('*2*0*2##');
        assert.ok(f.events.some(event => event.persist === 'now' && event.state.moving === 'stopped'));
    });

    it('supports whenUnknown calibration and preserves legacy calibrateOnStart:false', async t => {
        const f = fixture(t, { calibration: 'whenUnknown' });
        f.blind.updateStatus();
        assert.deepEqual(f.sent, ['*#2*2##']); await f.ack(0);
        const other = new OwnBlindController(f.client, f.client.log, { id: 3, time: 20, calibration: 'whenUnknown' }, {}, () => {}, { now: () => Date.now() });
        other.setOnline(true); other.updateStatus();
        assert.equal(f.sent[1], '*2*2*3##'); await f.ack(1);
        other.destroy();
    });

    it('identify uses a one-second dispatched jog rather than a full movement', async t => {
        const f = fixture(t);
        const identify = f.blind.identify(); await f.ack(0); await identify;
        await f.tick(1000);
        assert.equal(f.sent[1], '*2*0*2##'); await f.ack(1);
        approximately(f.blind.snapshot().position, 55);
    });

    for (const config of [{ time: NaN }, { time: Infinity }, { time: 0 }, { timeSlat: 2 }, { slatPercent: 100 }, { timeSlat: -1 }]) {
        it(`rejects inconsistent timing ${JSON.stringify(config)}`, t => {
            assert.throws(() => fixture(t, config));
        });
    }
});
