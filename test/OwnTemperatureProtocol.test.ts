import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeTemperatureReport, manualTemperatureCommand, normalizeSetpoint, temperatureActuatorAddress, temperatureModeCommand } from '../lib/OwnTemperatureProtocol';

describe('WHO 4 pure protocol boundary', () => {
    it('decodes all DIM 20 actuator states without assigning a heating/cooling season', () => {
        for (let value = 0; value <= 9; value++) {
            assert.deepEqual(decodeTemperatureReport(`*#4*12#3*20*${value}##`),
                { kind: 'actuator', where: '12#3', zone: 12, actuator: 3, active: [1, 2, 6, 7, 8, 9].includes(value) });
        }
        assert.deepEqual(temperatureActuatorAddress('01#9'), { zone: 1, actuator: 9 });
        for (const where of ['1', '#1', '#0#1', '1#0', '1#10', '100#1', '1#1#2']) assert.equal(temperatureActuatorAddress(where), null);
        assert.equal(decodeTemperatureReport('*#4*1#0*20*1##')?.kind, 'diagnostic', 'a group is not an individual output');
        for (const packet of ['*#4*1#1*20*10##', '*#4*1#10*20*1##', '*#4*100#1*20*1##', '*#4*1#1*20*1*0##']) {
            assert.equal(decodeTemperatureReport(packet), null, packet);
        }
    });

    it('encodes half-degree heating/cooling writes and address-specific AUTO', () => {
        assert.deepEqual(manualTemperatureCommand('#10', 21.26, 'cool'), { command: '*#4*#10*#14*0215*2##', temperature: 21.5 });
        assert.deepEqual(manualTemperatureCommand('#10', 21.26, 'generic'), { command: '*#4*#10*#14*0215*3##', temperature: 21.5 });
        assert.equal(temperatureModeCommand('#10', 'auto'), '*4*311*#10##');
        assert.equal(temperatureModeCommand('#0', 'auto'), '*4*3100*#0##');
        for (const value of [NaN, Infinity, 4.99, 30.01]) assert.throws(() => normalizeSetpoint(value));
    });
    it('distinguishes measurements, passive setpoints, operating mode and valve activity', () => {
        assert.deepEqual(decodeTemperatureReport('*#4*10*0*0211##'), { kind: 'temperature', where: '10', value: 21.1 });
        assert.deepEqual(decodeTemperatureReport('*#4*10*14*0211*3##'), { kind: 'setpoint', where: '10', value: 21.1, mode: undefined });
        assert.deepEqual(decodeTemperatureReport('*4*210#0215*#10##'), { kind: 'mode', where: '#10', mode: 'cool', temperature: 21.5 });
        assert.deepEqual(decodeTemperatureReport('*#4*10*19*6*0##'), { kind: 'activity', where: '10', mode: 'cool' });
        assert.deepEqual(decodeTemperatureReport('*4*1*10##'), { kind: 'season', where: '10', mode: 'heat' });
        assert.deepEqual(decodeTemperatureReport('*4*310*#10##'), { kind: 'manual-generic', where: '#10' });
        assert.deepEqual(decodeTemperatureReport('*4*211*#10##'), { kind: 'mode', where: '#10', mode: 'auto', season: 'cool' });
    });
    it('rejects malformed temperature fields, unsupported dimensions and other WHO values', () => {
        for (const packet of ['*#4*1*14*9999*1##', '*#4*1*14*0215*7##', '*#4*1*19*9*0##', '*#4*1*0*0210*1*2##', '*#4*1*99*0210##', '*#1*1*0*0210##']) {
            assert.equal(decodeTemperatureReport(packet), null, packet);
        }
    });

    it('decodes central WHAT 0/1 as the season, never as a manual mode (WHO 4 §1.1, §1.7)', () => {
        assert.deepEqual(decodeTemperatureReport('*4*0*#1##'), { kind: 'season', where: '#1', mode: 'cool' });
        assert.deepEqual(decodeTemperatureReport('*4*1*#0##'), { kind: 'season', where: '#0', mode: 'heat' });
    });

    it('decodes holiday, vacation and memo-scenario programmes as AUTO with their season (§1.1, §1.6.11-16)', () => {
        const auto = (where: string, season?: 'heat' | 'cool') => ({ kind: 'mode', where, mode: 'auto', ...(season ? { season } : {}) });
        assert.deepEqual(decodeTemperatureReport('*4*115#3*#0##'), auto('#0', 'heat'));
        assert.deepEqual(decodeTemperatureReport('*4*215#1103*#0##'), auto('#0', 'cool'));
        assert.deepEqual(decodeTemperatureReport('*4*13002#3103*#0##'), auto('#0', 'heat'));
        assert.deepEqual(decodeTemperatureReport('*4*23256*#0##'), auto('#0', 'cool'));
        assert.deepEqual(decodeTemperatureReport('*4*33002#3103*#0##'), auto('#0'));
        assert.deepEqual(decodeTemperatureReport('*4*1205*#0##'), auto('#0', 'heat'));
        assert.deepEqual(decodeTemperatureReport('*4*2216*#0##'), auto('#0', 'cool'));
        assert.deepEqual(decodeTemperatureReport('*4*3201*#0##'), auto('#0'));
        for (const what of [3000, 22, 23, 24, 30, 31, 40]) assert.equal(decodeTemperatureReport(`*4*${what}*#0##`)?.kind, 'diagnostic', String(what));
        assert.equal(decodeTemperatureReport('*4*1217*#0##'), null);
    });

    it('derives the season from probe antifreeze/thermal protection (§1.5.6)', () => {
        assert.deepEqual(decodeTemperatureReport('*4*102*1##'), { kind: 'season', where: '1', mode: 'heat' });
        assert.deepEqual(decodeTemperatureReport('*4*202*1##'), { kind: 'season', where: '1', mode: 'cool' });
        assert.equal(decodeTemperatureReport('*4*302*1##')?.kind, 'diagnostic');
    });
});
