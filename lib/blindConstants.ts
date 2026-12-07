/** Runtime timings shared by the blind controller. All durations are milliseconds unless named Seconds. */
export const BLIND_TIMING = {
    maxTravelSeconds: 3600,
    cacheMaxAge: 86_400_000,
    commandMaxAge: 5000,
    echoWindow: 1000,
    travelMargin: 1000,
    identifyDuration: 1000,
    postStopGrace: 150,
    maxPostStopGrace: 1000,
    tick: 250,
    minTick: 10,
} as const;
