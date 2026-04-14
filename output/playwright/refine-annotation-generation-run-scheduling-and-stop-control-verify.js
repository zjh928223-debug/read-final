const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..', '..');

async function main() {
    const budgetScenario = await runBudgetScenario();
    assert.equal(budgetScenario.result.requestCount, 10);
    assert.equal(budgetScenario.requestEvents.length, 10);
    assert.equal(budgetScenario.result.finalRunReason, 'budget_exhausted');
    assert.equal(budgetScenario.result.state, 'incomplete');
    assert(budgetScenario.requestStartDiffs.every((diff) => diff >= 5000));

    const noRetryScenario = await runNoRetryScenario();
    assert.equal(noRetryScenario.result.requestCount, 3);
    assert.equal(noRetryScenario.requestEvents.length, 3);
    assert.equal(noRetryScenario.blockFailedEvents.length, 1);
    assert.equal(noRetryScenario.blockFailedEvents[0].blockId, 'block-0000');
    assert.equal(noRetryScenario.result.state, 'incomplete');
    assert.equal(noRetryScenario.result.finalRunReason, 'remaining_targets');

    const stopScenario = await runStopScenario();
    assert.equal(stopScenario.stopResponse.accepted, true);
    assert.equal(stopScenario.result.state, 'stopped');
    assert.equal(stopScenario.result.finalRunReason, 'stopped');
    assert.equal(stopScenario.result.requestAborted, true);
    assert.equal(stopScenario.requestEvents.length, 1);

    const incrementalScenario = await runIncrementalScenario();
    assert.equal(incrementalScenario.first.result.requestCount, 10);
    assert.equal(incrementalScenario.first.result.finalRunReason, 'budget_exhausted');
    assert.equal(incrementalScenario.second.result.requestCount, 2);
    assert.equal(incrementalScenario.second.requestEvents.length, 2);
    assert(incrementalScenario.second.requestStartDiffs.every((diff) => diff >= 5000));

    const appMessageChecks = runAppMessageChecks();

    console.log(JSON.stringify({
        budgetScenario: summarizeScenario(budgetScenario),
        noRetryScenario: summarizeScenario(noRetryScenario),
        stopScenario: summarizeScenario(stopScenario),
        incrementalScenario: {
            first: summarizeScenario(incrementalScenario.first),
            second: summarizeScenario(incrementalScenario.second)
        },
        appMessageChecks
    }, null, 2));
}

async function runBudgetScenario() {
    const sandbox = createSandbox({
        targetCount: 12,
        sequence: Array.from({ length: 10 }, (_, index) => ({ type: 'success', targetId: `t-${index}` }))
    });
    loadRuntime(sandbox);
    const result = await sandbox.window.AnnotationGenerationController.startFullArticle(buildControllerContext(12), {});
    return collectScenario(sandbox, result);
}

async function runNoRetryScenario() {
    const sandbox = createSandbox({
        targetCount: 3,
        sequence: [
            { type: '503' },
            { type: 'success', targetId: 't-1' },
            { type: 'success', targetId: 't-2' }
        ]
    });
    loadRuntime(sandbox);
    const result = await sandbox.window.AnnotationGenerationController.startFullArticle(buildControllerContext(3), {});
    return collectScenario(sandbox, result);
}

async function runStopScenario() {
    const sandbox = createSandbox({
        targetCount: 3,
        sequence: [{ type: 'pending-abort' }]
    });
    loadRuntime(sandbox);
    const promise = sandbox.window.AnnotationGenerationController.startFullArticle(buildControllerContext(3), {});
    for (let attempt = 0; attempt < 5; attempt++) {
        await Promise.resolve();
        if (sandbox.window.AnnotationGenerationController.getActiveRunInfo()) break;
    }
    const stopResponse = sandbox.window.AnnotationGenerationController.requestStop();
    const result = await promise;
    return {
        ...collectScenario(sandbox, result),
        stopResponse
    };
}

async function runIncrementalScenario() {
    const sandbox = createSandbox({
        targetCount: 12,
        sequence: [
            ...Array.from({ length: 10 }, (_, index) => ({ type: 'success', targetId: `t-${index}` })),
            { type: 'success', targetId: 't-10' },
            { type: 'success', targetId: 't-11' }
        ]
    });
    loadRuntime(sandbox);
    const firstResult = await sandbox.window.AnnotationGenerationController.startFullArticle(buildControllerContext(12), {});
    const first = collectScenario(sandbox, firstResult);
    const secondResult = await sandbox.window.AnnotationGenerationController.startFullArticle(buildControllerContext(12), {});
    const second = collectScenario(sandbox, secondResult, first.events.length);
    return { first, second };
}

