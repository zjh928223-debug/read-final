(function (global) {
    'use strict';

    let currentScope = null;
    let items = [];
    let byOccurrenceKey = new Map();
    let byWordIndex = new Map();
    let byMarkedToken = new Map();
    let byBoundaryToken = new Map();

    function clear() {
        currentScope = null;
        items = [];
        byOccurrenceKey = new Map();
        byWordIndex = new Map();
        byMarkedToken = new Map();
        byBoundaryToken = new Map();
    }

    function indexBundle(bundle, scope = {}) {
        currentScope = normalizeScope(scope);
        items = normalizeItems(bundle && Array.isArray(bundle.items) ? bundle.items : []);
        byOccurrenceKey = buildOccurrenceIndex(items);
        byWordIndex = buildWordIndex(items);
        byMarkedToken = buildTokenIndex(items, 'markedTokens');
        byBoundaryToken = buildTokenIndex(items, 'boundaryTokens');
        return {
            scope: getScope(),
            itemCount: items.length
        };
    }

    function query(queryInput = {}) {
        const clickedTokens = Array.isArray(queryInput.clickedTokens)
            ? queryInput.clickedTokens
            : normalizeToTokens(queryInput.clickedText);
        const candidateSet = new Set();

        clickedTokens.forEach((token) => {
            (byBoundaryToken.get(token) || []).forEach(item => candidateSet.add(item));
            (byMarkedToken.get(token) || []).forEach(item => candidateSet.add(item));
        });

        return Array.from(candidateSet);
    }

    function queryByOccurrence(queryInput = {}) {
        const occurrenceKey = firstText(queryInput, ['occurrenceKey', 'hitKey']);
        if (occurrenceKey && byOccurrenceKey.has(occurrenceKey)) {
            return [...(byOccurrenceKey.get(occurrenceKey) || [])];
        }

        const wordIndex = Number(queryInput.wordIndex);
        if (Number.isInteger(wordIndex) && byWordIndex.has(wordIndex)) {
            return [...(byWordIndex.get(wordIndex) || [])];
        }

        return [];
    }

    function getScope() {
        return currentScope ? { ...currentScope } : null;
    }

    function getItems() {
        return items.map(item => ({
            ...item,
            markedTokens: [...item.markedTokens],
            boundaryTokens: [...item.boundaryTokens]
        }));
    }

    function normalizeItems(rawItems) {
        return rawItems
            .map(normalizeItem)
            .filter(Boolean);
    }

    function normalizeItem(raw, index) {
        if (!raw || typeof raw !== 'object') return null;

        const markedText = firstText(raw, ['markedText', 'marked_text', 'word', 'text']);
        const boundary = firstText(raw, ['boundary', 'match_context', 'context', 'phrase']);
        const markedTokens = normalizeToTokens(markedText);
        const boundaryTokens = normalizeToTokens(boundary);

        if (!markedTokens.length && !boundaryTokens.length) return null;

        return {
            id: String(raw.id || raw.itemId || `generated-${index}`),
            targetId: String(raw.targetId || ''),
            blockId: String(raw.blockId || ''),
            markedText,
            boundary,
            type: firstText(raw, ['type', 'category', 'label', 'tag']),
            meaning: firstText(raw, ['meaning', 'means', 'explanation', 'definition', 'cn', 'zh']),
            memoryHint: firstText(raw, ['memoryHint', 'memory_hint', 'remember', 'note', 'not_meaning', 'hint']),
            provider: firstText(raw, ['provider']),
            source: firstText(raw, ['source']),
            occurrenceKey: firstText(raw, ['occurrenceKey', 'occurrence_key', 'hitKey']),
            occurrenceGlobalStart: firstInteger(raw, ['occurrenceGlobalStart', 'occurrence_global_start', 'globalStart']),
            occurrenceGlobalEnd: firstInteger(raw, ['occurrenceGlobalEnd', 'occurrence_global_end', 'globalEnd']),
            markedTokens,
            boundaryTokens
        };
    }

    function firstText(source, keys) {
        for (const key of keys) {
            const value = source[key];
            if (value != null && String(value).trim()) return String(value).replace(/\s+/g, ' ').trim();
        }
        return '';
    }

    function buildTokenIndex(nextItems, tokenField) {
        const index = new Map();
        nextItems.forEach((item) => {
            item[tokenField].forEach((token) => {
                if (!index.has(token)) index.set(token, []);
                index.get(token).push(item);
            });
        });
        return index;
    }

    function buildOccurrenceIndex(nextItems) {
        const index = new Map();
        nextItems.forEach((item) => {
            if (!item.occurrenceKey) return;
            if (!index.has(item.occurrenceKey)) index.set(item.occurrenceKey, []);
            index.get(item.occurrenceKey).push(item);
        });
        return index;
    }

    function buildWordIndex(nextItems) {
        const index = new Map();
        nextItems.forEach((item) => {
            if (!Number.isInteger(item.occurrenceGlobalStart) || !Number.isInteger(item.occurrenceGlobalEnd)) return;
            for (let value = item.occurrenceGlobalStart; value <= item.occurrenceGlobalEnd; value++) {
                if (!index.has(value)) index.set(value, []);
                index.get(value).push(item);
            }
        });
        return index;
    }

    function firstInteger(source, keys) {
        for (const key of keys) {
            const value = Number(source[key]);
            if (Number.isInteger(value)) return value;
        }
        return null;
    }

    function normalizeToTokens(text) {
        return String(text || '')
            .toLowerCase()
            .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
            .trim()
            .split(/\s+/)
            .filter(Boolean);
    }

    function normalizeScope(scope) {
        return {
            audioKey: scope && scope.audioKey ? String(scope.audioKey) : 'default-audio',
            documentId: scope && scope.documentId ? String(scope.documentId) : 'default-document'
        };
    }

    global.AnnotationGeneratedResultStore = {
        clear,
        indexBundle,
        queryByOccurrence,
        query,
        getScope,
        getItems,
        normalizeToTokens
    };
})(window);
