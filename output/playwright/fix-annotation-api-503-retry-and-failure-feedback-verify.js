const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..', '..');

async function main() {
    const providerServer = await runControllerScenario([
        { type: '503' },
        { type: '503' },
        { type: 'success' }
    ]);
    assert.equal(providerServer.result.state, 'complete');
    assert.equal(providerServer.run.summary.status, 'complete');
    assert.equal(providerServer.blockFailedEvents.length, 2);
    assert(providerServer.blockFailedEvents.every((event) => event.retryScheduled === true));
    assert.equal(providerServer.blockFailedEvents[0].backoffMs, 500);
    assert.equal(providerServer.blockFailedEvents[1].backoffMs, 1500);
    assert.equal(providerServer.providerResultEvents.length, 1);
    assert.equal(providerServer.providerResultEvents[0].attempt, 3);
    assert.equal(providerServer.run.summary.retrySummary.retriesUsed, 2);

    const network = await runControllerScenario([
        { type: 'network' },
        { type: 'success' }
    ]);
    assert.equal(network.result.state, 'complete');
    assert.equal(network.blockFailedEvents.length, 1);
    assert.equal(network.blockFailedEvents[0].failureType, 'network');
    assert.equal(network.blockFailedEvents[0].retryScheduled, true);
    assert.equal(network.blockFailedEvents[0].backoffMs, 500);

    const requestInvalid = await runControllerScenario([
        { type: '400' }
    ]);
    assert.equal(requestInvalid.result.state, 'failed');
    assert.equal(requestInvalid.blockFailedEvents.length, 1);
    assert.equal(requestInvalid.blockFailedEvents[0].failureType, 'request_invalid');
    assert.equal(requestInvalid.blockFailedEvents[0].retryScheduled, false);
    assert.equal(requestInvalid.blockFailedEvents[0].finalAttempt, true);
    assert.equal(requestInvalid.run.summary.failureType, 'request_invalid');
    assert.equal(requestInvalid.run.summary.finalRunState, 'failed');
    assert.equal(requestInvalid.run.summary.retrySummary.retriesUsed, 0);

    const appMessageChecks = runAppMessageChecks();

    console.log(JSON.stringify({
        providerServer: summarizeScenario(providerServer),
        network: summarizeScenario(network),
        requestInvalid: summarizeScenario(requestInvalid),
        appMessageChecks
    }, null, 2));
}

async function runControllerScenario(sequence) {
    const sandbox = createSandbox(sequence);
    loadScripts(sandbox, [
        'annotation-generation-diagnostics-records.js',
        'annotation-generation-diagnostics.js',
        'annotation-api-client.js',
        'annotation-generation-storage.js'
    ]);
    installControllerStubs(sandbox);
    loadScripts(sandbox, ['annotation-generation-controller.js']);

    const result = await sandbox.window.AnnotationGenerationController.startFullArticle(buildControllerContext(), {});
    const scope = { audioKey: 'default-audio', documentId: 'doc-1' };
    const run = sandbox.window.AnnotationGenerationDiagnosticsRecords.getLatestRun(scope);
    const events = sandbox.window.AnnotationGenerationDiagnosticsRecords.getScopeEvents(scope);

    return {
        result,
        run,
        events,
        blockFailedEvents: events.filter((event) => event.event === 'controller.block_failed'),
        providerResultEvents: events.filter((event) => event.event === 'controller.provider_result'),
        retryScheduledEvents: events.filter((event) => event.event === 'controller.block_retry_scheduled')
    };
}

