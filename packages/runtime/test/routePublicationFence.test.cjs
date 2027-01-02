"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_test_1 = require("node:test");
const strict_1 = __importDefault(require("node:assert/strict"));
const RoutePublicationFence_1 = require("../dist/routing/RoutePublicationFence");
const f = () => ({ evidence: 'FIXTURE_ACCEPTED', engine: 'mihomo', mode: 'rule', currentConfirmed: true, sequenceComplete: true, desiredMatchesApplied: true, transitioning: false, operationId: 'op-1', runtimeEpoch: 1, networkEpoch: 1, acceptedSequence: 1, desiredRevision: 1, subscriberId: 'subscriber-1', windowEpoch: 1, contextId: 'context-1', stamp: { instanceId: 'instance-1', generation: 3, configSha256: 'a'.repeat(64), rulesSha256: 'b'.repeat(64), selectorSha256: 'c'.repeat(64), routingRevision: 3, dnsRevision: 3, providerRevision: 3, admissionRevision: 3, selectionRevision: 3 }, app: { platform: 'windows', pid: 77, creationId: 'start-1', admitted: true, unambiguous: true } });
function capture(fence, frame = f(), at = 0, ttl = RoutePublicationFence_1.MAX_ATTEMPT_MS) {
    const r = fence.capture(frame, at, ttl);
    strict_1.default.equal(r.kind, 'CAPTURED');
    if (r.kind !== 'CAPTURED')
        throw Error('capture failed');
    return r.token;
}
function changes(frame, patch) { return { ...frame, ...patch }; }
function stamp(frame, patch) { return { ...frame, stamp: { ...frame.stamp, ...patch } }; }
(0, node_test_1.test)('A1 no accepted frame, HTTP success, wrapper generation, matching config, or running state is insufficient', () => {
    for (const a of [null, {}, { httpStatus: 200, running: true, generation: 3 }, { evidence: 'NATIVE_OBSERVED' }, { ...f(), evidence: 'NATIVE_VERIFIED' }, { ...f(), currentConfirmed: false }, { ...f(), desiredMatchesApplied: false }, { ...f(), transitioning: true }, { ...f(), engine: 'sing-box' }, { ...f(), mode: 'global' }]) {
        strict_1.default.equal(new RoutePublicationFence_1.RoutePublicationFence().capture(a, 0).kind, 'UNKNOWN');
    }
});
(0, node_test_1.test)('A1 valid fixture is explicitly nonnative, only sanitized status and monotonic publication metadata', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence();
    const tok = capture(fence);
    const result = fence.tryPublish(tok, f(), 10, 'FIXTURE_PASS');
    strict_1.default.deepEqual(result, { kind: 'FIXTURE_RESULT', status: 'FIXTURE_ONLY', requestId: 1, cacheRevision: 0, sequence: 2 });
    strict_1.default.equal(fence.tryPublish(tok, f(), 11, 'FIXTURE_PASS').kind, 'SUPPRESSED');
    strict_1.default.equal(JSON.stringify(result).includes('instance'), false);
});
(0, node_test_1.test)('A1 unrecognized result cannot become native OBSERVED', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence();
    const tok = capture(fence);
    strict_1.default.deepEqual(fence.tryPublish(tok, f(), 1, 'OBSERVED'), { kind: 'CLEAR', status: 'UNKNOWN', requestId: 1, cacheRevision: 1, sequence: 2 });
});
(0, node_test_1.test)('A2 mutation clears prior result and late A cannot reappear; same old frame cannot recapture', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence();
    let tok = capture(fence);
    strict_1.default.equal(fence.tryPublish(tok, f(), 1, 'FIXTURE_PASS').kind, 'FIXTURE_RESULT');
    tok = capture(fence, f(), 2);
    strict_1.default.deepEqual(fence.invalidate('beginChange'), { kind: 'CLEAR', status: 'UNKNOWN', requestId: 2, cacheRevision: 1, sequence: 4 });
    strict_1.default.equal(fence.tryPublish(tok, f(), 3, 'FIXTURE_PASS').kind, 'SUPPRESSED');
    strict_1.default.equal(fence.capture(f(), 4).kind, 'UNKNOWN');
    const newer = { ...f(), acceptedSequence: 2, operationId: 'op-2', desiredRevision: 2, stamp: { ...f().stamp, generation: 4 } };
    const fresh = capture(fence, newer, 5);
    const r = fence.tryPublish(fresh, newer, 6, 'FIXTURE_PASS');
    strict_1.default.equal(r.kind, 'FIXTURE_RESULT');
});
(0, node_test_1.test)('A2 capture freezes a primitive binding; mutable object cannot change the prior snapshot', () => {
    const frame = JSON.parse(JSON.stringify(f()));
    const fence = new RoutePublicationFence_1.RoutePublicationFence();
    const t = capture(fence, frame);
    frame.stamp.providerRevision++;
    strict_1.default.equal(fence.tryPublish(t, frame, 10, 'FIXTURE_PASS').kind, 'CLEAR');
});
(0, node_test_1.test)('A3 latest request independent of cache revision; old result/error/cancel cannot perturb newer', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence();
    const a = capture(fence, f(), 1), b = capture(fence, f(), 2);
    strict_1.default.equal(fence.invalidate('cancel', a).kind, 'SUPPRESSED');
    strict_1.default.equal(fence.tryPublish(a, {}, 100000, 'UNKNOWN').kind, 'SUPPRESSED');
    strict_1.default.deepEqual(fence.tryPublish(b, f(), 3, 'FIXTURE_PASS'), { kind: 'FIXTURE_RESULT', status: 'FIXTURE_ONLY', requestId: 2, cacheRevision: 0, sequence: 3 });
    strict_1.default.equal(fence.tryPublish(a, f(), 4, 'FIXTURE_PASS').kind, 'SUPPRESSED');
});
(0, node_test_1.test)('A3 exact token identity, replay, and cross-owner capabilities fail closed', () => {
    const a = new RoutePublicationFence_1.RoutePublicationFence(), b = new RoutePublicationFence_1.RoutePublicationFence();
    const t = capture(a), other = capture(b);
    strict_1.default.equal(a.tryPublish({ ...t }, f(), 1, 'FIXTURE_PASS').kind, 'SUPPRESSED');
    strict_1.default.equal(a.tryPublish(other, f(), 1, 'FIXTURE_PASS').kind, 'SUPPRESSED');
    strict_1.default.equal(a.tryPublish(t, f(), 1, 'FIXTURE_PASS').kind, 'FIXTURE_RESULT');
    strict_1.default.equal(a.tryPublish(t, f(), 2, 'FIXTURE_PASS').kind, 'SUPPRESSED');
});
(0, node_test_1.test)('A3 reopened window replaces old session, cannot roll back epoch or publish late', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence(), old = capture(fence);
    const reopened = { ...f(), windowEpoch: 2, subscriberId: 'subscriber-2' };
    const next = capture(fence, reopened, 1);
    strict_1.default.equal(fence.tryPublish(old, f(), 2, 'FIXTURE_PASS').kind, 'SUPPRESSED');
    strict_1.default.equal(fence.tryPublish(next, reopened, 2, 'FIXTURE_PASS').kind, 'FIXTURE_RESULT');
    strict_1.default.equal(fence.capture(f(), 3).kind, 'UNKNOWN');
});
(0, node_test_1.test)('A3 cancelling exact pending token consumes it; close is permanent', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence(), t = capture(fence);
    strict_1.default.equal(fence.invalidate('cancel', t).kind, 'CLEAR');
    strict_1.default.equal(fence.tryPublish(t, f(), 1, 'FIXTURE_PASS').kind, 'SUPPRESSED');
    strict_1.default.equal(fence.close().kind, 'CLEAR');
    strict_1.default.equal(fence.close().kind, 'SUPPRESSED');
    strict_1.default.equal(fence.capture({ ...f(), acceptedSequence: 2 }, 3).kind, 'SUPPRESSED');
});
for (const [name, mutate] of [
    ['provider', (a) => stamp(a, { providerRevision: 4 })], ['DNS', (a) => stamp(a, { dnsRevision: 4 })],
    ['selector hash', (a) => stamp(a, { selectorSha256: 'd'.repeat(64) })], ['selection', (a) => stamp(a, { selectionRevision: 4 })],
    ['admission', (a) => stamp(a, { admissionRevision: 4 })], ['routing', (a) => stamp(a, { routingRevision: 4 })],
    ['configuration hash', (a) => stamp(a, { configSha256: 'e'.repeat(64) })], ['rules hash', (a) => stamp(a, { rulesSha256: 'f'.repeat(64) })],
    ['network/TUN', (a) => changes(a, { networkEpoch: 2 })], ['runtime', (a) => changes(a, { runtimeEpoch: 2 })], ['instance', (a) => stamp(a, { instanceId: 'instance-2' })],
    ['desired revision', (a) => changes(a, { desiredRevision: 2 })], ['operation', (a) => changes(a, { operationId: 'op-2' })],
    ['sequence gap', (a) => changes(a, { sequenceComplete: false })], ['accepted sequence', (a) => changes(a, { acceptedSequence: 2 })],
    ['window', (a) => changes(a, { windowEpoch: 2 })], ['subscriber', (a) => changes(a, { subscriberId: 'subscriber-2' })], ['context', (a) => changes(a, { contextId: 'context-2' })],
    ['PID reuse', (a) => changes(a, { app: { ...a.app, creationId: 'start-2' } })], ['admission lost', (a) => changes(a, { app: { ...a.app, admitted: false } })],
])
    (0, node_test_1.test)(`A4/A5 changed ${name} without generation increment invalidates pending publication`, () => {
        const fence = new RoutePublicationFence_1.RoutePublicationFence(), t = capture(fence);
        strict_1.default.equal(fence.tryPublish(t, mutate(f()), 1, 'FIXTURE_PASS').kind, 'CLEAR');
        strict_1.default.equal(fence.tryPublish(t, f(), 2, 'FIXTURE_PASS').kind, 'SUPPRESSED');
    });
