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

loadScript('annotation-target-source.js');
loadScript('annotation-generation-diff.js');
loadScript('annotation-block-planner.js');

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
        return {
            provider: 'mock',
            items: targets.map((target, index) => ({
                id: `${promptPayload.blockId}-item-${index}`,
                targetId: target.id,
                blockId: promptPayload.blockId,
                markedText: target.markedText,
                boundary: target.markedText === 'immense' && target.occurrenceGlobalStart === 7
                    ? 'immense wealth'
                    : target.boundaryHint || target.markedText,
                type: /\s/.test(target.boundaryHint || target.markedText) ? 'phrase' : 'word',
                meaning: `中文解释：${target.markedText}`,
                memoryHint: `记忆：${target.boundaryHint || target.markedText}`,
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
    const baseContext = buildContext(['We saw **immense** mountains.', 'He inherited **immense** wealth.'], []);

    const first = await global.AnnotationGenerationController.startFullArticle(baseContext, {});
    assert.equal(first.state, 'complete');
    assert.equal(providerRequestCount, 1, '首次生成应只发一次 provider request');
    const firstBundle = savedBundles.get(scopeKey(baseContext));
    assert(firstBundle, '首次生成后应持久化 generated bundle');
    assert.equal(firstBundle.items.length, 2, '首次生成应写入两个 occurrence');

    const second = await global.AnnotationGenerationController.startFullArticle(baseContext, {});
    assert.equal(second.state, 'up-to-date');
    assert.equal(providerRequestCount, 1, '无新增 target 时不应再发 provider request');

    const addedContext = buildContext(
        ['We saw **immense** mountains.', 'He inherited **immense** wealth.', 'Please keep in touch.'],
        [
            { globalIndex: 9, word: 'keep', sourceType: 'manual-mark' }
        ]
    );
    const third = await global.AnnotationGenerationController.startFullArticle(addedContext, {});
    assert.equal(third.state, 'complete');
    assert.equal(providerRequestCount, 2, '新增单个 target 时应只补发一次 request');
    const thirdBundle = savedBundles.get(scopeKey(addedContext));
    assert.equal(thirdBundle.items.length, 3, '增量 merge 后旧结果不应丢失');

    const removedContext = buildContext(['He inherited **immense** wealth.'], []);
    const diffAfterRemove = global.AnnotationGenerationDiff.diffContextAgainstBundle(removedContext, thirdBundle);
    assert.equal(diffAfterRemove.missingTargets.length, 0, '被移除的旧 mark 不应继续算作当前 missing');

    const repeatedContext = buildContext(['**immense** mountains.', '**immense** wealth.'], []);
    const repeatedTargetSource = global.AnnotationTargetSource.buildTargetSource(repeatedContext);
    assert.notEqual(
        repeatedTargetSource.targets[0].occurrenceKey,
        repeatedTargetSource.targets[1].occurrenceKey,
        '重复单词 occurrenceKey 必须不同'
    );
    const repeatedDiff = global.AnnotationGenerationDiff.diffContextAgainstBundle(repeatedContext, {
        items: [{
            occurrenceKey: repeatedTargetSource.targets[0].occurrenceKey
        }]
    });
    assert.equal(repeatedDiff.missingTargets.length, 1, '重复单词的另一个 occurrence 不能被误判为已生成');

    const manyContext = buildManyTargetsContext(24);
    const manyPlan = global.AnnotationBlockPlanner.planFromContext(manyContext, {
        targetFilterKeys: global.AnnotationTargetSource.buildTargetSource(manyContext).targets.map((target) => target.occurrenceKey)
    });
    assert(manyPlan.blocks.length >= 2, '大量 missing targets 应按现有 cap 拆成多个 block');

    console.log('incremental annotation generation verify: ok');
}

function buildContext(sentences, marks) {
    const blocks = [];
    const words = [];
    let globalIndex = 0;
    sentences.forEach((sentence, sentenceIndex) => {
        const plain = sentence.replace(/\*\*/g, '');
        const tokens = plain.match(/[A-Za-z']+/g) || [];
        const sentenceWords = tokens.map((token) => ({
            word: token,
            text: token,
            globalIndex: globalIndex++
        }));
        words.push(...sentenceWords);
        blocks.push({
            id: `sentence-${sentenceIndex}`,
            index: sentenceIndex,
            text: sentence,
            words: sentenceWords
        });
    });

    return {
        documentId: 'doc-1',
        audioKey: 'audio-1',
        sourceMode: 'transcript',
        blocks,
        marks: normalizeMarks(marks, words),
        totalBlocks: blocks.length
    };
}

function buildManyTargetsContext(targetCount) {
    const sentences = [];
    let index = 0;
    while (index < targetCount) {
        const word = `token${index}`;
        sentences.push(`This is **${word}** example sentence number ${index}.`);
        index += 1;
    }
    return buildContext(sentences, []);
}

function normalizeMarks(rawMarks, words) {
    const byWord = new Map(words.map((word) => [word.globalIndex, word]));
    return rawMarks.map((mark) => {
        const word = byWord.get(mark.globalIndex) || {};
        return {
            globalIndex: mark.globalIndex,
            word: mark.word || word.word || '',
            sourceType: mark.sourceType || 'manual-mark'
        };
    });
}

function scopeKey(scope) {
    return `${scope.audioKey || 'default-audio'}::${scope.documentId || 'default-document'}`;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
