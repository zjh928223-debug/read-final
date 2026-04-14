const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.resolve(__dirname, '..', '..');

function loadScript(filename) {
    const source = fs.readFileSync(path.join(root, filename), 'utf8');
    vm.runInThisContext(source, { filename });
}

global.window = global;

loadScript('annotation-generation-diagnostics.js');
loadScript('annotation-target-source.js');
loadScript('annotation-generation-diff.js');
loadScript('annotation-block-planner.js');
loadScript('annotation-generation-entry-ui.js');

const savedBundles = new Map();
let providerRequestCount = 0;

global.AnnotationGenerationStorage = {
    async loadBundle(scope) {
        const key = scopeKey(scope);
        const generated = savedBundles.get(key) || null;
        return {
            generated,
            status: generated && generated.status ? generated.status : {}
        };
    },
    async saveBundle(scope, generated) {
        const key = scopeKey(scope);
        savedBundles.set(key, JSON.parse(JSON.stringify(generated)));
        return { generated, status: generated.status || {} };
    }
};

global.AnnotationPromptBuilder = {
    buildPromptPayload(block) {
        const targets = Array.isArray(block && block.targets) ? block.targets : [];
        return {
            skipped: !targets.length,
            blockId: String(block && block.id || ''),
            targets
        };
    }
};

global.AnnotationApiClient = {
    async generateAnnotations(promptPayload) {
        providerRequestCount += 1;
        const targets = Array.isArray(promptPayload && promptPayload.targets) ? promptPayload.targets : [];
        const effectiveTargets = providerRequestCount === 1 ? targets.slice(0, 1) : targets;
        return {
            provider: 'mock',
            items: effectiveTargets.map((target, index) => ({
                id: `${promptPayload.blockId}-item-${index}`,
                targetId: target.id,
                blockId: promptPayload.blockId,
                markedText: target.markedText,
                boundary: target.boundaryHint || target.markedText,
                type: 'word',
                meaning: `释义 ${target.markedText}`,
                memoryHint: `记忆 ${target.markedText}`,
                occurrenceKey: target.occurrenceKey,
                occurrenceGlobalStart: target.occurrenceGlobalStart,
                occurrenceGlobalEnd: target.occurrenceGlobalEnd
            }))
        };
    }
};

global.AnnotationApiConfig = {
    read() {
        return {
            state: 'ready',
            config: {
                provider: 'gemini',
                apiKey: 'test'
            }
        };
    }
};

loadScript('annotation-generation-controller.js');

async function main() {
    global.AnnotationGenerationDiagnostics.clearEvents();

    const context = buildContext([
        'We study **alpha** every day.',
        'We also review **beta** together.'
    ]);

    const first = await global.AnnotationGenerationController.startFullArticle(context, {});
    assert.equal(first.state, 'incomplete', '首轮少产出时不应再误判 complete');
    assert.equal(first.requestedTargetCount, 2, '首轮应请求两个 target');
    assert.equal(first.returnedCount, 1, '首轮 provider 应少返回一项');
    assert.equal(first.normalizedCount, 1, '首轮有效产出应只有一项');
    assert.equal(first.generatedTargetsCount, 1, '首轮 bundle 里应只有一项 generated target');
    assert.equal(first.missingTargetsCount, 1, '首轮结束后仍应剩余一项 missing');

    const firstCompleteEvent = findLast(global.AnnotationGenerationDiagnostics.getEvents(), 'controller.complete');
    assert(firstCompleteEvent, '应记录 controller.complete diagnostics');
    assert.equal(firstCompleteEvent.state, 'incomplete');
    assert.equal(firstCompleteEvent.requestedTargetCount, 2);
    assert.equal(firstCompleteEvent.returnedCount, 1);
    assert.equal(firstCompleteEvent.normalizedCount, 1);
    assert.equal(firstCompleteEvent.generatedTargetsCount, 1);
    assert.equal(firstCompleteEvent.missingTargetsCount, 1);

    const normalizedIncomplete = global.AnnotationGenerationEntryUI.normalizeStatus({ state: 'incomplete' });
    assert.equal(normalizedIncomplete.state, 'incomplete', 'entry UI 应接受新的 incomplete 状态');

    global.AnnotationGenerationDiagnostics.clearEvents();
    const second = await global.AnnotationGenerationController.startFullArticle(context, {});
    assert.equal(providerRequestCount, 2, '二次补生成应只再发一次 request');
    assert.equal(second.state, 'complete', '补齐后应回到真正 complete');
    assert.equal(second.requestedTargetCount, 1, '二次补生成只应请求剩余 missing target');
    assert.equal(second.missingTargetsCount, 0, '补齐后 missingTargetsCount 应归零');
    assert.equal(second.generatedTargetsCount, 2, '补齐后 generatedTargetsCount 应覆盖全部 target');

    const secondCompleteEvent = findLast(global.AnnotationGenerationDiagnostics.getEvents(), 'controller.complete');
    assert(secondCompleteEvent, '补齐后也应记录 controller.complete diagnostics');
    assert.equal(secondCompleteEvent.state, 'complete');
    assert.equal(secondCompleteEvent.requestedTargetCount, 1);
    assert.equal(secondCompleteEvent.missingTargetsCount, 0);

    console.log('fix annotation generation partial complete state verify: ok');
}

function buildContext(sentences) {
    const blocks = [];
    let globalIndex = 0;

    sentences.forEach((sentence, sentenceIndex) => {
        const plain = sentence.replace(/\*\*/g, '');
        const tokens = plain.match(/[A-Za-z']+/g) || [];
        const sentenceWords = tokens.map((token) => ({
            word: token,
            text: token,
            globalIndex: globalIndex++
        }));
        blocks.push({
            id: `sentence-${sentenceIndex}`,
            index: sentenceIndex,
            text: sentence,
            words: sentenceWords
        });
    });

    return {
        documentId: 'doc-partial-complete',
        audioKey: 'audio-partial-complete',
        sourceMode: 'transcript',
        blocks,
        marks: [],
        totalBlocks: blocks.length
    };
}

function scopeKey(scope) {
    return `${scope.audioKey || 'default-audio'}::${scope.documentId || 'default-document'}`;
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
