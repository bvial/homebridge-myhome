export type OwnPacketSource = 'monitor' | 'status';

/** Invalidates an entire status request when a command or monitor event supersedes it. */
export class OwnStatusGuard {
    private revision = 0;

    invalidate(): void { this.revision++; }

    capture(apply: (packet: string) => void): (packet: string) => void {
        const revision = this.revision;
        return packet => {
            if (revision === this.revision) apply(packet);
        };
    }
}
