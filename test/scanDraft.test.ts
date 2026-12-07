import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildDraftConfig } from '../lib/scanDraft';

describe('buildDraftConfig', () => {
    it('drafts blinds without calibration at every startup, like auto-discovery', () => {
        const draft = buildDraftConfig([{ who: 2, where: '11', packets: [] }]);
        assert.deepEqual(draft.blinds, [{ id: 11, name: 'Blind 11', time: 30, calibrateOnStart: false }]);
    });

    it('gives a WHO 25 contact a distinct id when it collides with a WHO 9 contact', () => {
        const draft = buildDraftConfig([
            { who: 25, where: '31', packets: [] },
            { who: 9, where: '31', packets: [] },
        ]);
        assert.deepEqual(draft.contacts, [
            { id: 31, name: 'Contact 31' },
            { id: 1031, name: 'Contact 31', protocol: 'dry-contact', where: '31' },
        ]);
    });
});