function summarizeScenario(scenario) {
    return {
        state: scenario.result.state,
        failureType: scenario.result.failureType || '',
        runSummary: scenario.run.summary,
        blockFailedEvents: scenario.blockFailedEvents.map((event) => ({
            attempt: event.attempt,
            maxAttempts: event.maxAttempts,
            failureType: event.failureType,
            retryScheduled: event.retryScheduled,
            backoffMs: event.backoffMs,
            finalAttempt: event.finalAttempt,
            finalBlockOutcome: event.finalBlockOutcome
        })),
        providerResultEvents: scenario.providerResultEvents.map((event) => ({
            attempt: event.attempt,
            returnedCount: event.returnedCount,
            normalizedCount: event.normalizedCount,
            finalAttempt: event.finalAttempt,
            finalBlockOutcome: event.finalBlockOutcome
        })),
        retryScheduledEvents: scenario.retryScheduledEvents.map((event) => ({
            attempt: event.attempt,
            nextAttempt: event.nextAttempt,
            backoffMs: event.backoffMs
        }))
    };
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
        { state: 'failed', failureType: 'provider_server', failureMessage: 'Annotation API temporarily unavailable (503).' },
        { state: 'failed', failureType: 'request_invalid', failureMessage: 'Annotation API request invalid (400).' },
        { state: 'failed', failureType: 'network', failureMessage: 'Network error while contacting Annotation API.' }
    ];

    return samples.map((result) => {
        sandbox.result = result;
        vm.runInContext('output = buildAnnotationEntryResultMessage(result);', sandbox);
        return {
            failureType: result.failureType,
            message: sandbox.output
        };
    });
}

function createSandbox(sequence) {
    const localStore = new Map();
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
        setTimeout,
        clearTimeout,
        Date,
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
        Response,
        AbortController,
        localStorage,
        fetch: buildFetch(sequence),
        window: null,
        globalThis: null,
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
    return vm.createContext(sandbox);
}

function buildFetch(sequence) {
    const steps = Array.isArray(sequence) ? sequence.slice() : [{ type: 'success' }];
    return async () => {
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
        return new Response(JSON.stringify({
            candidates: [{
                content: {
                    parts: [{
                        text: JSON.stringify({
                            items: [{
                                targetId: '1',
                                boundary: 'immense',
                                meaning: 'Very large.',
                                memoryHint: 'Link immense with size.',
                                occurrenceKey: 'immense::1',
                                occurrenceGlobalStart: 1,
                                occurrenceGlobalEnd: 1
                            }]
                        })
                    }]
                }
            }]
        }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
        });
    };
}

function loadScripts(sandbox, files) {
    files.forEach((file) => {
        const code = fs.readFileSync(path.join(root, file), 'utf8');
        vm.runInContext(code, sandbox, { filename: file });
    });
}

function installControllerStubs(sandbox) {
    sandbox.window.AnnotationGenerationDiff = {
        diffContextAgainstBundle(context, bundle) {
            const items = Array.isArray(bundle && bundle.items) ? bundle.items : [];
            const generatedSet = new Set(items.map((item) => String(item.occurrenceKey || '')).filter(Boolean));
            const currentTargets = buildTargets();
            const missingTargets = currentTargets.filter((target) => !generatedSet.has(target.occurrenceKey));
            return {
                allTargetsCount: currentTargets.length,
                generatedTargetsCount: currentTargets.length - missingTargets.length,
                missingTargets,
                missingTargetKeys: missingTargets.map((target) => target.occurrenceKey)
            };
        }
    };
    sandbox.window.AnnotationBlockPlanner = {
        planFromContext() {
            return {
                blocks: [{
                    id: 'block-0000',
                    text: 'An immense task.',
                    targets: buildTargets()
                }]
            };
        }
    };
    sandbox.window.AnnotationPromptBuilder = {
        buildPromptPayload(block) {
            return {
                blockId: block.id,
                prompt: block.text,
                targets: block.targets
            };
        }
    };
}

function buildControllerContext() {
    return {
        audioKey: 'default-audio',
        documentId: 'doc-1',
        sourceMode: 'transcript',
        totalBlocks: 1,
        stats: { marks: 1 }
    };
}

function buildTargets() {
    return [{
        id: '1',
        blockId: 'block-0000',
        markedText: 'immense',
        occurrenceKey: 'immense::1',
        occurrenceGlobalStart: 1,
        occurrenceGlobalEnd: 1
    }];
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
