import type { CommandFailure } from './OwnNet';

export type OwnErrorCode = 'offline' | 'busy' | 'cancelled' | 'timeout' | 'communication' | 'invalid';

export class OwnCommandError extends Error {
    constructor(readonly code: OwnErrorCode, message: string) { super(message); }
}

export function commandFailureCode(failure?: CommandFailure): OwnErrorCode {
    if (failure === 'cancelled') return 'cancelled';
    if (failure === 'timeout' || failure === 'expired') return 'timeout';
    return 'communication';
}

export function hapStatusForError(code: OwnErrorCode, status: Record<string, number>): number {
    switch (code) {
        case 'busy': return status.RESOURCE_BUSY;
        case 'timeout': return status.OPERATION_TIMED_OUT;
        case 'cancelled':
        case 'invalid': return status.NOT_ALLOWED_IN_CURRENT_STATE;
        default: return status.SERVICE_COMMUNICATION_FAILURE;
    }
}
