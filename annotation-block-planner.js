(function (global) {
    'use strict';

    const TargetSource = global.AnnotationTargetSource;

    const DEFAULT_OPTIONS = {
        softMinWords: 180,
        softMaxWords: 220,
        softMinTargets: 10,
        softMaxTargets: 15,
        hardMaxWords: 300,
        hardMaxTargets: 20,
        contextSentenceCount: 1
    };

    function planFromContext(context, options = {}) {
        const opts = { ...DEFAULT_OPTIONS, ...options };
        const targetSource = TargetSource && typeof TargetSource.buildTargetSource === 'function'
            ? TargetSource.buildTargetSource(context)
            : { targets: [], bySentenceKey: new Map() };
        const filteredTargetSource = filterTargetSource(targetSource, opts.targetFilterKeys);
        const sentences = normalizeSentencesFromContext(context, filteredTargetSource);
        const blocks = buildBlocks(sentences, opts);
        return {
            documentId: context && context.documentId ? String(context.documentId) : 'default-document',
            audioKey: context && context.audioKey ? String(context.audioKey) : 'default-audio',
            sourceMode: context && context.sourceMode ? String(context.sourceMode) : 'transcript',
            sentences,
            blocks,
            totalBlocks: blocks.length,
            targetCount: Array.isArray(filteredTargetSource.targets)
                ? filteredTargetSource.targets.length
                : blocks.reduce((sum, block) => sum + block.targets.length, 0),
            options: opts
        };
    }

    function filterTargetSource(targetSource, targetFilterKeys) {
        const filterSet = normalizeTargetFilterKeys(targetFilterKeys);
        if (!filterSet) return targetSource;

        const nextTargets = Array.isArray(targetSource && targetSource.targets)
            ? targetSource.targets.filter((target) => filterSet.has(String(target && target.occurrenceKey || '')))
            : [];
        const nextBySentenceKey = new Map();
        if (targetSource && targetSource.bySentenceKey instanceof Map) {
            targetSource.bySentenceKey.forEach((sentenceTargets, sentenceKey) => {
                const filteredTargets = Array.isArray(sentenceTargets)
                    ? sentenceTargets.filter((target) => filterSet.has(String(target && target.occurrenceKey || '')))
                    : [];
                nextBySentenceKey.set(sentenceKey, filteredTargets);
            });
        }

        return {
            targets: nextTargets,
            bySentenceKey: nextBySentenceKey
        };
    }

    function normalizeTargetFilterKeys(targetFilterKeys) {
        if (!Array.isArray(targetFilterKeys) || !targetFilterKeys.length) return null;
        const filterSet = new Set(
            targetFilterKeys
                .map((value) => String(value || '').trim())
                .filter(Boolean)
        );
        return filterSet.size ? filterSet : null;
    }

    function normalizeSentencesFromContext(context, targetSource = null) {
        const blocks = context && Array.isArray(context.blocks) ? context.blocks : [];
        const sentences = [];
        blocks.forEach((block, index) => {
            const text = normalizeWhitespace(block && block.text);
            if (!text) return;
            const sentenceId = String((block && block.id) || index);
            sentences.push({
                sentenceIndex: sentences.length,
                sourceIndex: Number.isFinite(Number(block.index)) ? Number(block.index) : index,
                id: sentenceId,
                type: String((block && block.type) || 'segment'),
                start: nullableNumber(block && block.start),
                end: nullableNumber(block && block.end),
                text,
                plainText: stripBoldMarkers(text),
                wordCount: countWords(stripBoldMarkers(text)),
                words: Array.isArray(block && block.words) ? block.words : [],
                targets: getSentenceTargets(targetSource, sentences.length, sentenceId)
            });
        });
        return sentences;
    }

    function buildBlocks(sentences, opts) {
        const blocks = [];
        let i = 0;
        while (i < sentences.length) {
            while (i < sentences.length && !(Array.isArray(sentences[i].targets) && sentences[i].targets.length)) {
                i += 1;
            }
            if (i >= sentences.length) break;
            const start = i;
            let end = i;
            let wordCount = 0;
            let targetCount = 0;

            while (end < sentences.length) {
                const sentence = sentences[end];
                const nextWordCount = wordCount + sentence.wordCount;
                const nextTargetCount = targetCount + sentence.targets.length;
                const hasCurrent = end > start;
                const exceedsHard =
                    nextWordCount > opts.hardMaxWords ||
                    nextTargetCount > opts.hardMaxTargets;

                if (hasCurrent && exceedsHard) break;

                wordCount = nextWordCount;
                targetCount = nextTargetCount;
                end += 1;

                const reachedSoftWords = wordCount >= opts.softMinWords;
                const reachedSoftTargets = targetCount >= opts.softMinTargets;
                const insideSoftWords = wordCount >= opts.softMinWords && wordCount <= opts.softMaxWords;
                const insideSoftTargets = targetCount >= opts.softMinTargets && targetCount <= opts.softMaxTargets;
                const nextSentence = sentences[end];
                const nextWouldExceedSoft =
                    nextSentence &&
                    (wordCount + nextSentence.wordCount > opts.softMaxWords ||
                     targetCount + nextSentence.targets.length > opts.softMaxTargets);

                if ((insideSoftWords && (targetCount === 0 || targetCount <= opts.softMaxTargets)) ||
                    (insideSoftTargets && reachedSoftWords) ||
                    ((reachedSoftWords || reachedSoftTargets) && nextWouldExceedSoft)) {
                    break;
                }
            }

            const mainSentences = sentences.slice(start, end);
            blocks.push(createBlock(blocks.length, mainSentences, sentences, start, end - 1, opts));
            i = Math.max(end, start + 1);
        }
        return blocks;
    }

    function createBlock(blockIndex, mainSentences, allSentences, startIndex, endIndex, opts) {
        const blockId = `block-${String(blockIndex).padStart(4, '0')}`;
        const wordCount = mainSentences.reduce((sum, sentence) => sum + sentence.wordCount, 0);
        const targets = [];
        mainSentences.forEach((sentence) => {
            sentence.targets.forEach((target) => {
                targets.push({
                    ...target,
                    id: `${blockId}-target-${String(targets.length).padStart(4, '0')}`,
                    blockId,
                    blockTargetIndex: targets.length,
                    boundaryHint: String(target.boundaryHint || target.boundary || target.markedText || '').trim(),
                    sentenceText: String(target.sentenceText || sentence.plainText || sentence.text || '').trim(),
                    sentencePlainText: String(target.sentencePlainText || target.sentenceText || sentence.plainText || sentence.text || '').trim(),
                    occurrenceKey: String(target.occurrenceKey || ''),
                    occurrenceGlobalStart: Number.isInteger(Number(target.occurrenceGlobalStart))
                        ? Number(target.occurrenceGlobalStart)
                        : null,
                    occurrenceGlobalEnd: Number.isInteger(Number(target.occurrenceGlobalEnd))
                        ? Number(target.occurrenceGlobalEnd)
                        : null,
                    occurrenceCharStart: Number.isInteger(Number(target.occurrenceCharStart))
                        ? Number(target.occurrenceCharStart)
                        : null,
                    occurrenceCharEnd: Number.isInteger(Number(target.occurrenceCharEnd))
                        ? Number(target.occurrenceCharEnd)
                        : null
                });
            });
        });

        const beforeStart = Math.max(0, startIndex - opts.contextSentenceCount);
        const before = allSentences.slice(beforeStart, startIndex);
        const after = allSentences.slice(endIndex + 1, endIndex + 1 + opts.contextSentenceCount);
        const mainText = mainSentences.map(sentence => sentence.text).join(' ');

        return {
            id: blockId,
            blockIndex,
            startSentenceIndex: startIndex,
            endSentenceIndex: endIndex,
            sentenceIds: mainSentences.map(sentence => sentence.id),
            mainSentences,
            contextBeforeSentences: before,
            contextAfterSentences: after,
            mainText,
            mainPlainText: stripBoldMarkers(mainText),
            contextBefore: before.map(sentence => sentence.text).join(' '),
            contextAfter: after.map(sentence => sentence.text).join(' '),
            wordCount,
            targetCount: targets.length,
            targets,
            coverage: {
                startSentenceIndex: startIndex,
                endSentenceIndex: endIndex,
                outputTargetIds: targets.map(target => target.id)
            },
            oversizeSentence: mainSentences.length === 1 &&
                (mainSentences[0].wordCount > opts.hardMaxWords ||
                 mainSentences[0].targets.length > opts.hardMaxTargets)
        };
    }

    function getSentenceTargets(targetSource, sentenceIndex, sentenceId) {
        if (TargetSource && typeof TargetSource.getTargetsForSentence === 'function') {
            return TargetSource.getTargetsForSentence(targetSource, sentenceIndex, sentenceId).map((target, index) => ({
                ...target,
                sentenceTargetIndex: Number.isFinite(Number(target.sentenceTargetIndex))
                    ? Number(target.sentenceTargetIndex)
                    : index
            }));
        }
        return [];
    }

    function stripBoldMarkers(text) {
        return String(text || '').replace(/\*\*([^*]+(?:\*(?!\*)[^*]+)*)\*\*/g, '$1');
    }

    function countWords(text) {
        const matches = String(text || '').trim().match(/[\p{L}\p{N}'-]+/gu);
        return matches ? matches.length : 0;
    }

    function normalizeWhitespace(value) {
        return String(value || '').replace(/\s+/g, ' ').trim();
    }

    function nullableNumber(value) {
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    }

    global.AnnotationBlockPlanner = {
        DEFAULT_OPTIONS,
        planFromContext,
        normalizeSentencesFromContext,
        stripBoldMarkers,
        countWords
    };
})(window);
