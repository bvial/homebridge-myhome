import type { Logging } from 'homebridge';
import { performance } from 'node:perf_hooks';
import { OwnClient, PKT } from './OwnNet';
import { BlindPositionEstimator, type BlindDirection, type BlindTiming } from './BlindPositionEstimator';
import { errorMessage } from './utils';
import { OwnProtcol } from './OwnProtcol';
import { BLIND_TIMING } from './blindConstants';
import { OwnStatusGuard, type OwnPacketSource } from './OwnStatusGuard';
import { OwnCommandError as BlindError, commandFailureCode } from './OwnCommandError';
export { OwnCommandError as BlindError } from './OwnCommandError';

export type PositionConfidence = 'unknown' | 'estimated' | 'calibrated' | 'measured';
export type BlindPhase = 'idle' | 'starting' | 'moving' | 'stopping' | 'reversing' | 'calibrating' | 'fault';
export interface BlindConfig {
    id: number;
    name?: string;
    time?: number;
    timeUp?: number;
    timeDown?: number;
    timeSlat?: number;
    slatPercent?: number;
    calibrateOnStart?: boolean;
    calibration?: 'always' | 'whenUnknown' | 'manual';
    calibrationSwitch?: boolean;
    postStopGraceMs?: number;
    where?: string;
}
export interface BlindCache {
    position: number;
    confidence: PositionConfidence;
    updatedAt: number;
    wasMoving: boolean;
}
export interface BlindState {
    position: number;
    targetPosition: number;
    moving: BlindDirection;
    online: boolean;
    positionConfidence: PositionConfidence;
    blindPhase: BlindPhase;
    calibrating: boolean;
}
type MotionPlan = { kind: 'target'; target: number }
    | { kind: 'reference'; target: 0 | 100; reason: 'calibration' | 'unknown-position' }
    | { kind: 'identify'; target: 100 };

const isCalibration = (plan?: MotionPlan) => plan?.kind === 'reference' && plan.reason === 'calibration';

interface Operation {
    id: number;
    plan: MotionPlan;
    acknowledged?: boolean;
    reached?: boolean;
    deadline?: number;
    resolve(): void;
    reject(error: Error): void;
}
type EchoForm = 'standard' | 'extended' | 'dimension';
interface Transmission {
    direction: BlindDirection;
    sentAt?: number;
    sequence: number;
    manualRevision: number;
    echoes: Set<EchoForm>;
    preparatoryStops?: Set<EchoForm>;
    completed: boolean;
    expires: number;
    promise: Promise<void>;
    failure?: BlindError;
    reject(error: BlindError): void;
}

/** One motor state machine for both adapters. No HAP services or characteristics. */
export class OwnBlindController {
    private readonly estimator: BlindPositionEstimator;
    private readonly key: string;
    private readonly policy: NonNullable<BlindConfig['calibration']>;
    private readonly graceMs: number;
    private readonly now: () => number;
    private readonly wallNow: () => number;
    private online = false;
    private disposed = false;
    private initialized = false;
    private confidence: PositionConfidence;
    private uncertainMotion = false;
    /** Whether the current movement was observed on the bus rather than inferred from an ACK. */
    private motionObserved = false;
    private phase: BlindPhase = 'idle';
    private target: number;
    private generation = 0;
    private readonly statusGuard = new OwnStatusGuard();
    private sentSequence = 0;
    private manualRevision = 0;
    private operation?: Operation;
    private transmissions: Transmission[] = [];
    private timer?: ReturnType<typeof setTimeout>;
    private manualDeadline?: number;
    private graceUntil = 0;
    private lastDirection: BlindDirection = 'stopped';
    private lastBucket = -1;
    private queryPending = false;
    readonly where: string;
    private actuatorDisabled = false;
    private reportedPosition?: number | null;

