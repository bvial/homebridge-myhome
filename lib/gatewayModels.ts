// Model codes from *#13**15## (DIM 15 = Device Type). Codes 2–13 are listed in WHO 13 p.6-7;
// 200 = F454 is observed on real gateways, not documented.
const MODEL_NAMES: Record<number, string> = {
    2: 'MHServer', 4: 'MH200', 6: 'F452', 7: 'F452V',
    11: 'MHServer2', 13: 'H4684', 200: 'F454',
};

/** Empirical session limits: OpenWebNet documents no maximum number of command sessions. */
export function recommendedConcurrency(model: string | null): number {
    if (model === null) return 2;
    const code = parseInt(model, 10);
    if (isNaN(code)) return 2;
    if (code === 200) return 4;              // F454
    if (code === 6 || code === 7) return 3;  // F452, F452V
    if (code === 4) return 3;                // MH200
    return 2;                                // MHServer, MHServer2, H4684, unknown
}

export function modelLabel(code: string | null): string {
    if (code === null) return 'unknown';
    const n = parseInt(code, 10);
    const name = MODEL_NAMES[n];
    return name ? `${name} (code ${code})` : `unknown (code ${code})`;
}