function summarizeScenario(scenario) {
    return {
        state: scenario.result.state,
        finalRunReason: scenario.result.finalRunReason,
        requestCount: scenario.result.requestCount,
        requestBudget: scenario.result.requestBudget,
        missingTargetsCount: scenario.result.missingTargetsCount,
        requestStartDiffs: scenario.requestStartDiffs,
        requestEvents: scenario.requestEvents.map((event) => ({
            blockId: event.blockId,
            requestCount: event.requestCount,
            requestStartedAt: event.requestStartedAt,
            nextAllowedStartAt: event.nextAllowedStartAt
        })),
        blockFailedEvents: scenario.blockFailedEvents.map((event) => ({
            blockId: event.blockId,
            failureType: event.failureType,
            httpStatus: event.httpStatus,
            requestAborted: event.requestAborted
        }))
    };
}

function collectScenario(sandbox, result, eventOffset = 0) {
    const scope = buildScope();
    const events = sandbox.window.AnnotationGenerationDiagnosticsRecords.getScopeEvents(scope).slice(eventOffset);
    const requestEvents = events.filter((event) => event.event === 'controller.provider_request');
    const blockFailedEvents = events.filter((event) => event.event === 'controller.block_failed');
    return {
        result,
        events,
        requestEvents,
        blockFailedEvents,
        requestStartDiffs: buildRequestStartDiffs(requestEvents)
    };
}

function buildRequestStartDiffs(events) {
    const starts = events
        .map((event) => event.requestStartedAt)
        .filter(Boolean)
        .map((value) => Date.parse(value));
    const diffs = [];
    for (let index = 1; index < starts.length; index++) diffs.push(starts[index] - starts[index - 1]);
    return diffs;
}

function runAppMessageChecks() {
    const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
    const labelMatch = source.match(/function buildAnnotationFailureLabel\(failureType\) \{[\s\S]*?\n    \}/);
    const messageMatch = source.match(/function buildAnnotationEntryResultMessage\(result\) \{[\s\S]*?\n    \}/);
    assert(labelMatch, 'missing buildAnnotationFailureLabel');
    assert(messageMatch, 'missing buildAnnotationEntryResultMessage');
    const sandbox = { result: null, output: '', console };
    vm.createContext(sandbox);
    vm.runInContext(`${labelMatch[0]}\n${messageMatch[0]}\noutput = buildAnnotationEntryResultMessage(result);`, sandbox);
    const samples = [
        { state: 'stopped', requestAborted: true, message: '' },
        { state: 'incomplete', finalRunReason: 'budget_exhausted', message: '' },
        { state: 'failed', failureType: 'provider_server', failureMessage: 'Annotation API temporarily unavailable (503).' }
    ];
    return samples.map((result) => {
        sandbox.result = result;
        vm.runInContext('output = buildAnnotationEntryResultMessage(result);', sandbox);
        return { input: result, message: sandbox.output };
    });
}

function createSandbox(options = {}) {
    const localStore = new Map();
    let nowMs = Date.parse('2026-04-14T00:00:00.000Z');
    let timeoutId = 0;
    const pendingTimeouts = new Map();

    class FakeDate extends Date {
        constructor(...args) {
            if (!args.length) {
                super(nowMs);
                return;
            }
            super(...args);
        }
        static now() {
            return nowMs;
        }
    }

    const localStorage = {
        getItem(key) {
            return localStore.has(key) ? localStore.get(key) : null;
        },
        setItem(key, value) {
            localStore.set(String(key), String(value));
        },
        removeItem(key) {
            localStore.delete(String(key));
        },
        key(index) {
            return Array.from(localStore.keys())[index] || null;
        },
        get length() {
            return localStore.size;
        }
    };

    const sandbox = {
        console,
        Math,
        JSON,
        Map,
        Set,
        Number,
        String,
        Boolean,
        Array,
        Promise,
        Error,
        TypeError,
        Response,
        AbortController,
        Date: FakeDate,
        localStorage,
        window: null,
        globalThis: null,
        setTimeout(callback, ms = 0) {
            timeoutId += 1;
            const delayMs = Math.max(0, Number(ms) || 0);
            if (delayMs <= 5000) {
                nowMs += delayMs;
                callback();
                return timeoutId;
            }
            pendingTimeouts.set(timeoutId, { callback, delayMs });
            return timeoutId;
        },
        clearTimeout(id) {
            pendingTimeouts.delete(id);
        },
        __ANNOTATION_API_CONFIG__: {
            mode: 'real',
            provider: 'gemini',
            apiKey: 'test-key',
            model: 'gemini-test',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta'
        }
    };

    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.__scenarioOptions = options;
    sandbox.fetch = buildFetch(sandbox);
    return vm.createContext(sandbox);
}