    constructor(
        private readonly client: OwnClient,
        private readonly log: Logging,
        readonly config: BlindConfig,
        context: Record<string, unknown>,
        private readonly changed: (state: BlindState, persist?: 'now' | 'later') => void,
        clock: { now?: () => number; wallNow?: () => number } = {},
    ) {
        this.now = clock.now ?? (() => performance.now());
        this.wallNow = clock.wallNow ?? (() => Date.now());
        if (!Number.isInteger(config.id) || config.id <= 0) throw new Error('Blind id must be a positive integer');
        this.where = config.where ?? String(config.id);
        if (!OwnProtcol.isWhere(this.where)) throw new Error('Blind where must be an OpenWebNet address');
        const positive = (value: unknown, name: string): number => {
            if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > BLIND_TIMING.maxTravelSeconds) {
                throw new Error(`Blind ${config.id}: ${name} must be a positive number of seconds (maximum 3600)`);
            }
            return value;
        };
        const timing: BlindTiming = {
            timeUp: positive(config.timeUp ?? config.time, 'timeUp or time'),
            timeDown: positive(config.timeDown ?? config.time, 'timeDown or time'),
            timeSlat: config.timeSlat ?? 0,
            slatPercent: config.slatPercent ?? 0,
        };
        if (!Number.isFinite(timing.timeSlat) || timing.timeSlat < 0 || timing.timeSlat > BLIND_TIMING.maxTravelSeconds
            || !Number.isFinite(timing.slatPercent) || timing.slatPercent < 0 || timing.slatPercent >= 100
            || (timing.timeSlat > 0) !== (timing.slatPercent > 0)) {
            throw new Error(`Blind ${config.id}: timeSlat and slatPercent must both be zero or both positive; slatPercent must be below 100`);
        }
        this.policy = config.calibration ?? (config.calibrateOnStart === false ? 'manual' : 'always');
        if (!['always', 'whenUnknown', 'manual'].includes(this.policy)) throw new Error('Invalid blind calibration policy');
        this.graceMs = config.postStopGraceMs ?? BLIND_TIMING.postStopGrace;
        if (!Number.isFinite(this.graceMs) || this.graceMs < 0 || this.graceMs > BLIND_TIMING.maxPostStopGrace) throw new Error('postStopGraceMs must be in 0..1000');
        const cache = context.blindState as Partial<BlindCache> | undefined;
        const valid = (p: unknown): p is number => typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 100;
        const position = valid(cache?.position) ? cache.position : valid(context.blindPosition) ? context.blindPosition : 0;
        this.confidence = valid(cache?.position) && ['unknown', 'estimated', 'calibrated', 'measured'].includes(cache?.confidence ?? '')
            ? cache.confidence! : valid(context.blindPosition) ? 'estimated' : 'unknown';
        if (cache?.wasMoving || (typeof cache?.updatedAt === 'number' && this.wallNow() - cache.updatedAt > BLIND_TIMING.cacheMaxAge)) this.confidence = 'unknown';
        this.estimator = new BlindPositionEstimator(timing, position);
        this.target = position;
        this.key = `2:${config.id}`;
    }

    snapshot(): BlindState {
        return {
            position: this.estimator.position(this.now()), targetPosition: this.target,
            moving: this.estimator.direction, online: this.online && !this.disposed,
            positionConfidence: this.confidence, blindPhase: this.phase,
            calibrating: isCalibration(this.operation?.plan),
        };
    }

    serialize(): BlindCache {
        return { position: this.estimator.position(this.now()), confidence: this.confidence,
            updatedAt: this.wallNow(), wasMoving: this.estimator.direction !== 'stopped' || this.uncertainMotion };
    }

    private notify(persist?: 'now' | 'later'): void {
        if (this.disposed) return;
        const state = this.snapshot();
        const bucket = Math.floor(state.position / 10);
        if (bucket !== this.lastBucket) { this.lastBucket = bucket; persist ??= 'later'; }
        // Presentation/cache failures must not interrupt command settlement or
        // the timer that sends STOP at the requested position.
        try { this.changed(state, persist); } catch (err) {
            this.log.warn('[%s] Blind notification failed: %s', this.config.id, errorMessage(err));
        }
    }

    setOnline(online: boolean): void {
        if (this.disposed || this.online === online) return;
        this.online = online;
        this.statusGuard.invalidate();
        if (!online) {
            const needsStop = this.estimator.direction !== 'stopped' || this.transmissions.some(t => !t.completed);
            this.uncertainMotion = needsStop;
            this.confidence = 'unknown';
            this.manualRevision++;
            this.cancel(new BlindError('offline', 'Gateway disconnected'));
            this.estimator.stop(this.now());
            this.motionObserved = false;
            this.phase = 'fault';
            // A disabled state is re-reported by the gateway if it still applies.
            this.actuatorDisabled = false;
            // A monitor failure can leave the command channel usable. Keep one
            // best-effort STOP, never replay an old movement on reconnect.
            if (needsStop) void this.send('stopped', this.generation).catch(err => this.log.warn('[%s] Disconnect STOP failed: %s', this.config.id, errorMessage(err)));
        }
        this.notify('now');
    }

    updateStatus(): void {
        if (!this.online || this.disposed) return;
        if (!this.initialized) {
            this.initialized = true;
            if (this.policy === 'always' || (this.policy === 'whenUnknown' && this.confidence === 'unknown')) {
                void this.calibrate().catch(err => this.log.warn('[%s] Calibration failed: %s', this.config.id, errorMessage(err)));
                return;
            }
        }
        if (this.operation || this.queryPending || this.transmissions.some(t => !t.completed)) return;
        const generation = this.generation;
        this.queryPending = true;
        const queued = this.client.sendCommand({
            command: `*#2*${this.where}##`, serialKey: `${this.key}:status`, priority: 'background',
            expiresAt: Date.now() + BLIND_TIMING.commandMaxAge,
            shouldSend: () => !this.disposed && this.online && !this.operation && generation === this.generation,
            packet: this.statusGuard.capture(packet => this.onData(packet, 'status')),
            done: () => { this.queryPending = false; },
        });
        if (!queued) this.queryPending = false;
    }

    moveTo(target: number): Promise<void> {
        this.log.info('[%s] Blind target requested: %s%% (position=%s%%, confidence=%s, phase=%s)',
            this.config.id, target, Math.round(this.estimator.position(this.now())), this.confidence, this.phase);
        if (!Number.isFinite(target) || target < 0 || target > 100) return Promise.reject(new BlindError('invalid', 'Position must be in 0..100'));
        if (this.reportedPosition === null && target !== 0 && target !== 100) {
            return Promise.reject(new BlindError('invalid', 'Actuator reports unknown position (255): fully open or close the blind before choosing a partial position'));
        }
        if (this.confidence !== 'unknown' && Math.abs(target - this.estimator.position(this.now())) < 0.01
            && (this.estimator.direction !== 'stopped' || this.transmissions.some(t => !t.completed))) return this.stop();
        return this.begin(this.confidence === 'unknown' && (target === 0 || target === 100)
            ? { kind: 'reference', target, reason: 'unknown-position' } : { kind: 'target', target });
    }

    calibrate(): Promise<void> { return this.begin({ kind: 'reference', target: 0, reason: 'calibration' }); }
    identify(): Promise<void> { return this.begin({ kind: 'identify', target: 100 }); }

    private begin(plan: MotionPlan): Promise<void> {
        if (!this.online || this.disposed) return Promise.reject(new BlindError('offline', 'Gateway is offline'));
        if (this.actuatorDisabled) return Promise.reject(new BlindError('invalid', 'The actuator reports a disabled state (WHO 2 shutterInfo 12/13)'));
        this.cancel(new BlindError('cancelled', 'Replaced by a newer blind command'));
        if (isCalibration(plan)) this.confidence = 'unknown';
        this.target = plan.target;
        let resolve!: () => void;
        let reject!: (error: Error) => void;
        const result = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
        const op: Operation = { id: this.generation, plan, resolve, reject };
        this.operation = op;
        this.phase = isCalibration(plan) ? 'calibrating' : 'starting';
        this.notify();
        void this.drive(op).catch(err => this.fail(op, err));
        return result;
    }

    private async drive(op: Operation): Promise<void> {
        const { plan } = op;
        const timedTarget = plan.kind === 'target';
        const position = this.estimator.position(this.now());
        let direction: Exclude<BlindDirection, 'stopped'> = plan.target > position || plan.target === 100 ? 'opening' : 'closing';
        const pending = this.transmissions.filter(t => !t.completed).slice(-1)[0];
        if (timedTarget && Math.abs(plan.target - position) < 0.01 && !pending && this.estimator.direction === 'stopped') {
            this.operation = undefined; this.phase = 'idle'; op.resolve(); this.notify('now'); return;
        }
        if (pending || this.estimator.direction !== 'stopped') {
            if (timedTarget && pending?.direction === direction) {
                try { await pending.promise; } catch { /* The current intent can retry after a cancelled handshake. */ }
            } else if (!timedTarget || pending || this.estimator.direction !== direction) {
                this.phase = 'reversing';
                await this.send('stopped', op.id);
            }
        }
        if (this.operation !== op || !this.online) return;
        // The first ACK may have been delayed while the motor passed the new target.
        if (timedTarget) {
            const current = this.estimator.position(this.now());
            if (Math.abs(plan.target - current) < 0.01) {
                await this.finish(op);
                op.resolve();
                return;
            }
            direction = plan.target > current ? 'opening' : 'closing';
            if (this.estimator.direction !== 'stopped' && this.estimator.direction !== direction) {
                this.phase = 'reversing';
                await this.send('stopped', op.id);
                if (this.operation !== op) return;
                direction = plan.target > this.estimator.position(this.now()) ? 'opening' : 'closing';
            }
        }
        if (this.estimator.direction !== direction || !timedTarget) {
            await this.send(direction, op.id, startedAt => {
                if (plan.kind === 'reference') op.deadline = startedAt + this.estimator.fullTravel(direction) + BLIND_TIMING.travelMargin;
                else if (plan.kind === 'identify') op.deadline = startedAt + BLIND_TIMING.identifyDuration;
            });
        }
        if (this.operation !== op) return;
        op.acknowledged = true;
        if (op.reached && this.estimator.direction === 'stopped') {
            this.operation = undefined;
            this.phase = 'idle';
            this.target = this.estimator.position(this.now());
            op.resolve();
            this.notify('now');
            this.schedule();
            return;
        }
        this.phase = isCalibration(plan) ? 'calibrating' : 'moving';
        op.resolve(); // Acknowledgement, not a claim that the target was reached.
        this.notify('now');
        this.schedule();
    }

    async stop(): Promise<void> {
        if (this.disposed || !this.online) throw new BlindError('offline', 'Gateway is offline');
        this.cancel(new BlindError('cancelled', 'Blind stopped'));
        const id = this.generation;
        this.target = this.estimator.position(this.now());
        this.phase = 'stopping';
        this.notify();
        this.schedule();
        try {
            await this.send('stopped', id);
            if (id === this.generation && this.estimator.direction === 'stopped') {
                this.phase = 'idle'; this.target = this.estimator.position(this.now()); this.notify('now');
            }
        } catch (err) {
            if (id === this.generation) this.markFault();
            throw err;
        }
    }

    private cancel(error: Error): void {
        this.generation++;
        this.statusGuard.invalidate();
        this.operation?.reject(error);
        this.operation = undefined;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.client.cancelQueued(this.key);
        this.client.cancelQueued(`${this.key}:status`);
    }

    private send(direction: BlindDirection, generation: number, started?: (at: number) => void): Promise<void> {
        let resolve!: () => void;
        let reject!: (error: Error) => void;
        const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
        const transmission: Transmission = { direction, sequence: 0, manualRevision: this.manualRevision, echoes: new Set(),
            completed: false, expires: Infinity, promise,
            reject: error => {
                if (transmission.failure) return;
                transmission.failure = error;
                reject(error);
            },
        };
        this.transmissions = this.transmissions.filter(t => t.expires >= this.now());
        this.transmissions.push(transmission);
        const queuedAt = this.now();
        const code = direction === 'opening' ? 1 : direction === 'closing' ? 2 : 0;
        const queued = this.client.sendCommand({
            command: `*2*${code}*${this.where}##`, serialKey: this.key,
            priority: direction === 'stopped' ? 'stop' : undefined,
            expiresAt: direction === 'stopped' ? undefined : Date.now() + BLIND_TIMING.commandMaxAge,
            shouldSend: () => !this.disposed && generation === this.generation && (this.online || direction === 'stopped'),
            started: () => {
                this.statusGuard.invalidate();
                transmission.sentAt = this.now();
                transmission.sequence = ++this.sentSequence;
                transmission.manualRevision = this.manualRevision;
                if (direction !== 'stopped') this.uncertainMotion = true;
                this.notify('now');
                started?.(transmission.sentAt);
            },
            done: (packet, _index, failure) => {
                transmission.completed = true;
                transmission.expires = this.now() + BLIND_TIMING.echoWindow;
                // A hardware refusal can settle any command (including STOP)
                // before its TCP ACK. The ACK must only release the network slot.
                if (transmission.failure) return;
                if (packet !== PKT.ACK) {
                    transmission.reject(new BlindError(commandFailureCode(failure),
                        `Blind command ${code} failed: ${failure ?? 'gateway rejection or disconnection'}`));
                    return;
                }
                this.statusGuard.invalidate();
                if (!this.disposed && transmission.manualRevision === this.manualRevision && transmission.echoes.size === 0) {
                    this.observe(direction, transmission.sentAt ?? this.now(), 'ack');
                }
                this.log.debug('[%s] Blind command %s: queue=%dms, ACK=%dms', this.config.id, code,
                    (transmission.sentAt ?? queuedAt) - queuedAt, this.now() - (transmission.sentAt ?? queuedAt));
                resolve();
            },
        });
        if (!queued) {
            transmission.completed = true; transmission.expires = this.now();
            transmission.reject(new BlindError('busy', 'Blind command queue is full'));
        }
        return promise;
    }

    onData(packet: string, source: OwnPacketSource = 'monitor'): void {
        if (this.disposed || !this.online) return;
        const report = OwnProtcol.decodeBlindReport(packet);
        if (!report || report.where !== this.where) return;
        const direction = report.direction;
        const measured = report.position !== undefined;
        const form: EchoForm = measured ? 'dimension' : packet.startsWith('*2*1000#') ? 'extended' : 'standard';
        const actuatorFault = report.disabled || report.rejected;
        const now = this.now();
        this.transmissions = this.transmissions.filter(t => t.expires >= now);
        // Detailed reports carry measurements/faults, not just command echoes.
        // They may confirm the current transmission, but must never be discarded
        // by correlation with an older transmission or the F454 phantom filter.
        const echo = source === 'monitor' ? this.transmissions.find(t => t.sentAt !== undefined && !t.failure && !t.echoes.has(form) && t.direction === direction
            && (!measured || (t.sequence === this.sentSequence && t.manualRevision === this.manualRevision))) : undefined;
        // The F454 can emit extended STOP + normal STOP before an UP/DOWN.
        // Correlate only a pair begun before ACK/motion on the latest transmission.
        // Its normal copy can arrive after the movement echo (as in the capture).
        // Never infer an endpoint, ignore DIM 10, or suppress repeated STOPs.
        if (!echo && !measured && direction === 'stopped' && source === 'monitor' && this.operation) {
            const starting = this.transmissions.find(t => t.sequence === this.sentSequence
                && t.direction !== 'stopped' && !t.failure && t.manualRevision === this.manualRevision
                && t.sentAt !== undefined && now - t.sentAt <= BLIND_TIMING.echoWindow);
            if (starting && (starting.preparatoryStops ? !starting.preparatoryStops.has(form)
                : form === 'extended' && !starting.completed && starting.echoes.size === 0 && this.estimator.direction === 'stopped')) {
                (starting.preparatoryStops ??= new Set()).add(form);
                this.statusGuard.invalidate();
                this.log.debug('[%s] Correlated preparatory STOP (%s) before blind movement', this.config.id, form);
                return;
            }
        }
        if (!measured && !echo && source === 'monitor' && direction !== 'stopped' && direction === this.lastDirection && now < this.graceUntil) {
            this.graceUntil = 0;
            return;
        }
        if (echo) {
            echo.echoes.add(form);
            // Command and monitor sockets can deliver events in different orders.
            // An old echo must not undo a later transmission or a wall action,
            // nor invalidate the ACK fallback of the current command.
            if (echo.sequence < this.sentSequence || echo.manualRevision !== this.manualRevision) return;
        } else if (report.position === undefined || direction === 'stopped'
            || direction !== this.estimator.direction || actuatorFault) {
            this.manualRevision++;
        }
        if (source === 'monitor') this.statusGuard.invalidate();
        if (report.position !== undefined) {
            this.reportedPosition = report.position;
            // A refusal describes one command. Only the explicit disabled states
            // may prevent subsequent user requests from reaching the gateway.
            this.actuatorDisabled = !!report.disabled;
        } else if (this.actuatorDisabled && direction !== 'stopped') {
            // Plain reports carry no shutterInfo, but a moving motor proves the
            // actuator was re-enabled; otherwise every request would stay refused.
            this.actuatorDisabled = false;
            this.log.info('[%s] Blind actuator moving again: accepting commands', this.config.id);
        }
        const op = this.operation;
        const measuredTarget = typeof report.position === 'number' && op && report.position === op.plan.target;
        const fullRun = !measured && this.reportedPosition === undefined && op?.plan.kind === 'reference' && op.acknowledged && op.deadline !== undefined
            && now >= op.deadline - BLIND_TIMING.travelMargin && this.estimator.direction !== 'stopped';
        if (direction === 'stopped' && op && !actuatorFault && (measuredTarget || fullRun)) {
            // WHO 2 §3.0.1 sends STOP at the natural end-stop. The one-second
            // safety margin must not turn a completed full run into a failed calibration.
            this.estimator.reference(op.plan.target, now);
            this.confidence = measuredTarget ? 'measured' : 'calibrated';
            if (op.acknowledged) {
                this.operation = undefined;
                op.resolve();
            } else {
                op.reached = true;
            }
            this.observe('stopped', now, 'bus');
            return;
        }
        if (source === 'monitor' && !echo && !actuatorFault && (this.operation || this.transmissions.some(t => !t.completed))
            && (direction === 'stopped' || direction !== this.estimator.direction)) {
            if (isCalibration(this.operation?.plan)) this.confidence = 'unknown';
            this.cancel(new BlindError('cancelled', 'Wall control overrides the automatic movement'));
            this.phase = 'idle';
        }
        if (!echo && direction === 'stopped' && this.estimator.direction !== 'stopped') this.graceUntil = now + this.graceMs;
        else this.graceUntil = 0;
        if (report.position !== undefined) {
            if (report.position === null) this.confidence = 'unknown';
            else {
                this.estimator.reference(report.position, now);
                this.confidence = direction === 'stopped' ? 'measured' : 'estimated';
            }
        }
        this.observe(direction, now, 'bus');
        if (this.actuatorDisabled || report.rejected) {
            this.log.warn('[%s] Blind actuator %s: %s', this.config.id,
                this.actuatorDisabled ? 'disabled' : 'did not execute the command', packet);
            const error = new BlindError('communication', 'Actuator command rejected or disabled');
            const pending = this.transmissions.find(t => !t.completed && t.sentAt !== undefined && t.sequence === this.sentSequence);
            pending?.reject(error);
            this.cancel(error);
            // shutterInfo describes the command result; shutterStatus still
            // describes the actual motor, which can continue its previous run.
            this.markFault();
        }
    }

    private observe(direction: BlindDirection, at: number, source: 'bus' | 'ack'): void {
        if (source === 'bus') this.motionObserved = direction !== 'stopped';
        else if (direction !== this.estimator.direction) this.motionObserved = false;
        if (direction === 'stopped') {
            this.estimator.stop(at);
            this.uncertainMotion = false;
            this.manualDeadline = undefined;
            if (!this.operation) { this.target = this.estimator.position(at); this.phase = this.online ? 'idle' : 'fault'; }
        } else {
            if (this.estimator.direction !== direction) {
                this.estimator.start(direction, at);
                this.manualDeadline = at + this.estimator.fullTravel(direction) + BLIND_TIMING.travelMargin;
                if (this.confidence === 'calibrated' || this.confidence === 'measured') this.confidence = 'estimated';
            }
            this.lastDirection = direction;
            if (!this.operation) { this.target = direction === 'opening' ? 100 : 0; this.phase = 'moving'; }
        }
        this.notify('now');
        this.schedule();
    }

    private schedule(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        if (this.disposed || !this.online) return;
        const op = this.operation;
        if (op?.reached && !op.acknowledged) return;
        const deadline = this.phase === 'stopping' ? undefined : op?.deadline ?? (op ? undefined : this.manualDeadline);
        const remaining = deadline !== undefined ? deadline - this.now()
            : op && this.phase === 'moving' ? this.estimator.remaining(op.plan.target, this.now()) : Infinity;
        if (this.estimator.direction === 'stopped' && remaining === Infinity) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            if (this.operation === op && op && (this.phase === 'moving' || this.phase === 'calibrating')) {
                const reached = op.deadline !== undefined ? this.now() >= op.deadline : this.estimator.remaining(op.plan.target, this.now()) <= 0.01;
                if (reached) {
                    this.phase = 'stopping';
                    if (isCalibration(op.plan)) this.log.info('[%s] Calibration travel time elapsed — requesting STOP', this.config.id);
                    void this.finish(op).catch(err => this.fail(op, err));
                }
            } else if (!op && this.manualDeadline !== undefined && this.now() >= this.manualDeadline && this.phase !== 'stopping') {
                this.estimator.stop(this.now());
                this.motionObserved = false;
                this.target = this.estimator.position(this.now());
                if (this.phase !== 'fault') this.phase = 'idle';
                this.manualDeadline = undefined;
                this.notify('now');
                return;
            }
            this.notify();
            this.schedule();
        }, Math.max(BLIND_TIMING.minTick, Math.min(BLIND_TIMING.tick, remaining)));
    }

    private async finish(op: Operation): Promise<void> {
        await this.send('stopped', op.id);
        if (this.operation !== op) return;
        if (op.plan.kind === 'reference') {
            if (this.reportedPosition === undefined) {
                this.estimator.reference(op.plan.target, this.now());
                this.confidence = 'calibrated';
            } else {
                // A timer cannot override a hardware report of unknown position.
                this.confidence = this.reportedPosition === op.plan.target ? 'measured' : 'unknown';
            }
        }
        if (isCalibration(op.plan)) this.log.info('[%s] Calibration STOP acknowledged: position=%s%%, confidence=%s',
            this.config.id, Math.round(this.estimator.position(this.now())), this.confidence);
        this.operation = undefined;
        this.phase = 'idle';
        this.target = this.estimator.position(this.now());
        this.notify('now');
        this.schedule();
    }

    private fail(op: Operation, error: unknown): void {
        op.reject(error instanceof Error ? error : new Error(errorMessage(error)));
        if (this.operation !== op) return;
        this.log.warn('[%s] Blind operation failed: %s', this.config.id, errorMessage(error));
        this.operation = undefined;
        this.markFault();
    }

    private markFault(): void {
        // A rejected command does not supersede a bus observation. Apply the
        // same policy to NACK/timeouts and explicit actuator refusals.
        const preserveMotion = this.online && !this.disposed && this.motionObserved && this.estimator.direction !== 'stopped';
        this.uncertainMotion ||= this.estimator.direction !== 'stopped';
        if (!preserveMotion) {
            this.estimator.stop(this.now());
            this.motionObserved = false;
        }
        this.confidence = 'unknown';
        this.target = this.estimator.position(this.now());
        this.phase = 'fault';
        clearTimeout(this.timer);
        this.timer = undefined;
        this.notify('now');
        if (preserveMotion) this.schedule();
    }

    destroy(): void {
        if (this.disposed) return;
        this.uncertainMotion ||= this.estimator.direction !== 'stopped';
        if (this.uncertainMotion) this.confidence = 'unknown';
        this.cancel(new BlindError('offline', 'Blind controller stopped'));
        this.estimator.stop(this.now());
        this.motionObserved = false;
        this.notify('now');
        this.disposed = true;
    }
}
