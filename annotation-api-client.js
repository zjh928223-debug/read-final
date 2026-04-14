(function (global) {
    'use strict';

    const DEFAULT_REAL_TIMEOUT_MS = 45000;
    const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
    const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

    async function generateAnnotations(promptPayload, options = {}) {
        const payload = promptPayload && typeof promptPayload === 'object' ? promptPayload : {};
        const configReader = global.AnnotationApiConfig;
        const configResult = configReader && typeof configReader.read === 'function'
            ? configReader.read(options.configOverride || null)
            : readFallbackConfig(options.configOverride || null);

        if (configResult.state === 'mock') {
            return buildMockResult(payload, configResult);
        }

        if (configResult.state !== 'ready') {
            const error = createClientError('unconfigured', 'Annotation API is not configured.', {
                failureType: 'unconfigured',
                requestIssued: false
            });
            error.configResult = configResult;
            throw error;
        }

        if ((configResult.config.provider || '').toLowerCase() !== 'gemini') {
            throw createClientError('fatal', `Unsupported annotation provider: ${configResult.config.provider}`, {
                failureType: 'unsupported_provider',
                requestIssued: false
            });
        }

        return requestGeminiAnnotations(payload, configResult.config, options);
    }

    async function requestGeminiAnnotations(promptPayload, config, options = {}) {
        const prompt = buildGeminiPrompt(promptPayload);
        const model = normalizeText(config.model || DEFAULT_GEMINI_MODEL);
        const baseUrl = normalizeBaseUrl(config.baseUrl || DEFAULT_GEMINI_BASE_URL);
        const requestUrl = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const externalSignal = options && options.abortSignal ? options.abortSignal : null;
        const timeoutMs = toInteger(options.timeoutMs, DEFAULT_REAL_TIMEOUT_MS);
        const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        const requestStartedAt = new Date().toISOString();
        const requestStartedMs = Date.now();
        let requestIssued = false;
        let externalAbortHandler = null;

        if (controller && externalSignal && typeof externalSignal.addEventListener === 'function') {
            if (externalSignal.aborted) {
                controller.abort();
            } else {
                externalAbortHandler = () => controller.abort();
                externalSignal.addEventListener('abort', externalAbortHandler, { once: true });
            }
        }

        try {
            requestIssued = true;
            const response = await fetch(requestUrl, {
                method: 'POST',
                headers: buildHeaders(config.extraHeaders),
                body: JSON.stringify({
                    contents: [
                        {
                            role: 'user',
                            parts: [{ text: prompt }]
                        }
                    ],
                    generationConfig: {
                        temperature: 0.2,
                        responseMimeType: 'application/json'
                    }
                }),
                signal: controller ? controller.signal : undefined
            });

            if (!response.ok) {
                throw await buildHttpError(response, {
                    requestUrl,
                    timeoutMs,
                    requestStartedAt,
                    requestStartedMs,
                    requestIssued
                });
            }

            const responseText = await response.text();
            const parsed = parseModelJson(extractGeminiText(responseText));
            const requestFinishedAt = new Date().toISOString();
            const durationMs = Math.max(0, Date.now() - requestStartedMs);
            return {
                provider: 'gemini',
                mode: 'real',
                promptPayload,
                items: normalizeRealProviderItems(parsed, promptPayload, 'gemini'),
                requestMeta: {
                    requestIssued,
                    requestUrl,
                    timeoutMs,
                    requestStartedAt,
                    requestFinishedAt,
                    durationMs,
                    httpStatus: Number(response.status) || 200
                }
            };
        } catch (error) {
            if (error && error.name === 'AbortError') {
                const abortedByCaller = !!(externalSignal && externalSignal.aborted);
                throw createClientError(abortedByCaller ? 'aborted' : 'retryable', abortedByCaller ? 'Annotation API request aborted.' : 'Annotation API request timed out.', {
                    failureType: abortedByCaller ? 'aborted' : 'timeout',
                    requestIssued,
                    requestUrl,
                    timeoutMs,
                    requestStartedAt,
                    requestFinishedAt: new Date().toISOString(),
                    durationMs: Math.max(0, Date.now() - requestStartedMs)
                });
            }
            if (error && error.clientErrorType) throw error;
            const failureType = classifyUnknownError(error, requestIssued);
            throw createClientError(
                isRetryableFailureType(failureType) ? 'retryable' : 'fatal',
                buildUnknownFailureMessage(failureType, error),
                {
                    failureType,
                    requestIssued,
                    requestUrl,
                    timeoutMs,
                    requestStartedAt,
                    requestFinishedAt: new Date().toISOString(),
                    durationMs: Math.max(0, Date.now() - requestStartedMs)
                }
            );
        } finally {
            if (timeoutId) clearTimeout(timeoutId);
            if (externalSignal && externalAbortHandler && typeof externalSignal.removeEventListener === 'function') {
                externalSignal.removeEventListener('abort', externalAbortHandler);
            }
        }
    }

    function buildUnknownFailureMessage(failureType, error) {
        if (failureType === 'network') return 'Network error while contacting Annotation API.';
        if (failureType === 'parse_failure') return 'Annotation API response could not be parsed.';
        return error && error.message ? error.message : 'Annotation API request failed.';
    }

    function isRetryableFailureType(failureType) {
        return failureType === 'provider_server' || failureType === 'network' || failureType === 'timeout';
    }

    function buildGeminiPrompt(promptPayload) {
        return [
            'Generate annotation JSON only.',
            'Do not output markdown or commentary.',
            'Return targetId exactly as provided.',
            'meaning should be concise Chinese explanation.',
            'memoryHint should be concise and memorable.',
            '',
            promptPayload && promptPayload.prompt ? String(promptPayload.prompt) : ''
        ].join('\n');
    }

    function buildHeaders(extraHeaders) {
        return {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...normalizeHeaders(extraHeaders)
        };
    }

    function buildMockResult(promptPayload, configResult) {
        const targets = Array.isArray(promptPayload && promptPayload.targets) ? promptPayload.targets : [];
        return {
            provider: 'mock',
            mode: 'mock',
            promptPayload,
            configResult,
            requestMeta: {
                requestIssued: false,
                failureType: '',
                httpStatus: 0,
                durationMs: 0
            },
            items: targets.map((target, index) => ({
                id: `${promptPayload.blockId || 'block'}-mock-${index}`,
                targetId: String(target.id || ''),
                blockId: String(promptPayload.blockId || ''),
                markedText: target.markedText,
                boundary: buildMockBoundary(target),
                type: inferMockType(target),
                meaning: compactMeaning(buildMockMeaning(target)),
                memoryHint: compactMemoryHint(buildMockMemoryHint(target)),
                provider: 'mock',
                source: 'mock',
                occurrenceKey: normalizeText(target.occurrenceKey || ''),
                occurrenceGlobalStart: toInteger(target.occurrenceGlobalStart, null),
                occurrenceGlobalEnd: toInteger(target.occurrenceGlobalEnd, null)
            }))
        };
    }

    function buildMockBoundary(target) {
        const hint = normalizeText(target.boundaryHint || '');
        return hint || normalizeText(target.markedText || '');
    }

    function inferMockType(target) {
        const boundary = normalizeText(target.boundaryHint || '');
        const marked = normalizeText(target.markedText || '');
        if (boundary && marked && boundary !== marked) {
            return /\s/.test(boundary) ? 'phrase' : 'collocation';
        }
        return 'word';
    }

    function buildMockMeaning(target) {
        const boundary = buildMockBoundary(target);
        if (!target || !target.sentenceText) {
            return `${boundary} should be read as a single contextual chunk here.`;
        }
        return `${boundary} should be understood from the current sentence context.`;
    }

    function buildMockMemoryHint(target) {
        const boundary = buildMockBoundary(target);
        const markedText = normalizeText(target && target.markedText);
        if (!boundary || boundary === markedText) {
            return `Remember ${boundary || markedText} in the original sentence.`;
        }
        return `Remember ${boundary} as one English chunk.`;
    }

    function normalizeRealProviderItems(parsed, promptPayload, providerName) {
        const rawItems = parsed && Array.isArray(parsed.items) ? parsed.items : [];
        const targetById = new Map();
        const targets = Array.isArray(promptPayload && promptPayload.targets) ? promptPayload.targets : [];
        targets.forEach((target, index) => {
            targetById.set(String(target.id || index), { ...target, __index: index });
        });

        return rawItems
            .map((item, index) => normalizeRealProviderItem(item, index, targetById, providerName))
            .filter(Boolean);
    }

    function normalizeRealProviderItem(rawItem, index, targetById, providerName) {
        if (!rawItem || typeof rawItem !== 'object') return null;

        const targetId = normalizeText(rawItem.targetId || rawItem.id || '');
        const target = targetId ? targetById.get(targetId) : null;
        const markedText = normalizeText(rawItem.markedText || (target && target.markedText) || '');
        const boundary = normalizeText(rawItem.boundary || rawItem.phrase || rawItem.matchContext || markedText);
        const meaning = compactMeaning(rawItem.meaning || rawItem.explanation || rawItem.definition || '');
        const memoryHint = compactMemoryHint(rawItem.memoryHint || rawItem.memory_hint || rawItem.hint || '');
        const occurrenceKey = normalizeText(rawItem.occurrenceKey || (target && target.occurrenceKey) || '');
        const occurrenceGlobalStart = toInteger(
            rawItem.occurrenceGlobalStart != null ? rawItem.occurrenceGlobalStart : target && target.occurrenceGlobalStart,
            null
        );
        const occurrenceGlobalEnd = toInteger(
            rawItem.occurrenceGlobalEnd != null ? rawItem.occurrenceGlobalEnd : target && target.occurrenceGlobalEnd,
            null
        );

        if (!boundary && !markedText) return null;
        if (!meaning || !memoryHint) return null;
        if (!occurrenceKey) return null;

        return {
            id: normalizeText(rawItem.id || rawItem.itemId || `${providerName}-${index}`),
            targetId,
            blockId: normalizeText(rawItem.blockId || (target && target.blockId) || ''),
            markedText,
            boundary: boundary || markedText,
            type: normalizeText(rawItem.type || rawItem.category || inferMockType({ markedText, boundaryHint: boundary })),
            meaning,
            memoryHint,
            provider: providerName,
            source: providerName,
            occurrenceKey,
            occurrenceGlobalStart,
            occurrenceGlobalEnd
        };
    }

    async function buildHttpError(response, requestMeta = {}) {
        let bodyText = '';
        try {
            bodyText = await response.text();
        } catch (error) {}

        const status = Number(response && response.status);
        const baseExtra = {
            status,
            bodyText,
            httpStatus: status,
            providerErrorCode: extractProviderErrorCode(bodyText),
            errorBodySummary: summarizeErrorBody(bodyText),
            requestIssued: !!requestMeta.requestIssued,
            requestUrl: requestMeta.requestUrl || '',
            timeoutMs: toInteger(requestMeta.timeoutMs, DEFAULT_REAL_TIMEOUT_MS),
            requestStartedAt: requestMeta.requestStartedAt || new Date().toISOString(),
            requestFinishedAt: new Date().toISOString(),
            durationMs: Math.max(0, Date.now() - Number(requestMeta.requestStartedMs || Date.now()))
        };

        if (status === 401 || status === 403) {
            return createClientError('fatal', 'Annotation API auth failed.', {
                ...baseExtra,
                failureType: 'auth'
            });
        }
        if (status === 400 || status === 404) {
            return createClientError('fatal', `Annotation API request invalid (${status}).`, {
                ...baseExtra,
                failureType: 'request_invalid'
            });
        }
        if (status === 408 || status === 429 || status >= 500) {
            return createClientError('retryable', `Annotation API temporarily unavailable (${status}).`, {
                ...baseExtra,
                failureType: status === 429 ? 'rate_limited' : (status >= 500 ? 'provider_server' : 'timeout')
            });
        }
        return createClientError('retryable', `Annotation API request failed (${status || 'unknown'}).`, {
            ...baseExtra,
            failureType: 'http_error'
        });
    }

    function extractGeminiText(rawResponseText) {
        const parsedResponse = parseModelJson(rawResponseText);
        const candidates = parsedResponse && Array.isArray(parsedResponse.candidates) ? parsedResponse.candidates : [];
        const parts = candidates[0] && candidates[0].content && Array.isArray(candidates[0].content.parts)
            ? candidates[0].content.parts
            : [];
        const textPart = parts.find((part) => part && typeof part.text === 'string');
        if (!textPart) {
            throw createClientError('parse_failure', 'Gemini response is missing text content.', {
                failureType: 'parse_failure'
            });
        }
        return textPart.text;
    }

    function parseModelJson(rawText) {
        const text = String(rawText || '').trim();
        if (!text) {
            throw createClientError('parse_failure', 'Model response is empty.', {
                failureType: 'parse_failure'
            });
        }

        const direct = tryParseJson(text);
        if (direct.ok) return direct.value;

        const fenced = extractCodeFence(text);
        if (fenced) {
            const fencedParsed = tryParseJson(fenced);
            if (fencedParsed.ok) return fencedParsed.value;
        }

        const objectSlice = extractJsonObject(text);
        if (objectSlice) {
            const slicedParsed = tryParseJson(objectSlice);
            if (slicedParsed.ok) return slicedParsed.value;
        }

        throw createClientError('parse_failure', 'Model response is not valid JSON.', {
            failureType: 'parse_failure'
        });
    }

    function tryParseJson(text) {
        try {
            return { ok: true, value: JSON.parse(text) };
        } catch (error) {
            return { ok: false, error };
        }
    }

    function extractCodeFence(text) {
        const match = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
        return match ? match[1].trim() : '';
    }

    function extractJsonObject(text) {
        const firstBrace = text.indexOf('{');
        const lastBrace = text.lastIndexOf('}');
        if (firstBrace < 0 || lastBrace <= firstBrace) return '';
        return text.slice(firstBrace, lastBrace + 1).trim();
    }

    function compactMeaning(value) {
        return limitSentenceLikeText(normalizeText(value), 2, 72);
    }

    function compactMemoryHint(value) {
        return limitSentenceLikeText(normalizeText(value), 1, 60);
    }

    function limitSentenceLikeText(text, maxSentences, maxChars) {
        if (!text) return '';
        const collapsed = normalizeText(text);
        const parts = collapsed
            .split(/(?<=[.!?。！？])/)
            .map((part) => part.trim())
            .filter(Boolean);
        const kept = (parts.length ? parts : [collapsed]).slice(0, maxSentences).join('');
        if (kept.length <= maxChars) return kept;
        return `${kept.slice(0, maxChars).trim()}...`;
    }

    function normalizeHeaders(extraHeaders) {
        if (!extraHeaders || typeof extraHeaders !== 'object') return {};
        return Object.keys(extraHeaders).reduce((result, key) => {
            const value = extraHeaders[key];
            if (value == null || !String(value).trim()) return result;
            result[key] = String(value);
            return result;
        }, {});
    }

    function normalizeBaseUrl(value) {
        return String(value || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, '');
    }

    function normalizeText(value) {
        return String(value || '').replace(/\s+/g, ' ').trim();
    }

    function toInteger(value, fallback) {
        const next = Number(value);
        return Number.isInteger(next) ? next : fallback;
    }

    function createClientError(clientErrorType, message, extra = {}) {
        const error = new Error(message);
        error.clientErrorType = clientErrorType;
        Object.assign(error, extra);
        return error;
    }

    function summarizeErrorBody(bodyText) {
        const normalized = normalizeText(bodyText || '');
        if (!normalized) return '';
        if (normalized.length <= 240) return normalized;
        return `${normalized.slice(0, 240).trim()}...`;
    }

    function extractProviderErrorCode(bodyText) {
        const parsed = tryParseJson(bodyText);
        if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') return '';
        const root = parsed.value.error && typeof parsed.value.error === 'object' ? parsed.value.error : parsed.value;
        return normalizeText(root.code || root.status || root.error || '');
    }

    function classifyUnknownError(error, requestIssued) {
        if (error && normalizeText(error.name) === 'TypeError' && requestIssued) return 'network';
        if (error && normalizeText(error.name) === 'SyntaxError') return 'parse_failure';
        return requestIssued ? 'request_failed' : 'request_not_sent';
    }

    function readFallbackConfig(override) {
        const raw = override || global.__ANNOTATION_API_CONFIG__ || null;
        if (!raw || typeof raw !== 'object') {
            return { state: 'unconfigured', reason: 'missing-config', config: null };
        }
        const mode = normalizeText(raw.mode || 'unconfigured').toLowerCase();
        if (mode === 'mock') {
            return { state: 'mock', reason: 'mock-mode', config: raw };
        }
        if (mode !== 'real') {
            return { state: 'unconfigured', reason: 'invalid-mode', config: null };
        }
        if (!raw.provider || !raw.apiKey) {
            return { state: 'unconfigured', reason: 'missing-required-fields', config: null };
        }
        return { state: 'ready', reason: 'ok', config: raw };
    }

    global.AnnotationApiClient = {
        generateAnnotations,
        parseModelJson,
        compactMeaning,
        compactMemoryHint,
        isRetryableFailureType
    };
})(window);
