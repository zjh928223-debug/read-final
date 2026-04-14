const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..', '..');

async function main() {
    const failureResults = [];
    for (const scenario of [
        { mode: 'network', expected: 'network' },
        { mode: '429', expected: 'rate_limited' },
        { mode: '500', expected: 'provider_server' },
        { mode: 'parse_failure', expected: 'parse_failure' },
        { mode: 'normalized_empty', expected: 'normalized_empty' }
    ]) {
        const sandbox = createSandbox(scenario.mode);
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
        const latestRun = sandbox.window.AnnotationGenerationDiagnosticsRecords.getLatestRun(scope);
        const events = sandbox.window.AnnotationGenerationDiagnosticsRecords.getScopeEvents(scope);

        assert(latestRun, `missing latest run for ${scenario.mode}`);
        if (scenario.mode === 'normalized_empty') {
            const providerResult = findLast(events, 'controller.provider_result');
            assert(providerResult, 'missing provider_result diagnostics');
            assert.equal(providerResult.failureType, 'normalized_empty');
            assert.equal(result.state, 'incomplete');
            assert.equal(latestRun.summary.status, 'incomplete');
            assert.equal(latestRun.summary.missingTargetsCount > 0, true);
            failureResults.push({
                mode: scenario.mode,
                status: latestRun.summary.status,
                failureType: providerResult.failureType,
                missingTargetsCount: latestRun.summary.missingTargetsCount
            });
            continue;
        }

        const blockFailed = findLast(events, 'controller.block_failed');
        assert(blockFailed, `missing controller.block_failed for ${scenario.mode}`);
        assert.equal(blockFailed.failureType, scenario.expected);
        assert.equal(latestRun.summary.failureType, scenario.expected);
        failureResults.push({
            mode: scenario.mode,
            status: latestRun.summary.status,
            failureType: latestRun.summary.failureType,
            httpStatus: blockFailed.httpStatus || 0
        });
    }

    const runtimeSandbox = createSandbox('none');
    loadScripts(runtimeSandbox, [
        'annotation-generation-diagnostics-records.js',
        'annotation-generation-diagnostics.js',
        'annotation-generation-storage.js',
        'annotation-generated-result-store.js',
        'annotation-click-resolver.js'
    ]);
    const runtimeScope = { audioKey: 'default-audio', documentId: 'doc-1' };
    const runtimeBundle = {
        schemaVersion: 1,
        audioKey: runtimeScope.audioKey,
        documentId: runtimeScope.documentId,
        items: [
            {
                id: 'empty-item-1',
                targetId: '1',
                blockId: 'seg-0',
                markedText: 'immense',
                boundary: 'immense',
                type: 'word',
                meaning: '',
                memoryHint: '',
                provider: 'gemini',
                source: 'gemini',
                occurrenceKey: 'immense::1',
                occurrenceGlobalStart: 1,
                occurrenceGlobalEnd: 1
            }
        ]
    };

    await runtimeSandbox.window.AnnotationGenerationStorage.saveBundle(runtimeScope, runtimeBundle, {
        state: 'complete',
        totalBlocks: 1,
        completedBlocks: 1,
        failedBlocks: 0
    }, { runId: 'manual-empty-content' });
    const loaded = await runtimeSandbox.window.AnnotationGenerationStorage.loadBundle(runtimeScope, {
        runId: 'manual-empty-content'
    });
    const indexResult = runtimeSandbox.window.AnnotationGeneratedResultStore.indexBundle(loaded.generated, runtimeScope);
    const hit = runtimeSandbox.window.AnnotationClickResolver.resolveClick({
        span: {
            textContent: 'immense'
        },
        wordIndex: 1,
        words: [
            { word: 'An', annotationOccurrenceKey: 'an::0' },
            { word: 'immense', annotationOccurrenceKey: 'immense::1' }
        ],
        generatedStore: runtimeSandbox.window.AnnotationGeneratedResultStore
    });

    assert(loaded.runtimeArtifacts, 'missing runtimeArtifacts');
    assert.equal(loaded.runtimeArtifacts.fullExportExists, false);
    assert.equal(loaded.runtimeArtifacts.fullExportRuntimeRequired, false);
    assert.equal(indexResult.itemCount, 1);
    assert(hit, 'expected click resolver hit');
    assert.equal(hit.meaning, '');
    assert.equal(hit.memoryHint, '');

    console.log(JSON.stringify({
        failureResults,
        emptyContent: {
            generatedItemCount: loaded.generated.items.length,
            indexedItemCount: indexResult.itemCount,
            clickHit: !!hit,
            bubbleContentEmpty: !String(hit.meaning || '').trim() && !String(hit.memoryHint || '').trim(),
            fullExportExists: loaded.runtimeArtifacts.fullExportExists,
            fullExportRuntimeRequired: loaded.runtimeArtifacts.fullExportRuntimeRequired,
            runtimeGeneratedTarget: loaded.runtimeArtifacts.generatedTarget
        }
    }, null, 2));
}

function createSandbox(mode) {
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
        fetch: buildFetch(mode),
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

function buildFetch(mode) {
    return async () => {
        if (mode === 'network') {
            throw new TypeError('Simulated network failure');
        }
        if (mode === '429') {
            return new Response(JSON.stringify({ error: { code: 'RATE_LIMIT', message: 'Too many requests' } }), {
                status: 429,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        if (mode === '500') {
            return new Response(JSON.stringify({ error: { code: 'INTERNAL', message: 'Provider exploded' } }), {
                status: 500,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        if (mode === 'parse_failure') {
            return new Response(JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'not-json' }] } }]
            }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        if (mode === 'normalized_empty') {
            return new Response(JSON.stringify({
                candidates: [{
                    content: {
                        parts: [{
                            text: JSON.stringify({
                                items: [{
                                    targetId: '1',
                                    boundary: 'immense',
                                    meaning: '',
                                    memoryHint: ''
                                }]
                            })
                        }]
                    }
                }]
            }), {
                status: 200,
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
        planFromContext(context) {
            return {
                blocks: [{
                    id: 'seg-0',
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
        blockId: 'seg-0',
        markedText: 'immense',
        occurrenceKey: 'immense::1',
        occurrenceGlobalStart: 1,
        occurrenceGlobalEnd: 1
    }];
}

function findLast(events, eventName) {
    const list = Array.isArray(events) ? events : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
        if (list[index] && list[index].event === eventName) return list[index];
    }
    return null;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