(0, node_test_1.test)('A4 lifecycle signals permanently retire an owner even if the replacement has the same generation', () => {
    for (const reason of ['instance', 'runtime', 'disconnect']) {
        const fence = new RoutePublicationFence_1.RoutePublicationFence(), t = capture(fence);
        strict_1.default.equal(fence.invalidate(reason).kind, 'CLEAR');
        strict_1.default.equal(fence.tryPublish(t, f(), 1, 'FIXTURE_PASS').kind, 'SUPPRESSED');
        strict_1.default.equal(fence.capture({ ...f(), acceptedSequence: 2 }, 2).kind, 'SUPPRESSED');
    }
});
(0, node_test_1.test)('A4 sequence/revision rollback and same sequence changed runtime are refused', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence();
    capture(fence, { ...f(), acceptedSequence: 3 });
    strict_1.default.equal(fence.capture(f(), 1).kind, 'UNKNOWN');
    strict_1.default.equal(fence.capture({ ...f(), acceptedSequence: 3, networkEpoch: 2 }, 2).kind, 'UNKNOWN');
    strict_1.default.equal(fence.capture({ ...f(), acceptedSequence: 4, stamp: { ...f().stamp, dnsRevision: 2 } }, 3).kind, 'UNKNOWN');
});
(0, node_test_1.test)('A5 Android full uid and correct appId/user, admitted unique and not excluded', () => {
    const android = { platform: 'android', uid: 110321, userId: 1, appId: 10321, admitted: true, unambiguous: true, excluded: false };
    const fence = new RoutePublicationFence_1.RoutePublicationFence(), t = capture(fence, { ...f(), app: android });
    strict_1.default.equal(fence.tryPublish(t, { ...f(), app: { ...android, uid: 210321, userId: 2 } }, 1, 'FIXTURE_PASS').kind, 'CLEAR');
    for (const bad of [{ ...android, appId: 9999 }, { ...android, appId: 20000 }, { ...android, userId: 2 }, { ...android, excluded: true }, { ...android, admitted: false }, { ...android, unambiguous: false }, { ...android, uid: 2 ** 31 }, { ...android, uid: 110321.5 }])
        strict_1.default.equal(new RoutePublicationFence_1.RoutePublicationFence().capture({ ...f(), app: bad }, 0).kind, 'UNKNOWN');
});
(0, node_test_1.test)('A5 missing process creation identity or PID invalid; package name alone is not admission', () => {
    for (const app of [{ platform: 'windows', pid: 77, admitted: true, unambiguous: true }, { ...f().app, pid: 0 }, { ...f().app, pid: 2 ** 32 }, { ...f().app, creationId: '' }, { platform: 'android', package: 'synthetic.test' }])
        strict_1.default.equal(new RoutePublicationFence_1.RoutePublicationFence().capture({ ...f(), app }, 0).kind, 'UNKNOWN');
});
(0, node_test_1.test)('TTL exact boundary expired, malformed clock and TTL rejected, no integer overflow', () => {
    for (const [now, ttl] of [[-1, 1], [0, 0], [0, RoutePublicationFence_1.MAX_ATTEMPT_MS + 1], [Number.MAX_SAFE_INTEGER, 1], [0, 0.5], [NaN, 1]])
        strict_1.default.equal(new RoutePublicationFence_1.RoutePublicationFence().capture(f(), now, ttl).kind, 'UNKNOWN');
    let fence = new RoutePublicationFence_1.RoutePublicationFence(), t = capture(fence, f(), 2, 50);
    strict_1.default.equal(fence.tryPublish(t, f(), 52, 'FIXTURE_PASS').kind, 'CLEAR');
    fence = new RoutePublicationFence_1.RoutePublicationFence();
    t = capture(fence, f(), 2, 50);
    strict_1.default.equal(fence.tryPublish(t, f(), 51, 'FIXTURE_PASS').kind, 'FIXTURE_RESULT');
    fence = new RoutePublicationFence_1.RoutePublicationFence();
    t = capture(fence, f(), 2, 50);
    strict_1.default.equal(fence.tryPublish(t, f(), 1, 'FIXTURE_PASS').kind, 'CLEAR');
});
(0, node_test_1.test)('Malformed primitive snapshot fields, unknown extras and accessors fail closed without evaluation', () => {
    let invoked = false;
    const a = { ...f() };
    Object.defineProperty(a, 'operationId', { get() { invoked = true; return 'op-1'; } });
    for (const bad of [a, { ...f(), surprise: 'bad' }, stamp(f(), { generation: 0.1 }), stamp(f(), { configSha256: 'not-sha' }), stamp(f(), { generation: NaN }), changes(f(), { acceptedSequence: 0 })])
        strict_1.default.equal(new RoutePublicationFence_1.RoutePublicationFence().capture(bad, 0).kind, 'UNKNOWN');
    strict_1.default.equal(invoked, false);
});
(0, node_test_1.test)('Unexpected reentrant proxy closes owner instead of restoring a result', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence(), t = capture(fence);
    const proxy = new Proxy(f(), { getPrototypeOf(target) { fence.invalidate('beginChange'); return Reflect.getPrototypeOf(target); } });
    strict_1.default.equal(fence.tryPublish(t, proxy, 1, 'FIXTURE_PASS').kind, 'CLEAR');
    strict_1.default.equal(fence.capture(f(), 2).kind, 'SUPPRESSED');
});
(0, node_test_1.test)('A2 failed current capture clears old output and demands renewed sequence before recapture', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence();
    const tok = capture(fence);
    strict_1.default.equal(fence.tryPublish(tok, f(), 1, 'FIXTURE_PASS').kind, 'FIXTURE_RESULT');
    strict_1.default.equal(fence.capture({ ...f(), sequenceComplete: false }, 2).kind, 'UNKNOWN');
    strict_1.default.equal(fence.capture(f(), 3).kind, 'UNKNOWN');
    const newer = { ...f(), acceptedSequence: 2 };
    const fresh = capture(fence, newer, 4);
    strict_1.default.equal(fence.tryPublish(fresh, newer, 5, 'FIXTURE_PASS').kind, 'FIXTURE_RESULT');
});
(0, node_test_1.test)('Sol R2 A1 every accepted generation/revision is positive; zero stamp invalid at capture and publication', () => {
    const keys = ['generation', 'routingRevision', 'dnsRevision', 'providerRevision', 'admissionRevision', 'selectionRevision'];
    const allZero = { ...f(), stamp: { ...f().stamp, ...Object.fromEntries(keys.map(k => [k, 0])) } };
    strict_1.default.equal(new RoutePublicationFence_1.RoutePublicationFence().capture(allZero, 0).kind, 'UNKNOWN');
    for (const field of keys) {
        const bad = stamp(f(), { [field]: 0 });
        strict_1.default.equal(new RoutePublicationFence_1.RoutePublicationFence().capture(bad, 0).kind, 'UNKNOWN');
        const fence = new RoutePublicationFence_1.RoutePublicationFence(), t = capture(fence);
        strict_1.default.equal(fence.tryPublish(t, bad, 1, 'FIXTURE_PASS').kind, 'CLEAR');
    }
});
(0, node_test_1.test)('Sol R2 A4 distinct runtime or instance in valid capture permanently retires the owner both directions', () => {
    const changedEpoch = { ...f(), runtimeEpoch: 2 };
    const changedInstance = { ...f(), stamp: { ...f().stamp, instanceId: 'instance-2' } };
    for (const a of [changedEpoch, changedInstance])
        for (const [first, second] of [[f(), a], [a, f()]]) {
            const fence = new RoutePublicationFence_1.RoutePublicationFence();
            capture(fence, first, 1);
            strict_1.default.equal(fence.capture(second, 2).kind, 'UNKNOWN');
            strict_1.default.equal(fence.capture({ ...first, acceptedSequence: 2 }, 3).kind, 'SUPPRESSED');
            strict_1.default.equal(fence.capture({ ...second, acceptedSequence: 2 }, 4).kind, 'SUPPRESSED');
        }
    // Distinct valid owner frame is terminal even with malformed/rollback attempt time.
    const fence = new RoutePublicationFence_1.RoutePublicationFence();
    capture(fence, f(), 1);
    strict_1.default.equal(fence.capture(changedEpoch, 0).kind, 'UNKNOWN');
    strict_1.default.equal(fence.capture(f(), 2).kind, 'SUPPRESSED');
});
(0, node_test_1.test)('Sol R2 valid owner time on a malformed capture still fences a later rollback', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence();
    strict_1.default.equal(fence.capture({}, 100).kind, 'UNKNOWN');
    strict_1.default.equal(fence.capture(f(), 5).kind, 'UNKNOWN');
    const t = capture(fence, f(), 100);
    strict_1.default.equal(fence.tryPublish(t, f(), 101, 'FIXTURE_PASS').kind, 'FIXTURE_RESULT');
});
(0, node_test_1.test)('Sol R2 matching-token malformed or mismatched publication advances valid clock before validation', () => {
    for (const bad of [{}, { ...f(), networkEpoch: 2 }]) {
        const fence = new RoutePublicationFence_1.RoutePublicationFence(), t = capture(fence, f(), 1);
        strict_1.default.equal(fence.tryPublish(t, bad, 100, 'FIXTURE_PASS').kind, 'CLEAR');
        const newer = { ...f(), acceptedSequence: 2 };
        strict_1.default.equal(fence.capture(newer, 5).kind, 'UNKNOWN');
        const next = capture(fence, newer, 100);
        strict_1.default.equal(fence.tryPublish(next, newer, 101, 'FIXTURE_PASS').kind, 'FIXTURE_RESULT');
    }
});
(0, node_test_1.test)('Sol R2 stale and forged tokens cannot advance clock or validate untrusted input', () => {
    const fence = new RoutePublicationFence_1.RoutePublicationFence(), old = capture(fence, f(), 1), latest = capture(fence, f(), 2);
    let touched = false;
    const malformed = new Proxy({}, { getPrototypeOf() { touched = true; throw Error('must not inspect'); } });
    strict_1.default.equal(fence.tryPublish(old, malformed, 10000, 'FIXTURE_PASS').kind, 'SUPPRESSED');
    strict_1.default.equal(fence.tryPublish({ ...latest }, malformed, 20000, 'FIXTURE_PASS').kind, 'SUPPRESSED');
    strict_1.default.equal(touched, false);
    strict_1.default.equal(fence.tryPublish(latest, f(), 3, 'FIXTURE_PASS').kind, 'FIXTURE_RESULT');
});
