(function (global) {
    'use strict';

    const GENERATED_FILE = 'annotation.generated.json';
    const STATUS_FILE = 'annotation.status.json';
    const FULL_EXPORT_FILE = 'annotation-full-export.json';
    const STORAGE_PREFIX = 'AnnotationGenerationStorage::';
    const DIAGNOSTICS = global.AnnotationGenerationDiagnostics;

    let directoryHandle = null;

    function setDirectoryHandle(handle) {
        directoryHandle = handle || null;
    }

    function getStorageMode() {
        return directoryHandle ? 'audio-folder' : 'localStorage-fallback';
    }

    async function loadBundle(scope, options = {}) {
        const generatedKey = describeStorageTarget(scope, GENERATED_FILE);
        const statusKey = describeStorageTarget(scope, STATUS_FILE);
        const runtimeArtifacts = await inspectRuntimeArtifacts(scope);
        try {
            const [generated, status] = await Promise.all([
                loadJson(scope, GENERATED_FILE),
                loadJson(scope, STATUS_FILE)
            ]);
            emitDiagnostics('storage.load_bundle', {
                scope,
                runId: options.runId,
                storageMode: getStorageMode(),
                generatedKey,
                statusKey,
                generatedItemCount: Array.isArray(generated && generated.items) ? generated.items.length : 0,
                statusBlockCount: countStatusBlocks(status),
                runtimeArtifacts
            });
            return {
                generated: generated || createGeneratedJson(scope, []),
                status: status || createStatusJson(scope, {}),
                storageMode: getStorageMode(),
                runtimeArtifacts
            };
        } catch (error) {
            emitDiagnostics('storage.load_bundle_failed', {
                scope,
                runId: options.runId,
                storageMode: getStorageMode(),
                generatedKey,
                statusKey,
                errorMessage: normalizeText(error && error.message),
                runtimeArtifacts
            });
            throw error;
        }
    }

    async function saveBundle(scope, generated, status, options = {}) {
        const nextGenerated = { ...createGeneratedJson(scope, []), ...generated, updatedAt: Date.now(), storageMode: getStorageMode() };
        const nextStatus = { ...createStatusJson(scope, {}), ...status, updatedAt: Date.now(), storageMode: getStorageMode() };
        try {
            await saveJson(scope, GENERATED_FILE, nextGenerated);
            await saveJson(scope, STATUS_FILE, nextStatus);
            const runtimeArtifacts = await inspectRuntimeArtifacts(scope);
            emitDiagnostics('storage.save_bundle', {
                scope,
                runId: options.runId,
                storageMode: getStorageMode(),
                generatedKey: describeStorageTarget(scope, GENERATED_FILE),
                statusKey: describeStorageTarget(scope, STATUS_FILE),
                generatedItemCount: Array.isArray(nextGenerated.items) ? nextGenerated.items.length : 0,
                statusBlockCount: countStatusBlocks(nextStatus),
                runtimeArtifacts
            });
            return {
                generated: nextGenerated,
                status: nextStatus,
                storageMode: getStorageMode(),
                filenames: { generated: GENERATED_FILE, status: STATUS_FILE },
                runtimeArtifacts
            };
        } catch (error) {
            emitDiagnostics('storage.save_bundle_failed', {
                scope,
                runId: options.runId,
                storageMode: getStorageMode(),
                generatedKey: describeStorageTarget(scope, GENERATED_FILE),
                statusKey: describeStorageTarget(scope, STATUS_FILE),
                generatedItemCount: Array.isArray(nextGenerated.items) ? nextGenerated.items.length : 0,
                statusBlockCount: countStatusBlocks(nextStatus),
                errorMessage: normalizeText(error && error.message)
            });
            throw error;
        }
    }

    function createGeneratedJson(scope, items = []) {
        return {
            schemaVersion: 1,
            audioKey: scope && scope.audioKey ? String(scope.audioKey) : 'default-audio',
            documentId: scope && scope.documentId ? String(scope.documentId) : 'default-document',
            updatedAt: Date.now(),
            storageMode: getStorageMode(),
            items
        };
    }

    function createStatusJson(scope, blocks = {}) {
        return {
            schemaVersion: 1,
            audioKey: scope && scope.audioKey ? String(scope.audioKey) : 'default-audio',
            documentId: scope && scope.documentId ? String(scope.documentId) : 'default-document',
            updatedAt: Date.now(),
            storageMode: getStorageMode(),
            blocks
        };
    }

    async function loadJson(scope, filename) {
        if (directoryHandle) {
            try {
                const fileHandle = await directoryHandle.getFileHandle(filename);
                const file = await fileHandle.getFile();
                return JSON.parse(await file.text());
            } catch (error) {
                return null;
            }
        }
        try {
            const raw = global.localStorage && global.localStorage.getItem(getLocalStorageKey(scope, filename));
            return raw ? JSON.parse(raw) : null;
        } catch (error) {
            return null;
        }
    }

    async function saveJson(scope, filename, json) {
        if (directoryHandle) {
            const fileHandle = await directoryHandle.getFileHandle(filename, { create: true });
            const writable = await fileHandle.createWritable();
            await writable.write(JSON.stringify(json, null, 2));
            await writable.close();
            return;
        }
        if (!global.localStorage) throw new Error('annotation generation storage fallback unavailable');
        global.localStorage.setItem(getLocalStorageKey(scope, filename), JSON.stringify(json));
    }

    function getLocalStorageKey(scope, filename) {
        const audioKey = scope && scope.audioKey ? String(scope.audioKey) : 'default-audio';
        const documentId = scope && scope.documentId ? String(scope.documentId) : 'default-document';
        return `${STORAGE_PREFIX}${audioKey}::${documentId}::${filename}`;
    }

    function describeStorageTarget(scope, filename) {
        if (directoryHandle) return `[audio-folder]::${filename}`;
        return getLocalStorageKey(scope, filename);
    }

    async function inspectRuntimeArtifacts(scope) {
        return {
            generatedTarget: describeStorageTarget(scope, GENERATED_FILE),
            statusTarget: describeStorageTarget(scope, STATUS_FILE),
            fullExportFile: FULL_EXPORT_FILE,
            fullExportTarget: describeStorageTarget(scope, FULL_EXPORT_FILE),
            fullExportExists: await fileExists(FULL_EXPORT_FILE),
            fullExportRuntimeRequired: false
        };
    }

    async function fileExists(filename) {
        if (!directoryHandle) return false;
        try {
            await directoryHandle.getFileHandle(filename);
            return true;
        } catch (error) {
            return false;
        }
    }

    function countStatusBlocks(status) {
        if (!status || typeof status !== 'object') return 0;
        const blocks = status.blocks;
        if (blocks && typeof blocks === 'object') return Object.keys(blocks).length;
        return 0;
    }

    function emitDiagnostics(event, payload) {
        if (!DIAGNOSTICS || typeof DIAGNOSTICS.emit !== 'function') return;
        DIAGNOSTICS.emit(event, payload);
    }

    global.AnnotationGenerationStorage = {
        GENERATED_FILE,
        STATUS_FILE,
        FULL_EXPORT_FILE,
        setDirectoryHandle,
        getStorageMode,
        loadBundle,
        saveBundle,
        inspectRuntimeArtifacts,
        createGeneratedJson,
        createStatusJson,
        getLocalStorageKey
    };

    function normalizeText(value) {
        return String(value || '').replace(/\s+/g, ' ').trim();
    }
})(window);
