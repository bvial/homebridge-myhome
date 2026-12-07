/** WHO 2 frames from the 2026-11-20 F454 capture, with all shutters physically closed.
 * Only per-shutter monitor packets and the movement command's ACK are retained.
 * The capture has second-resolution timestamps: these fixtures preserve ordering,
 * not inferred millisecond timings. No HomeKit credentials/configuration are copied.
 */
export const f454ClosedStartup = [
    { where: '85', frames: ['*2*1000#0*85##', '*2*0*85##', '*2*1000#2*85##', '*#*1##', '*2*2*85##'] },
    { where: '84', frames: ['*2*1000#0*84##', '*2*0*84##', '*2*1000#2*84##', '*2*2*84##', '*#*1##'] },
    { where: '77', frames: ['*2*1000#0*77##', '*2*0*77##', '*#*1##', '*2*1000#2*77##', '*2*2*77##'] },
    { where: '83', frames: ['*2*1000#0*83##', '*2*1000#2*83##', '*#*1##', '*2*0*83##', '*2*2*83##'] },
    { where: '82', frames: ['*2*1000#0*82##', '*2*0*82##', '*#*1##', '*2*1000#2*82##', '*2*2*82##'] },
    { where: '81', frames: ['*2*1000#0*81##', '*2*0*81##', '*2*1000#2*81##', '*#*1##', '*2*2*81##'] },
    { where: '89', frames: ['*2*1000#0*89##', '*2*0*89##', '*#*1##', '*2*1000#2*89##', '*2*2*89##'] },
    { where: '88', frames: ['*2*1000#0*88##', '*2*0*88##', '*#*1##', '*2*1000#2*88##', '*2*2*88##'] },
    { where: '86', frames: ['*2*1000#0*86##', '*2*0*86##', '*2*1000#2*86##', '*#*1##', '*2*2*86##'] },
    { where: '87', frames: ['*2*1000#0*87##', '*2*0*87##', '*#*1##', '*2*1000#2*87##', '*2*2*87##'] },
] as const;

/** Second capture, 18:39:28: shutter 88 was physically open before restart.
 * No further shutter 88 frame is present up to 18:41:01; monitor keep-alives continue.
 */
export const f454OpenStartup88 = {
    where: '88',
    frames: ['*2*1000#0*88##', '*2*0*88##', '*2*1000#2*88##', '*#*1##', '*2*2*88##'],
} as const;