function buildFetch(sandbox) {
    const steps = Array.isArray(sandbox.__scenarioOptions.sequence)
        ? sandbox.__scenarioOptions.sequence.slice()
        : [];
    return async function fetch(_url, options = {}) {
        const step = steps.shift() || { type: 'success' };
        if (step.type === 'network') {
            throw new TypeError('Failed to fetch');
        }
        if (step.type === '503') {
            return new Response(JSON.stringify({ error: { code: '503', message: 'Service Unavailable' } }), {
                status: 503,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        if (step.type === '400') {
            return new Response(JSON.stringify({ error: { code: '400', message: 'Bad Request' } }), {
                status: 400,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        if (step.type === 'pending-abort') {
            return new Promise((resolve, reject) => {
                const signal = options && options.signal;
                if (!signal) {
                    resolve(new Response(JSON.stringify(buildSuccessPayload('t-0')), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' }
                    }));
                    return;
                }
                if (signal.aborted) {
                    const error = new Error('Aborted');
                    error.name = 'AbortError';
                    reject(error);
                    return;
                }
                signal.addEventListener('abort', () => {
                    const error = new Error('Aborted');
                    error.name = 'AbortError';
                    reject(error);
                }, { once: true });
            });
        }
        return new Response(JSON.stringify(buildSuccessPayload(step.targetId || 't-0')), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
        });
    };
}

function buildSuccessPayload(targetId) {
    const normalizedId = String(targetId || 't-0');
    return {
        candidates: [{
            content: {
                parts: [{
                    text: JSON.stringify({
                        items: [{
                            id: `item-${normalizedId}`,
                            targetId: normalizedId,
                            boundary: `word-${normalizedId}`,
                            markedText: `word-${normalizedId}`,
                            meaning: `meaning-${normalizedId}`,
                            memoryHint: `hint-${normalizedId}`,
                            occurrenceKey: `occ-${normalizedId}`,
                            occurrenceGlobalStart: 1,
                            occurrenceGlobalEnd: 1
                        }]
                    })
                }]
            }
        }]
    };
}

function loadRuntime(sandbox) {
    loadScripts(sandbox, [
        'annotation-generation-diagnostics-records.js',
        'annotation-generation-diagnostics.js',
        'annotation-api-client.js',
        'annotation-generation-storage.js'
    ]);
    installControllerStubs(sandbox);
    loadScripts(sandbox, ['annotation-generation-controller.js']);
}

function loadScripts(sandbox, files) {
    files.forEach((file) => {
        const code = fs.readFileSync(path.join(root, file), 'utf8');
        vm.runInContext(code, sandbox, { filename: file });
    });
}

function installControllerStubs(sandbox) {
    sandbox.window.AnnotationGenerationDiff = {
        diffContextAgainstBundle(_context, bundle) {
            const allTargets = buildTargets(sandbox.__scenarioOptions.targetCount || 1);
            const existing = Array.isArray(bundle && bundle.items) ? bundle.items : [];
            const generatedKeys = new Set(existing.map((item) => String(item.occurrenceKey || '')).filter(Boolean));
            const missingTargets = allTargets.filter((target) => !generatedKeys.has(target.occurrenceKey));
            return {
                allTargetsCount: allTargets.length,
                generatedTargetsCount: allTargets.length - missingTargets.length,
                missingTargets,
                missingTargetKeys: missingTargets.map((target) => target.occurrenceKey)
            };
        }
    };
    sandbox.window.AnnotationBlockPlanner = {
        planFromContext(_context, options = {}) {
            const targetFilter = new Set(Array.isArray(options.targetFilterKeys) ? options.targetFilterKeys : []);
            const targets = buildTargets(sandbox.__scenarioOptions.targetCount || 1)
                .filter((target) => !targetFilter.size || targetFilter.has(target.occurrenceKey));
            return {
                blocks: targets.map((target, index) => ({
                    id: `block-${String(index).padStart(4, '0')}`,
                    text: `Sentence for ${target.markedText}.`,
                    targets: [target]
                }))
            };
        }
    };
    sandbox.window.AnnotationPromptBuilder = {
        buildPromptPayload(block) {
            return {
                blockId: block.id,
                prompt: block.text,
                targets: Array.isArray(block.targets) ? block.targets : []
            };
        }
    };
}

function buildControllerContext(targetCount) {
    return {
        audioKey: buildScope().audioKey,
        documentId: buildScope().documentId,
        sourceMode: 'transcript',
        totalBlocks: targetCount,
        stats: { marks: targetCount }
    };
}

function buildScope() {
    return {
        audioKey: 'default-audio',
        documentId: 'doc-1'
    };
}

function buildTargets(count) {
    return Array.from({ length: count }, (_, index) => ({
        id: `t-${index}`,
        blockId: `block-${String(index).padStart(4, '0')}`,
        markedText: `word-${index}`,
        boundaryHint: `word-${index}`,
        occurrenceKey: `occ-t-${index}`,
        occurrenceGlobalStart: index + 1,
        occurrenceGlobalEnd: index + 1
    }));
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
