// Per-provider Circuit Breaker: CLOSED -> OPEN -> HALF_OPEN -> CLOSED

export class CircuitBreakerRegistry {
  constructor({ failureThreshold = 3, cooldownMs = 30000 } = {}) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.states = new Map();
  }

  _get(provider) {
    if (!this.states.has(provider)) {
      this.states.set(provider, {
        state: 'CLOSED',
        failures: 0,
        openedAt: 0,
        lastError: null,
      });
    }
    return this.states.get(provider);
  }

  canRequest(provider) {
    const entry = this._get(provider);
    if (entry.state === 'CLOSED') return true;
    if (entry.state === 'OPEN') {
      if (Date.now() - entry.openedAt >= this.cooldownMs) {
        entry.state = 'HALF_OPEN';
        return true;
      }
      return false;
    }
    // HALF_OPEN allows probe request
    return true;
  }

  recordSuccess(provider) {
    const entry = this._get(provider);
    entry.state = 'CLOSED';
    entry.failures = 0;
    entry.openedAt = 0;
    entry.lastError = null;
  }

  recordFailure(provider, errorMsg) {
    const entry = this._get(provider);
    entry.failures += 1;
    entry.lastError = errorMsg;
    if (entry.state === 'HALF_OPEN' || entry.failures >= this.failureThreshold) {
      entry.state = 'OPEN';
      entry.openedAt = Date.now();
    }
  }

  snapshot() {
    const out = {};
    for (const [k, v] of this.states.entries()) {
      out[k] = { ...v };
    }
    return out;
  }
}

export const circuitBreakers = new CircuitBreakerRegistry();
