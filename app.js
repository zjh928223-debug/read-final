    // === Read-order map ===
    // 1) Data layer: validation, identity, storage keys, persistence helpers
    // 2) UI layer: DOM bindings, runtime state, startup wiring
    // 3) Feature layer: import handlers, matching, rendering, interactions
    // 4) Input layer: keyboard/mouse/global listeners (kept behavior-intact)

    // === Storage primitives (IndexedDB) ===
    const DB_NAME = 'SeekPlayerDB';
    const DB_VERSION = 1;
    const STORE_NAME = 'files';

    let db;

    function initDB() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            request.onerror = (event) => reject("DB Error");
            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                }
            };
            request.onsuccess = (event) => {
                db = event.target.result;
                resolve(db);
            };
        });
    }

    function saveToDB(id, data) {
        if (!db) return;
        const transaction = db.transaction([STORE_NAME], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        store.put({ id: id, content: data, timestamp: new Date().getTime() });
    }

    function loadFromDB(id) {
        return new Promise((resolve) => {
            if (!db) { resolve(null); return; }
            const transaction = db.transaction([STORE_NAME], 'readonly');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.get(id);
            request.onsuccess = (event) => {
                resolve(event.target.result ? event.target.result.content : null);
            };
            request.onerror = () => resolve(null);
        });
    }

    function isPlainObjectRecord(value) {
        return !!value && typeof value === 'object' && !Array.isArray(value);
    }

    function safeParseLocalJSON(key, fallbackValue) {
        try {
            const raw = localStorage.getItem(key);
            if (!raw) return fallbackValue;
            const parsed = JSON.parse(raw);
            return parsed ?? fallbackValue;
        } catch (e) {
            return fallbackValue;
        }
    }

    let toastTimer = null;
    function showToast(message, type = 'info', timeoutMs = 2600) {
        const toast = document.getElementById('app-toast');
        if (!toast) return;
        toast.textContent = message || '';
        toast.className = '';
        toast.classList.add(type);
        toast.classList.add('show');
        if (toastTimer) clearTimeout(toastTimer);
        if (timeoutMs > 0) {
            toastTimer = setTimeout(() => toast.classList.remove('show'), timeoutMs);
        }
    }

    function showError(code, detail) {
        const suffix = detail ? `\n${detail}` : '';
        showToast(`Error [${code}]${suffix}`, 'error', 3800);
    }

    // === Validation/parsing utilities ===
    function isFiniteNum(v) {
        return typeof v === 'number' && Number.isFinite(v);
    }

    function normalizeLooseKey(key) {
        return String(key || '').replace(/\uFEFF/g, '').trim().toLowerCase();
    }

    function getLooseProp(obj, names) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
        const targets = new Set((names || []).map(normalizeLooseKey));
        const keys = Object.keys(obj);
        for (const k of keys) {
            if (targets.has(normalizeLooseKey(k))) return obj[k];
        }
        return undefined;
    }

    function looksLikeSegmentArray(arr) {
        if (!Array.isArray(arr)) return false;
        if (arr.length === 0) return true;
        const first = arr[0];
        if (!first || typeof first !== 'object') return false;
        return (
            Array.isArray(first.words) ||
            typeof first.text === 'string' ||
            first.start !== undefined ||
            first.end !== undefined ||
            first.word !== undefined
        );
    }

    function validateTranscriptData(json) {
        // Some exports wrap transcript json as a string or nested payload.
        if (typeof json === 'string') {
            try { json = JSON.parse(json); } catch (e) {}
        }
        for (let depth = 0; depth < 4; depth++) {
            if (!json || typeof json !== 'object' || Array.isArray(json)) break;
            const wrapped = getLooseProp(json, ['content', 'data', 'payload', 'result']);
            if (wrapped === undefined) break;
            if (typeof wrapped === 'string') {
                try { json = JSON.parse(wrapped); } catch (e) { json = wrapped; }
            } else {
                json = wrapped;
            }
            if (typeof json === 'string') {
                try { json = JSON.parse(json); } catch (e) {}
            }
        }

        let segments = null;
        if (Array.isArray(json)) {
            segments = json;
        } else if (json && typeof json === 'object') {
            const segVal = getLooseProp(json, ['segments', 'segment']);
            if (Array.isArray(segVal)) {
                segments = segVal;
            } else if (segVal && typeof segVal === 'object' && !Array.isArray(segVal)) {
                const maybeArr = Object.values(segVal);
                if (looksLikeSegmentArray(maybeArr)) segments = maybeArr;
            }
            if (!segments) {
                const transcriptObj = getLooseProp(json, ['transcript']);
                if (transcriptObj && typeof transcriptObj === 'object') {
                    const nestedSeg = getLooseProp(transcriptObj, ['segments', 'segment']);
                    if (Array.isArray(nestedSeg)) segments = nestedSeg;
                }
            }
            if (!segments) {
                const items = getLooseProp(json, ['items']);
                if (Array.isArray(items)) segments = items;
            }
            if (!segments) {
                const words = getLooseProp(json, ['words']);
                if (Array.isArray(words)) segments = [{ words }];
            }
            // Last-resort: find any array value that resembles segments.
            if (!segments) {
                const arrayCandidate = Object.values(json).find(v => looksLikeSegmentArray(v));
                if (Array.isArray(arrayCandidate)) segments = arrayCandidate;
            }
        }
        if (!Array.isArray(segments)) {
            const typeName = Object.prototype.toString.call(json);
            const keys = (json && typeof json === 'object' && !Array.isArray(json))
                ? Object.keys(json).slice(0, 8).map(k => JSON.stringify(k)).join(',')
                : '';
            throw new Error(`transcript.segments must be an array (got ${typeName}${keys ? ` keys: ${keys}` : ''})`);
        }

        // Compatible with legacy "word array root" format.
        if (segments.length > 0) {
            const first = segments[0];
            const looksLikeWordArray =
                first && typeof first === 'object' &&
                !Array.isArray(first.words) &&
                (first.word !== undefined || first.text !== undefined);
            if (looksLikeWordArray) {
                segments = [{ words: segments }];
            }
        }

        segments.forEach((seg, sIdx) => {
            if (!seg || typeof seg !== 'object') {
                throw new Error(`segment[${sIdx}] is invalid`);
            }
            if (!Array.isArray(seg.words)) {
                if (typeof seg.text === 'string' && seg.text.trim()) {
                    const start = isFiniteNum(seg.start) ? seg.start : 0;
                    const end = isFiniteNum(seg.end) ? seg.end : start;
                    seg.words = [{ word: seg.text, start, end }];
                } else {
                    seg.words = [];
                }
            }
            seg.words.forEach((w, wIdx) => {
                const token = (w && (w.word || w.text || '')).toString().trim();
                if (!token) throw new Error(`segment[${sIdx}].words[${wIdx}] missing text`);
                if (!isFiniteNum(w.start)) {
                    const altStart =
                        isFiniteNum(Number(w.start_time)) ? Number(w.start_time) :
                        isFiniteNum(Number(w.startTime)) ? Number(w.startTime) :
                        (isFiniteNum(seg.start) ? seg.start : NaN);
                    if (!isFiniteNum(altStart)) throw new Error(`segment[${sIdx}].words[${wIdx}] missing start`);
                    w.start = altStart;
                }
                if (w.end !== undefined && !isFiniteNum(w.end)) throw new Error(`segment[${sIdx}].words[${wIdx}] end must be number`);
                if (w.end === undefined) {
                    const altEnd =
                        isFiniteNum(Number(w.end_time)) ? Number(w.end_time) :
                        isFiniteNum(Number(w.endTime)) ? Number(w.endTime) :
                        w.start;
                    w.end = altEnd;
                }
                if (isFiniteNum(w.end) && w.end < w.start) throw new Error(`segment[${sIdx}].words[${wIdx}] end < start`);
            });
            if (!isFiniteNum(seg.start) && seg.words.length > 0) seg.start = seg.words[0].start;
            if (!isFiniteNum(seg.end) && seg.words.length > 0) seg.end = seg.words[seg.words.length - 1].end ?? seg.words[seg.words.length - 1].start;
            if (isFiniteNum(seg.start) && isFiniteNum(seg.end) && seg.end < seg.start) {
                throw new Error(`segment[${sIdx}] end < start`);
            }
        });
        return { ...(json && typeof json === 'object' ? json : {}), segments };
    }

    function validateVisualData(input) {
        const list = input && input.vocab_list ? input.vocab_list : (Array.isArray(input) ? input : null);
        if (!Array.isArray(list)) throw new Error('visual data must be array or { vocab_list }');
        const validCount = list.filter(v => v && typeof v.word === 'string' && v.word.trim()).length;
        if (validCount === 0) throw new Error('visual data has no valid vocab item');
        return input;
    }

    function validateChunkData(input) {
        const hasNewFmt = input && Array.isArray(input.s);
        const hasOldFmt = Array.isArray(input) || (input && Array.isArray(input.items));
        if (!hasNewFmt && !hasOldFmt) {
            throw new Error('chunk data must be new format {s:[...]} or old format array/items');
        }
        return input;
    }

    function validateMarksArray(input, maxWordLen) {
        if (!Array.isArray(input)) throw new Error('marks must be an array');
        input.forEach((m, i) => {
            if (!m || !Number.isInteger(m.globalIndex)) throw new Error(`marks[${i}] missing integer globalIndex`);
            if (m.globalIndex < 0 || m.globalIndex >= maxWordLen) throw new Error(`marks[${i}] globalIndex out of range`);
        });
        return input;
    }

    // === Identity keys (audio/document/transcript) ===
    function buildAudioKey(meta) {
        const name = (meta && meta.name) ? meta.name : 'audio';
        const size = (meta && Number.isFinite(meta.size)) ? meta.size : 0;
        const modified = (meta && Number.isFinite(meta.lastModified)) ? meta.lastModified : 0;
        return `${name}__${size}__${modified}`;
    }

    function buildTranscriptKey(data) {
        const segs = Array.isArray(data) ? data : ((data && Array.isArray(data.segments)) ? data.segments : segments);
        const safeSegments = Array.isArray(segs) ? segs : [];
        const flatWords = safeSegments.flatMap(seg => Array.isArray(seg && seg.words) ? seg.words : []);
        const firstWord = flatWords[0] || {};
        const lastWord = flatWords[flatWords.length - 1] || {};
        const firstSeg = safeSegments[0] || {};
        const lastSeg = safeSegments[safeSegments.length - 1] || {};
        const textSeed = [
            firstSeg.text || '',
            lastSeg.text || '',
            firstWord.word || '',
            lastWord.word || ''
        ].join('|');
        let hash = 0;
        for (let i = 0; i < textSeed.length; i++) {
            hash = ((hash << 5) - hash) + textSeed.charCodeAt(i);
            hash |= 0;
        }
        return [
            safeSegments.length,
            flatWords.length,
            Number(firstWord.start ?? firstSeg.start ?? 0).toFixed(3),
            Number(lastWord.end ?? lastSeg.end ?? 0).toFixed(3),
            Math.abs(hash)
        ].join('__');
    }

    // === Storage key helpers ===
    function getChunkNotesStorageKey() {
        return `chunkNotes::${currentAudioKey || 'default-audio'}`;
    }

    function getChunkNoteDraftStorageKey() {
        return `chunkNoteDraft::${currentAudioKey || 'default-audio'}`;
    }

    function getSentenceNotesStorageKey() {
        return 'allSentenceNotesByDoc';
    }

    function getLegacySentenceNotesStorageKey(audioKey = currentAudioKey) {
        return `sentenceNotes::${audioKey || 'default-audio'}`;
    }

    function buildCurrentSentenceDocId(transcriptSource = null) {
        const audioScope = currentAudioKey || 'default-audio';
        const transcriptScope = buildTranscriptKey(transcriptSource);
        return `${audioScope}::${transcriptScope}`;
    }

    // === Chunk-note data/layout utilities ===
    function findNearestChunkWord(enDiv, clientX, clientY) {
        if (!enDiv) return null;
        const spans = Array.from(enDiv.querySelectorAll('span[id^="word-"]'));
        if (!spans.length) return null;
        let best = null;
        let bestScore = Infinity;
        spans.forEach(span => {
            const rect = span.getBoundingClientRect();
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            const dx = cx - clientX;
            const dy = cy - clientY;
            const score = (dx * dx) + (dy * dy);
            if (score < bestScore) {
                bestScore = score;
                best = span;
            }
        });
        return best;
    }

    function getChunkNoteMeasureFont() {
        return "'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif";
    }

    function measureChunkNoteTextBox(text, minW, minH, maxW) {
        const t = String(text || '').trim();
        const baseFs = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--chunk-note-size')) || 16;
        if (!chunkNoteProbe || !t) {
            return { width: minW, height: minH, fontSize: baseFs };
        }
        const widthCap = Math.max(minW, maxW || minW);
        chunkNoteProbe.style.position = 'fixed';
        chunkNoteProbe.style.left = '-9999px';
        chunkNoteProbe.style.top = '-9999px';
        chunkNoteProbe.style.width = 'auto';
        chunkNoteProbe.style.maxWidth = `${widthCap}px`;
        chunkNoteProbe.style.fontFamily = getChunkNoteMeasureFont();
        chunkNoteProbe.style.fontSize = `${baseFs}px`;
        chunkNoteProbe.style.lineHeight = '1.28';
        chunkNoteProbe.style.whiteSpace = 'pre-wrap';
        chunkNoteProbe.style.wordBreak = 'break-word';
        chunkNoteProbe.textContent = t;
        const width = Math.max(minW, Math.min(widthCap, Math.ceil(chunkNoteProbe.scrollWidth) + 14));
        chunkNoteProbe.style.width = `${Math.max(8, width - 12)}px`;
        const height = Math.max(minH, Math.ceil(chunkNoteProbe.scrollHeight) + 8);
        return { width, height, fontSize: baseFs };
    }

    function applyChunkNoteAutoSize(note) {
        if (!note || note.autoSize === false) return;
        const { minW, minH } = getChunkNoteLayoutBase();
        const maxW = Math.max(minW, parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--chunk-note-width')) || 260);
        const box = measureChunkNoteTextBox(note.note || '', minW, minH, maxW);
        note.w = box.width;
        note.h = box.height;
        note.fontSize = box.fontSize;
    }

    function getChunkRef(chunk, idx) {
        if (chunk && chunk.noteId) return chunk.noteId;
        const segId = (chunk && Number.isFinite(chunk.segId)) ? chunk.segId : -1;
        const st = Math.round(((chunk && chunk.start) || 0) * 1000);
        const ed = Math.round(((chunk && chunk.end) || 0) * 1000);
        return `seg-${segId}-t-${st}-${ed}-i-${idx}`;
    }

    function getChunkNoteBaseFontSize() {
        return parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--chunk-note-size')) || 16;
    }

    function getChunkNoteMinReadableFontSize() {
        const base = getChunkNoteBaseFontSize();
        return Math.max(12, Math.round(base * 0.75));
    }

    function sanitizeChunkNoteFontSize(rawSize) {
        const base = getChunkNoteBaseFontSize();
        const n = Number(rawSize);
        if (!Number.isFinite(n)) return base;
        const maxAllowed = Math.max(22, base * 1.6);
        if (n < 1 || n > maxAllowed) return base;
        return n;
    }

    function getChunkNoteLayoutContext() {
        if (!getChunkNoteLayoutContext.canvas) {
            getChunkNoteLayoutContext.canvas = document.createElement('canvas');
            getChunkNoteLayoutContext.ctx = getChunkNoteLayoutContext.canvas.getContext('2d');
        }
        return getChunkNoteLayoutContext.ctx;
    }

    function buildChunkNoteLayout(note, width, height) {
        const text = String((note && note.note) || '').trim();
        const w = Math.max(1, Math.round(Number(width) || 1));
        const h = Math.max(1, Math.round(Number(height) || 1));
        const padX = Math.max(3, Math.min(8, Math.round(w * 0.08)));
        const padY = Math.max(2, Math.min(6, Math.round(h * 0.08)));
        const maxTextW = Math.max(8, w - padX * 2);
        const maxTextH = Math.max(8, h - padY * 2);
        const preferredFs = sanitizeChunkNoteFontSize(note && note.fontSize);
        const minFs = Math.min(getChunkNoteMinReadableFontSize(), preferredFs);
        const ctx = getChunkNoteLayoutContext();
        const makeLayout = (fontSize) => {
            const fs = Math.max(1, Math.floor(fontSize));
            const lineHeight = Math.max(12, Math.round(fs * 1.24));
            ctx.font = `${fs}px ${getChunkNoteMeasureFont()}`;
            const lines = wrapChunkNoteTextForCanvas(ctx, text, maxTextW);
            const totalH = lines.length * lineHeight;
            return { fontSize: fs, lineHeight, lines, fits: totalH <= maxTextH, totalH };
        };
        if (!text) {
            return {
                fontSize: preferredFs,
                lineHeight: Math.max(12, Math.round(preferredFs * 1.24)),
                lines: [''],
                fits: true,
                valid: true,
                padX,
                padY,
                maxTextW,
                maxTextH
            };
        }
        let best = makeLayout(preferredFs);
        if (!best.fits) {
            let lo = minFs;
            let hi = preferredFs;
            let lastFit = null;
            for (let i = 0; i < 14; i++) {
                const mid = Math.floor((lo + hi) / 2);
                const current = makeLayout(mid);
                if (current.fits) {
                    lastFit = current;
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }
            best = lastFit || makeLayout(minFs);
        }
        return {
            ...best,
            valid: best.fits,
            padX,
            padY,
            maxTextW,
            maxTextH
        };
    }

    function canChunkNoteTextFitMinReadable(note, width, height) {
        return buildChunkNoteLayout(note, width, height).valid;
    }

    function makeSelectionNoteBaseId(chunkRef, startGlobal, endGlobal) {
        return `${chunkRef}::${startGlobal}-${endGlobal}`;
    }

    function makeSelectionNoteId(chunkRef, startGlobal, endGlobal) {
        return `${makeSelectionNoteBaseId(chunkRef, startGlobal, endGlobal)}::${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    }

    function buildChunkNotesSnapshot() {
        return {
            version: 1,
            audioKey: currentAudioKey || 'default-audio',
            updatedAt: Date.now(),
            notes: Object.values(chunkNotesMap).sort((a, b) => (a.chunkIdx - b.chunkIdx) || (a.startGlobal - b.startGlobal))
        };
    }

    function saveChunkNotesDebounced() {
        if (chunkNoteSaveTimer) clearTimeout(chunkNoteSaveTimer);
        chunkNoteSaveTimer = setTimeout(() => {
            saveToDB(getChunkNotesStorageKey(), buildChunkNotesSnapshot());
        }, 180);
    }

    // === Chunk-note persistence lifecycle ===
    async function loadChunkNotesForCurrentAudio() {
        const data = await loadFromDB(getChunkNotesStorageKey());
        if (data && Array.isArray(data.notes)) {
            const next = {};
            data.notes.forEach(n => {
                if (!n || typeof n !== 'object') return;
                if (!n.id || !n.chunkRef) return;
                next[n.id] = {
                    ...n,
                    coordSpace: typeof n.coordSpace === 'string' ? n.coordSpace : undefined,
                    x: Number.isFinite(Number(n.x)) ? Number(n.x) : undefined,
                    y: Number.isFinite(Number(n.y)) ? Number(n.y) : undefined,
                    offsetX: Number.isFinite(Number(n.offsetX)) ? Number(n.offsetX) : undefined,
                    offsetY: Number.isFinite(Number(n.offsetY)) ? Number(n.offsetY) : undefined,
                    w: Number.isFinite(Number(n.w)) ? Number(n.w) : undefined,
                    h: Number.isFinite(Number(n.h)) ? Number(n.h) : undefined,
                    fontSize: sanitizeChunkNoteFontSize(n.fontSize)
                };
            });
            chunkNotesMap = next;
        } else {
            chunkNotesMap = {};
        }
    }

    function setChunkNoteVisible(next, persist = true) {
        chunkNoteVisible = !!next;
        document.body.classList.toggle('hide-chunk-note', !chunkNoteVisible);
        if (!chunkNoteVisible) {
            closeChunkNoteContextMenu();
            closeChunkNotePopover();
            clearChunkNoteConnectors();
        } else if (isChunkMode) {
            ensureChunkNoteOverlayLayers();
            if (!document.querySelector('.chunk-note-tag')) {
                renderAllChunkNoteTags();
            }
            scheduleChunkNoteLayoutRefresh();
        }
        if (persist) localStorage.setItem('chunkNoteVisible', chunkNoteVisible ? 'true' : 'false');
        scheduleChunkNoteConnectorRedraw();
    }

    function getChunkBlockByRef(chunkRef) {
        const blocks = document.querySelectorAll('.chunk-block');
        for (const block of blocks) {
            if ((block.dataset.chunkRef || '') === chunkRef) return block;
        }
        return null;
    }

    function closeChunkNoteContextMenu() {
        if (chunkNoteCtxMenu) chunkNoteCtxMenu.style.display = 'none';
        pendingChunkSelectionCtx = null;
    }

    function openChunkNoteContextMenu(clientX, clientY, ctx) {
        if (!chunkNoteCtxMenu) return;
        pendingChunkSelectionCtx = ctx;
        chunkNoteCtxMenu.style.display = 'block';
        const rect = chunkNoteCtxMenu.getBoundingClientRect();
        const left = Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8));
        const top = Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8));
        chunkNoteCtxMenu.style.left = `${left}px`;
        chunkNoteCtxMenu.style.top = `${top}px`;
    }

    function hashString(input) {
        let h = 0;
        const s = String(input || '');
        for (let i = 0; i < s.length; i++) {
            h = ((h << 5) - h) + s.charCodeAt(i);
            h |= 0;
        }
        return Math.abs(h);
    }

    function getChunkNoteAccent(note, indexHint = 0) {
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        const lightPalette = ['#4f7cff', '#8b5cf6', '#14b8a6', '#f59e0b', '#ef4444', '#0ea5e9'];
        const darkPalette = ['#8db4ff', '#b794f6', '#5eead4', '#fbbf24', '#fb7185', '#67e8f9'];
        const palette = isDark ? darkPalette : lightPalette;
        const idx = hashString(note && note.id ? note.id : indexHint) % palette.length;
        return palette[idx];
    }

    function clearChunkWordAnnotations(enDiv) {
        if (!enDiv) return;
        enDiv.querySelectorAll('.annotated, .annotated-start, .annotated-mid, .annotated-end, .annotated-single, .annotated-active, .annotated-active-start, .annotated-active-mid, .annotated-active-end, .annotated-active-single').forEach(el => {
            el.classList.remove('annotated', 'annotated-start', 'annotated-mid', 'annotated-end', 'annotated-single', 'annotated-active', 'annotated-active-start', 'annotated-active-mid', 'annotated-active-end', 'annotated-active-single');
            el.style.removeProperty('--annot-accent');
            el.removeAttribute('data-note-id');
        });
    }

    function markChunkWordsByNotes(enDiv, notes) {
        if (!enDiv) return;
        clearChunkWordAnnotations(enDiv);
        const sorted = [...(notes || [])]
            .filter(n => n && Number.isFinite(Number(n.startGlobal)) && Number.isFinite(Number(n.endGlobal)))
            .sort((a, b) => Number(a.startGlobal) - Number(b.startGlobal));
        sorted.forEach((n, idx) => {
            const start = Number(n.startGlobal);
            const end = Number(n.endGlobal);
            if (!Number.isFinite(start) || !Number.isFinite(end)) return;
            const accent = getChunkNoteAccent(n, idx);
            for (let i = start; i <= end; i++) {
                const span = enDiv.querySelector(`#word-${i}`);
                if (!span) continue;
                span.classList.add('annotated');
                span.style.setProperty('--annot-accent', accent);
                span.dataset.noteId = String(n.id || '');
                if (start === end) span.classList.add('annotated-single');
                else if (i === start) span.classList.add('annotated-start');
                else if (i === end) span.classList.add('annotated-end');
                else span.classList.add('annotated-mid');
            }
        });
    }

    function setChunkNoteHoverTarget(noteId) {
        document.querySelectorAll('.annotated-active, .annotated-active-start, .annotated-active-mid, .annotated-active-end, .annotated-active-single').forEach(el => {
            el.classList.remove('annotated-active', 'annotated-active-start', 'annotated-active-mid', 'annotated-active-end', 'annotated-active-single');
            el.style.removeProperty('--annot-accent');
        });
        activeChunkNoteId = noteId || '';
        if (!activeChunkNoteId) return;
        const note = chunkNotesMap[activeChunkNoteId];
        if (!note || !note.chunkRef) return;
        const block = getChunkBlockByRef(note.chunkRef);
        const enDiv = block ? block.querySelector('.chunk-en') : null;
        if (!enDiv) return;
        const start = Number(note.startGlobal);
        const end = Number(note.endGlobal);
        const accent = getChunkNoteAccent(note);
        if (!Number.isFinite(start) || !Number.isFinite(end)) return;
        for (let i = start; i <= end; i++) {
            const span = enDiv.querySelector(`#word-${i}`);
            if (!span) continue;
            span.classList.add('annotated-active');
            span.style.setProperty('--annot-accent', accent);
            if (start === end) span.classList.add('annotated-active-single');
            else if (i === start) span.classList.add('annotated-active-start');
            else if (i === end) span.classList.add('annotated-active-end');
            else span.classList.add('annotated-active-mid');
        }
    }

    // === Sentence notebook persistence lifecycle ===
    async function loadSentenceNotesForCurrentAudio() {
        const data = await loadFromDB(getSentenceNotesStorageKey());
        if (isPlainObjectRecord(data)) {
            allSentenceNotesByDoc = Object.fromEntries(
                Object.entries(data).map(([docId, notes]) => [
                    String(docId),
                    normalizeSentenceNotesScope(notes)
                ])
            );
        } else {
            allSentenceNotesByDoc = {};
        }
        currentDocId = buildCurrentSentenceDocId();
        await ensureLegacySentenceNotesForDoc(currentDocId);
        sentenceNotesMap = normalizeSentenceNotesScope(allSentenceNotesByDoc[currentDocId] || {});
    }

    function saveSentenceNotesDebounced() {
        persistSentenceNotesForCurrentDoc();
    }

    // Sentence notebook: data normalization + doc-scoped persistence
    function makeLegacySentenceNoteItemId(sentenceId, updatedAt = 0) {
        return `legacy_${String(sentenceId || 'sentence')}_${Number(updatedAt || 0).toString(36)}`;
    }

    function makeSentenceNoteItemId(sentenceId) {
        return `item_${String(sentenceId || 'sentence').replace(/[^a-z0-9_-]+/gi, '_')}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    }

    function normalizeSentenceNoteItem(sentenceId, item, fallbackItemId = '') {
        const source = item && typeof item === 'object' ? item : {};
        const createdAt = Number.isFinite(Number(source.createdAt))
            ? Number(source.createdAt)
            : (Number.isFinite(Number(source.updatedAt)) ? Number(source.updatedAt) : Date.now());
        const updatedAt = Number.isFinite(Number(source.updatedAt)) ? Number(source.updatedAt) : createdAt;
        return {
            itemId: String(source.itemId || fallbackItemId || makeLegacySentenceNoteItemId(sentenceId, updatedAt)),
            selectedText: typeof source.selectedText === 'string'
                ? source.selectedText
                : (typeof source.focusPhrase === 'string' ? source.focusPhrase : ''),
            noteBody: typeof source.noteBody === 'string'
                ? source.noteBody
                : (typeof source.note === 'string' ? source.note : ''),
            createdAt,
            updatedAt
        };
    }

    function normalizeSentenceNoteRecord(sentenceId, note) {
        const safeSentenceId = String(sentenceId || (note && note.sentenceId) || '');
        const source = note && typeof note === 'object' ? note : {};
        if (Array.isArray(source.items)) {
            return {
                sentenceId: safeSentenceId,
                items: source.items
                    .map((item, idx) => normalizeSentenceNoteItem(safeSentenceId, item, `migrated_${idx}`))
                    .filter(item => item.selectedText.trim() || item.noteBody.trim())
            };
        }
        const legacySelectedText = typeof source.focusPhrase === 'string' ? source.focusPhrase : '';
        const legacyNoteBody = typeof source.noteBody === 'string' ? source.noteBody : '';
        const legacyUpdatedAt = Number.isFinite(Number(source.updatedAt)) ? Number(source.updatedAt) : Date.now();
        const items = (legacySelectedText.trim() || legacyNoteBody.trim())
            ? [normalizeSentenceNoteItem(safeSentenceId, {
                itemId: makeLegacySentenceNoteItemId(safeSentenceId, legacyUpdatedAt),
                selectedText: legacySelectedText,
                noteBody: legacyNoteBody,
                createdAt: legacyUpdatedAt,
                updatedAt: legacyUpdatedAt
            })]
            : [];
        return {
            sentenceId: safeSentenceId,
            items
        };
    }

    function normalizeSentenceNotesScope(scope) {
        if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return {};
        return Object.fromEntries(
            Object.entries(scope).map(([sentenceId, note]) => [String(sentenceId), normalizeSentenceNoteRecord(sentenceId, note)])
        );
    }

    function getSentenceNoteRecord(sentenceId) {
        const safeSentenceId = String(sentenceId || '');
        if (!safeSentenceId) return null;
        const normalized = normalizeSentenceNoteRecord(safeSentenceId, sentenceNotesMap[safeSentenceId]);
        sentenceNotesMap[safeSentenceId] = normalized;
        return normalized;
    }

    function getSortedSentenceNoteItems(sentenceId) {
        const record = getSentenceNoteRecord(sentenceId);
        return record
            ? [...record.items].sort((a, b) => (a.createdAt - b.createdAt) || (a.updatedAt - b.updatedAt) || String(a.itemId).localeCompare(String(b.itemId)))
            : [];
    }

    function ensureLegacySentenceNotesForDoc(docId) {
        if (!docId || allSentenceNotesByDoc[docId]) return;
        return loadFromDB(getLegacySentenceNotesStorageKey()).then((legacy) => {
            if (isPlainObjectRecord(legacy)) {
                allSentenceNotesByDoc[docId] = normalizeSentenceNotesScope(legacy);
            }
        });
    }

    function persistSentenceNotebookNow() {
        persistSelectedSentenceNote();
        persistSentenceNotesForCurrentDoc();
    }

    function persistSentenceNotesForCurrentDoc() {
        if (!currentDocId) return;
        const cleaned = {};
        Object.entries(sentenceNotesMap || {}).forEach(([sentenceId, note]) => {
            const normalized = normalizeSentenceNoteRecord(sentenceId, note);
            if (!normalized.items.length) return;
            cleaned[String(sentenceId)] = normalized;
        });
        if (Object.keys(cleaned).length > 0) {
            allSentenceNotesByDoc[currentDocId] = cleaned;
        } else {
            delete allSentenceNotesByDoc[currentDocId];
        }
        saveToDB(getSentenceNotesStorageKey(), allSentenceNotesByDoc);
    }

    async function switchSentenceNotesDoc(transcriptSource = null) {
        persistSentenceNotebookNow();
        currentDocId = buildCurrentSentenceDocId(transcriptSource);
        await ensureLegacySentenceNotesForDoc(currentDocId);
        sentenceNotesMap = normalizeSentenceNotesScope(allSentenceNotesByDoc[currentDocId] || {});
        sentenceNoteDraft = null;
        notePreviewEditingItemId = '';
        notePreviewSavedItemId = '';
        selectedSentence = null;
        renderNotePreviewSidebar();
    }

    function getCurrentSentenceDocIdForExport() {
        return currentDocId || buildCurrentSentenceDocId();
    }

    function buildSentenceNotesExportSnapshot() {
        persistSentenceNotebookNow();
        return {
            docId: getCurrentSentenceDocIdForExport(),
            exportedAt: Date.now(),
            notes: normalizeSentenceNotesScope(sentenceNotesMap)
        };
    }

    function triggerSentenceNotesDownload(snapshot, filename) {
        const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    // === Import / export / restore shared helpers ===
    function persistSentenceNotebookBeforeContentSwitch() {
        persistSentenceNotebookNow();
    }

    function getFirstFileFromEvent(event) {
        return event && event.target && event.target.files ? event.target.files[0] : null;
    }

    function getCurrentAudioFilenameBase(fallback = 'audio') {
        return (currentAudioMeta && currentAudioMeta.name)
            ? currentAudioMeta.name.replace(/\.[^.]+$/, '')
            : fallback;
    }

    function applyCurrentAudioMeta(meta) {
        currentAudioMeta = meta;
        currentAudioKey = buildAudioKey(meta);
        chunkNoteDraftRestoreDone = false;
    }

    function markFileLoaded(labelEl, text = '已加载') {
        if (!labelEl) return;
        labelEl.classList.add('loaded');
        labelEl.innerText = text;
    }

    function isInputLikeTarget(target) {
        const tagName = target && target.tagName ? target.tagName : '';
        return tagName === 'INPUT' || tagName === 'TEXTAREA';
    }

    function scheduleSentenceFocusCapture() {
        setTimeout(() => { maybeCaptureSentenceFocusPhrase(); }, 0);
    }

    function readFileAsText(file, onText) {
        if (!file || typeof onText !== 'function') return;
        const reader = new FileReader();
        reader.onload = (evt) => {
            const text = evt && evt.target ? evt.target.result : '';
            onText(text);
        };
        reader.readAsText(file);
    }

    function setSelectedChunkNote(noteId) {
        selectedChunkNoteId = String(noteId || '');
        document.querySelectorAll('.chunk-note-tag.selected').forEach(el => el.classList.remove('selected'));
        if (!selectedChunkNoteId) return;
        const tag = getChunkNoteTagById(selectedChunkNoteId);
        if (tag) tag.classList.add('selected');
    }

    function closeChunkNoteDeleteDialog() {
        if (chunkNoteDeleteDialogEl) {
            chunkNoteDeleteDialogEl.remove();
            chunkNoteDeleteDialogEl = null;
        }
    }

    function openChunkNoteDeleteDialog(noteId) {
        const note = chunkNotesMap[String(noteId || '')];
        const tag = getChunkNoteTagById(String(noteId || ''));
        if (!note || !tag) return;
        closeChunkNoteDeleteDialog();
        const dialog = document.createElement('div');
        dialog.className = 'chunk-note-delete-dialog';
        dialog.innerHTML = `
          <div class="chunk-note-delete-title">确认删除这个备注？</div>
          <div class="chunk-note-delete-actions">
            <button type="button" class="chunk-note-delete-btn danger">删除</button>
            <button type="button" class="chunk-note-delete-btn">取消</button>
          </div>
        `;
        document.body.appendChild(dialog);
        chunkNoteDeleteDialogEl = dialog;
        const rect = tag.getBoundingClientRect();
        dialog.style.left = `${Math.max(12, Math.min(window.innerWidth - 240, rect.left))}px`;
        dialog.style.top = `${Math.max(12, rect.bottom + 10)}px`;
        const title = dialog.querySelector('.chunk-note-delete-title');
        if (title) {
            title.addEventListener('mousedown', (e) => {
                e.preventDefault();
                const sx = e.clientX;
                const sy = e.clientY;
                const dl = parseFloat(dialog.style.left) || 0;
                const dt = parseFloat(dialog.style.top) || 0;
                const move = (ev) => {
                    dialog.style.left = `${dl + ev.clientX - sx}px`;
                    dialog.style.top = `${dt + ev.clientY - sy}px`;
                };
                const up = () => {
                    document.removeEventListener('mousemove', move);
                    document.removeEventListener('mouseup', up);
                };
                document.addEventListener('mousemove', move);
                document.addEventListener('mouseup', up);
            });
        }
        const [delBtn, cancelBtn] = dialog.querySelectorAll('.chunk-note-delete-btn');
        if (delBtn) delBtn.addEventListener('click', () => {
            delete chunkNotesMap[note.id];
            closeChunkNoteDeleteDialog();
            setSelectedChunkNote('');
            saveChunkNotesDebounced();
            refreshChunkNoteForChunkRef(note.chunkRef);
        });
        if (cancelBtn) cancelBtn.addEventListener('click', () => {
            closeChunkNoteDeleteDialog();
        });
    }

    function closeChunkNoteExportDialog() {
        if (chunkNoteExportDialogKeydownHandler) {
            document.removeEventListener('keydown', chunkNoteExportDialogKeydownHandler, true);
            chunkNoteExportDialogKeydownHandler = null;
        }
        if (chunkNoteExportDialogEl) {
            chunkNoteExportDialogEl.remove();
            chunkNoteExportDialogEl = null;
        }
    }

    function supportsChunkNotesDirectOverwrite() {
        return typeof window.showSaveFilePicker === 'function';
    }

    function triggerChunkNotesDownload(snapshot, filename) {
        const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    async function writeChunkNotesToHandle(handle, snapshot) {
        const writable = await handle.createWritable();
        await writable.write(JSON.stringify(snapshot, null, 2));
        await writable.close();
    }

    async function saveChunkNotesAs(snapshot, suggestedName) {
        if (!supportsChunkNotesDirectOverwrite()) {
            triggerChunkNotesDownload(snapshot, suggestedName);
            chunkNotesFileHandle = null;
            chunkNotesFileHandleAudioKey = '';
            chunkNotesFileName = suggestedName;
            return;
        }
        const handle = await window.showSaveFilePicker({
            suggestedName,
            types: [{ description: 'JSON Files', accept: { 'application/json': ['.json'] } }]
        });
        await writeChunkNotesToHandle(handle, snapshot);
        chunkNotesFileHandle = handle;
        chunkNotesFileHandleAudioKey = currentAudioKey || 'default-audio';
        chunkNotesFileName = handle.name || suggestedName;
    }

    function openChunkNotesExportConfirmDialog(fileName, onSaveAs, onOverwrite) {
        closeChunkNoteExportDialog();
        const dialog = document.createElement('div');
        dialog.className = 'chunk-note-delete-dialog';
        dialog.innerHTML = `
          <div class="chunk-note-delete-title">检测到已保存文件，是否覆盖？</div>
          <div class="chunk-note-export-hint">${fileName || 'chunk_notes.json'}</div>
          <div class="chunk-note-delete-actions">
            <button type="button" class="chunk-note-delete-btn">另存为</button>
            <button type="button" class="chunk-note-delete-btn primary">确定覆盖</button>
          </div>
        `;
        document.body.appendChild(dialog);
        chunkNoteExportDialogEl = dialog;

        const left = Math.max(12, Math.min(window.innerWidth - 280, (window.innerWidth - 280) / 2));
        const top = Math.max(12, Math.min(window.innerHeight - 140, (window.innerHeight - 140) / 2));
        dialog.style.left = `${left}px`;
        dialog.style.top = `${top}px`;

        const [saveAsBtn, overwriteBtn] = dialog.querySelectorAll('.chunk-note-delete-btn');
        if (saveAsBtn) {
            saveAsBtn.addEventListener('click', async () => {
                closeChunkNoteExportDialog();
                await onSaveAs();
            });
        }
        if (overwriteBtn) {
            overwriteBtn.addEventListener('click', async () => {
                closeChunkNoteExportDialog();
                await onOverwrite();
            });
            overwriteBtn.focus();
        }

        chunkNoteExportDialogKeydownHandler = (e) => {
            if (!chunkNoteExportDialogEl) return;
            if (e.key === 'Enter') {
                e.preventDefault();
                if (overwriteBtn) overwriteBtn.click();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                closeChunkNoteExportDialog();
            }
        };
        document.addEventListener('keydown', chunkNoteExportDialogKeydownHandler, true);
    }

    function clearChunkNoteConnectors() {
        if (chunkNoteSvgLayer) chunkNoteSvgLayer.innerHTML = '';
    }

    function getChunkWordSpan(note) {
        if (!note || !note.chunkRef || !Number.isFinite(Number(note.startGlobal))) return null;
        const block = getChunkBlockByRef(note.chunkRef);
        if (!block) return null;
        const enDiv = block.querySelector('.chunk-en');
        if (!enDiv) return null;
        return enDiv.querySelector(`#word-${Number(note.startGlobal)}`);
    }

    function getChunkNoteTagById(noteId) {
        return document.getElementById(`chunk-note-tag-${noteId}`);
    }

    function ensureChunkNoteOverlayLayers() {
        if (!mainAppArea) return;
        if (chunkNoteSvgLayer && chunkNoteSvgLayer.parentElement !== mainAppArea) {
            mainAppArea.appendChild(chunkNoteSvgLayer);
        }
        if (!chunkNoteLayer) {
            chunkNoteLayer = document.createElement('div');
            chunkNoteLayer.id = 'chunk-note-layer';
        }
        if (chunkNoteLayer.parentElement !== mainAppArea) {
            mainAppArea.appendChild(chunkNoteLayer);
        }
        if (chunkNoteSvgLayer && chunkNoteLayer && chunkNoteSvgLayer.nextSibling !== chunkNoteLayer) {
            mainAppArea.insertBefore(chunkNoteSvgLayer, chunkNoteLayer);
        }
        syncChunkNoteOverlaySize();
    }

    function rectToMainAreaSpace(rect) {
        if (!mainAppArea) {
            return {
                left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
                width: rect.width, height: rect.height
            };
        }
        const mainRect = mainAppArea.getBoundingClientRect();
        return {
            left: rect.left - mainRect.left + mainAppArea.scrollLeft,
            top: rect.top - mainRect.top + mainAppArea.scrollTop,
            right: rect.right - mainRect.left + mainAppArea.scrollLeft,
            bottom: rect.bottom - mainRect.top + mainAppArea.scrollTop,
            width: rect.width,
            height: rect.height
        };
    }

    function pointToMainAreaSpace(clientX, clientY) {
        if (!mainAppArea) return { x: clientX, y: clientY };
        const mainRect = mainAppArea.getBoundingClientRect();
        return {
            x: clientX - mainRect.left + mainAppArea.scrollLeft,
            y: clientY - mainRect.top + mainAppArea.scrollTop
        };
    }

    function syncChunkNoteOverlaySize() {
        if (!mainAppArea) return;
        const w = Math.max(mainAppArea.clientWidth, mainAppArea.scrollWidth);
        const h = Math.max(mainAppArea.clientHeight, mainAppArea.scrollHeight);
        if (chunkNoteLayer) {
            chunkNoteLayer.style.width = `${w}px`;
            chunkNoteLayer.style.height = `${h}px`;
        }
        if (chunkNoteSvgLayer) {
            chunkNoteSvgLayer.style.width = `${w}px`;
            chunkNoteSvgLayer.style.height = `${h}px`;
            chunkNoteSvgLayer.setAttribute('width', String(w));
            chunkNoteSvgLayer.setAttribute('height', String(h));
        }
    }

    function clearChunkNoteDraft() {
        try {
            localStorage.removeItem(getChunkNoteDraftStorageKey());
        } catch (err) {}
    }

    function persistChunkNoteDraft(immediate = false) {
        if (!notePopoverCtx || !chunkNoteModalInputEl) return;
        const text = String(chunkNoteModalInputEl.value || '');
        const trimmed = text.trim();
        if (!trimmed) {
            clearChunkNoteDraft();
            return;
        }
        const modalRect = chunkNoteModalEl ? chunkNoteModalEl.getBoundingClientRect() : null;
        const payload = {
            version: 1,
            audioKey: currentAudioKey || 'default-audio',
            updatedAt: Date.now(),
            ctx: {
                noteId: String(notePopoverCtx.noteId || ''),
                chunkRef: String(notePopoverCtx.chunkRef || ''),
                chunkIdx: Number(notePopoverCtx.chunkIdx || -1),
                startGlobal: Number(notePopoverCtx.startGlobal),
                endGlobal: Number(notePopoverCtx.endGlobal),
                selectedText: String(notePopoverCtx.selectedText || '')
            },
            text,
            modal: modalRect ? {
                left: Number(modalRect.left),
                top: Number(modalRect.top),
                width: Number(modalRect.width),
                height: Number(modalRect.height)
            } : null
        };
        const write = () => {
            try {
                localStorage.setItem(getChunkNoteDraftStorageKey(), JSON.stringify(payload));
            } catch (err) {}
        };
        if (immediate) write();
        else {
            if (chunkNoteDraftSaveTimer) clearTimeout(chunkNoteDraftSaveTimer);
            chunkNoteDraftSaveTimer = setTimeout(write, 120);
        }
    }

    function getRangeAnchorRectByGlobals(chunkRef, startGlobal, endGlobal) {
        const block = getChunkBlockByRef(chunkRef);
        if (!block) return null;
        const enDiv = block.querySelector('.chunk-en');
        if (!enDiv) return null;
        const startSpan = enDiv.querySelector(`#word-${startGlobal}`);
        const endSpan = enDiv.querySelector(`#word-${endGlobal}`);
        if (!startSpan || !endSpan) return null;
        const a = startSpan.getBoundingClientRect();
        const b = endSpan.getBoundingClientRect();
        const left = Math.min(a.left, b.left);
        const top = Math.min(a.top, b.top);
        const right = Math.max(a.right, b.right);
        const bottom = Math.max(a.bottom, b.bottom);
        return {
            left, top, right, bottom,
            width: Math.max(0, right - left),
            height: Math.max(0, bottom - top)
        };
    }

    function tryRestoreChunkNoteDraft() {
        if (chunkNoteDraftRestoreDone) return;
        if (!isChunkMode || !hasAiChunkData) return;
        chunkNoteDraftRestoreDone = true;
        let raw = null;
        try {
            raw = localStorage.getItem(getChunkNoteDraftStorageKey());
        } catch (err) {}
        if (!raw) return;
        let parsed = null;
        try {
            parsed = JSON.parse(raw);
        } catch (err) {
            clearChunkNoteDraft();
            return;
        }
        if (!parsed || typeof parsed !== 'object' || !parsed.ctx) return;
        const ctxRaw = parsed.ctx || {};
        const chunkRef = String(ctxRaw.chunkRef || '');
        let noteId = String(ctxRaw.noteId || '');
        const startGlobal = Number(ctxRaw.startGlobal);
        const endGlobal = Number(ctxRaw.endGlobal);
        if (!chunkRef || !Number.isFinite(startGlobal) || !Number.isFinite(endGlobal)) {
            clearChunkNoteDraft();
            return;
        }
        const anchorRect = getRangeAnchorRectByGlobals(chunkRef, startGlobal, endGlobal);
        if (!anchorRect) return;
        if (!noteId) noteId = makeSelectionNoteBaseId(chunkRef, startGlobal, endGlobal);
        const existing = chunkNotesMap[noteId];
        const block = getChunkBlockByRef(chunkRef);
        const enDiv = block ? block.querySelector('.chunk-en') : null;
        let selectedText = String(ctxRaw.selectedText || '');
        if (!selectedText && enDiv) {
            const arr = [];
            for (let i = startGlobal; i <= endGlobal; i++) {
                const span = enDiv.querySelector(`#word-${i}`);
                if (span && span.textContent) arr.push(span.textContent.trim());
            }
            selectedText = arr.join(' ').replace(/\s+/g, ' ').trim();
        }
        const ctx = {
            chunkRef,
            noteId,
            chunkIdx: Number(block ? (block.dataset.chunkIdx || -1) : (ctxRaw.chunkIdx || -1)),
            startGlobal,
            endGlobal,
            selectedText,
            initialNote: String(parsed.text || existing?.note || ''),
            noteExists: !!existing,
            anchorRect
        };
        openChunkNotePopover(ctx);
        if (chunkNoteModalInputEl) {
            chunkNoteModalInputEl.value = String(parsed.text || '');
            chunkNoteModalInputEl.focus();
            chunkNoteModalInputEl.setSelectionRange(chunkNoteModalInputEl.value.length, chunkNoteModalInputEl.value.length);
        }
        if (chunkNoteModalEl && parsed.modal && typeof parsed.modal === 'object') {
            const left = Number(parsed.modal.left);
            const top = Number(parsed.modal.top);
            const width = Number(parsed.modal.width);
            const height = Number(parsed.modal.height);
            if (Number.isFinite(left) && Number.isFinite(top)) {
                chunkNoteModalEl.style.left = `${left}px`;
                chunkNoteModalEl.style.top = `${top}px`;
            }
            if (Number.isFinite(width) && width >= 120) chunkNoteModalEl.style.width = `${width}px`;
            if (Number.isFinite(height) && height >= 40) chunkNoteModalEl.style.height = `${height}px`;
        }
    }

    function getChunkNoteLayoutBase() {
        const minW = 40;
        const preferredW = Math.max(minW, parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--chunk-note-width')) || 260);
        const minH = Math.max(18, parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--chunk-note-min-height')) || 18);
        const margin = 12;
        return { minW, preferredW, minH, margin };
    }

    function ensureChunkNoteLayout(note, sourceRect, tagRect = null) {
        const { minW, preferredW, minH, margin } = getChunkNoteLayoutBase();
        const areaW = mainAppArea ? Math.max(mainAppArea.clientWidth, mainAppArea.scrollWidth) : window.innerWidth;
        const areaH = mainAppArea ? Math.max(mainAppArea.clientHeight, mainAppArea.scrollHeight) : window.innerHeight;
        if (Number.isFinite(Number(note.w)) && Number(note.w) < minW) note.w = minW;
        if (Number.isFinite(Number(note.h)) && (Math.abs(Number(note.h) - 44) < 0.1 || Math.abs(Number(note.h) - 40) < 0.1 || Math.abs(Number(note.h) - 36) < 0.1)) {
            note.h = minH;
        }
        if (Number.isFinite(Number(note.h)) && Number(note.h) < minH) note.h = minH;

        const currentW = tagRect && Number.isFinite(tagRect.width) && tagRect.width > 0
            ? tagRect.width
            : (Number.isFinite(Number(note.w)) ? Number(note.w) : Math.min(preferredW, areaW - margin * 2));
        const currentH = tagRect && Number.isFinite(tagRect.height) && tagRect.height > 0
            ? tagRect.height
            : (Number.isFinite(Number(note.h)) ? Number(note.h) : minH);
        if (!Number.isFinite(Number(note.w))) note.w = currentW;
        if (!Number.isFinite(Number(note.h))) note.h = currentH;
        const defaultX = Math.min(areaW - currentW - margin, Math.max(margin, sourceRect.right + 20));
        const defaultY = Math.min(areaH - currentH - margin, Math.max(margin, sourceRect.top - 4));

        if (!Number.isFinite(Number(note.offsetX)) || !Number.isFinite(Number(note.offsetY))) {
            if (Number.isFinite(Number(note.x)) && Number.isFinite(Number(note.y))) {
                if (note.coordSpace !== 'main') {
                    const legacyPos = pointToMainAreaSpace(Number(note.x), Number(note.y));
                    note.x = legacyPos.x;
                    note.y = legacyPos.y;
                }
                note.offsetX = Number(note.x) - sourceRect.left;
                note.offsetY = Number(note.y) - sourceRect.top;
            } else {
                note.offsetX = defaultX - sourceRect.left;
                note.offsetY = defaultY - sourceRect.top;
            }
        }

        const rawX = sourceRect.left + Number(note.offsetX);
        const rawY = sourceRect.top + Number(note.offsetY);
        const nextX = Math.max(margin, Math.min(rawX, areaW - currentW - margin));
        const nextY = Math.max(margin, Math.min(rawY, areaH - currentH - margin));
        note.x = nextX;
        note.y = nextY;
        note.offsetX = nextX - sourceRect.left;
        note.offsetY = nextY - sourceRect.top;
        note.coordSpace = 'main';
    }

    function syncChunkNoteTagToAnchor(note, tag) {
        if (!note || !tag) return;
        const source = getChunkWordSpan(note);
        if (!source) return;
        const sourceRect = rectToMainAreaSpace(source.getBoundingClientRect());
        const tagRect = rectToMainAreaSpace(tag.getBoundingClientRect());
        ensureChunkNoteLayout(note, sourceRect, tagRect);
        tag.style.left = `${note.x}px`;
        tag.style.top = `${note.y}px`;
    }

    function refreshChunkNoteTagPositions() {
        if (!isChunkMode || !chunkNoteVisible) return;
        ensureChunkNoteOverlayLayers();
        syncChunkNoteOverlaySize();
        Object.values(chunkNotesMap).forEach(note => {
            if (!note || !note.id) return;
            const tag = getChunkNoteTagById(note.id);
            if (!tag) return;
            syncChunkNoteTagToAnchor(note, tag);
        });
    }

    function scheduleChunkNoteLayoutRefresh() {
        if (chunkNoteLayoutRaf) return;
        chunkNoteLayoutRaf = requestAnimationFrame(() => {
            chunkNoteLayoutRaf = 0;
            refreshChunkNoteTagPositions();
            redrawAllChunkNoteConnectors();
        });
    }

    function applyChunkNoteTextStyle(textEl, note, options = {}) {
        if (!textEl) return;
        const tag = textEl.closest('.chunk-note-tag');
        const color = (note && note.color) || getComputedStyle(document.documentElement).getPropertyValue('--chunk-note-color').trim() || '#4b5563';
        textEl.style.color = color;
        if (!tag) return;
        const layout = buildChunkNoteLayout(
            note || { note: textEl.textContent || '' },
            tag.offsetWidth || parseFloat(tag.style.width) || 0,
            tag.offsetHeight || parseFloat(tag.style.height) || 0
        );
        textEl.style.fontSize = `${layout.fontSize}px`;
        textEl.style.lineHeight = `${layout.lineHeight}px`;
    }

    function getChunkNoteWrapTokens(text) {
        const t = String(text || '');
        if (!t) return [];
        // Keep whitespaces as tokens and split CJK/continuous text into chars for better vertical fitting.
        if (/\s/.test(t)) return t.split(/(\s+)/).filter(Boolean);
        return Array.from(t);
    }

    function splitTokenToFitWidth(ctx, token, maxWidth) {
        if (!token) return [''];
        if (ctx.measureText(token).width <= maxWidth) return [token];
        const parts = [];
        let buf = '';
        for (const ch of Array.from(token)) {
            const candidate = buf + ch;
            if (buf && ctx.measureText(candidate).width > maxWidth) {
                parts.push(buf);
                buf = ch;
            } else {
                buf = candidate;
            }
        }
        if (buf) parts.push(buf);
        return parts.length ? parts : [token];
    }

    function wrapChunkNoteTextForCanvas(ctx, text, maxWidth) {
        const tokens = getChunkNoteWrapTokens(text);
        if (!tokens.length) return [''];
        const lines = [];
        let line = '';
        tokens.forEach((tkRaw) => {
            const tkParts = splitTokenToFitWidth(ctx, tkRaw, maxWidth);
            tkParts.forEach((tk) => {
                const candidate = line + tk;
                if (!line || ctx.measureText(candidate).width <= maxWidth) {
                    line = candidate;
                } else {
                    lines.push(line);
                    line = tk.trimStart();
                }
            });
        });
        if (line) lines.push(line);
        return lines.length ? lines : [''];
    }

    function truncateCanvasLine(ctx, text, maxWidth) {
        const src = String(text || '');
        if (!src) return '';
        if (ctx.measureText(src).width <= maxWidth) return src;
        const ellipsis = '…';
        let lo = 0;
        let hi = src.length;
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            const candidate = src.slice(0, mid) + ellipsis;
            if (ctx.measureText(candidate).width <= maxWidth) lo = mid;
            else hi = mid - 1;
        }
        return src.slice(0, Math.max(0, lo)) + ellipsis;
    }

    function renderChunkNoteImage(tag, note) {
        if (!tag) return;
        const imgEl = tag.querySelector('.chunk-note-image');
        const textEl = tag.querySelector('.chunk-note-text');
        if (!imgEl || !textEl) return;
        if (tag.classList.contains('editing')) {
            tag.classList.remove('image-mode');
            imgEl.removeAttribute('src');
            return;
        }
        const w = Math.max(1, Math.round(tag.clientWidth || parseFloat(tag.style.width) || 1));
        const h = Math.max(1, Math.round(tag.clientHeight || parseFloat(tag.style.height) || 1));
        const text = String((note && note.note) || textEl.textContent || '').trim();
        if (!text) {
            imgEl.removeAttribute('src');
            tag.classList.remove('image-mode');
            return;
        }

        const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(w * dpr));
        canvas.height = Math.max(1, Math.round(h * dpr));
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, w, h);

        const color = (note && note.color) || getComputedStyle(document.documentElement).getPropertyValue('--chunk-note-color').trim() || '#4b5563';
        const layout = buildChunkNoteLayout(note || { note: text }, w, h);

        ctx.fillStyle = color;
        ctx.textBaseline = 'top';
        ctx.font = `500 ${layout.fontSize}px ${getChunkNoteMeasureFont()}`;
        const maxLines = Math.max(1, Math.floor(layout.maxTextH / layout.lineHeight));
        const drawLines = layout.lines.slice(0, maxLines);
        const hasMore = layout.lines.length > maxLines;
        if (hasMore && drawLines.length > 0) {
            drawLines[drawLines.length - 1] = truncateCanvasLine(ctx, drawLines[drawLines.length - 1], layout.maxTextW);
        }
        const usedH = drawLines.length * layout.lineHeight;
        const startY = Math.max(layout.padY, Math.floor((h - usedH) / 2));
        drawLines.forEach((ln, idx) => {
            ctx.fillText(ln, layout.padX, startY + idx * layout.lineHeight, layout.maxTextW);
        });
        imgEl.src = canvas.toDataURL('image/png');
        tag.classList.add('image-mode');
    }

    function updateChunkNoteTagCompactState(tag) {
        if (!tag) return;
        const w = tag.offsetWidth || parseFloat(tag.style.width) || 0;
        const h = tag.offsetHeight || parseFloat(tag.style.height) || 0;
        tag.classList.toggle('compact', w < 82 || h < 32);
    }

    function makeChunkNoteTagDraggable(tag, note) {
        if (!tag) return;
        tag.addEventListener('mousedown', (e) => {
            if (e.target.closest('.chunk-note-resize-handle')) return;
            if (tag.classList.contains('editing') && !e.target.closest('.chunk-note-drag-handle')) return;
            const sx = e.clientX;
            const sy = e.clientY;
            const sl = parseFloat(tag.style.left) || 0;
            const st = parseFloat(tag.style.top) || 0;
            let dragging = false;
            let lastDx = 0;
            let lastDy = 0;
            let rafId = 0;
            const paintDrag = () => {
                rafId = 0;
                tag.style.transform = `translate3d(${lastDx}px, ${lastDy}px, 0)`;
                scheduleChunkNoteConnectorRedraw();
            };
            const move = (ev) => {
                const dx = ev.clientX - sx;
                const dy = ev.clientY - sy;
                if (!dragging && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
                dragging = true;
                document.body.style.userSelect = 'none';
                tag.classList.add('dragging');
                lastDx = dx;
                lastDy = dy;
                if (!rafId) rafId = requestAnimationFrame(paintDrag);
            };
            const up = () => {
                document.body.style.userSelect = '';
                document.removeEventListener('mousemove', move);
                document.removeEventListener('mouseup', up);
                if (rafId) {
                    cancelAnimationFrame(rafId);
                    rafId = 0;
                }
                if (dragging) {
                    const nx = sl + lastDx;
                    const ny = st + lastDy;
                    tag.style.transform = '';
                    tag.style.left = `${nx}px`;
                    tag.style.top = `${ny}px`;
                    tag.classList.remove('dragging');
                    updateChunkNoteTagCompactState(tag);
                    note.x = nx;
                    note.y = ny;
                    note.coordSpace = 'main';
                    const source = getChunkWordSpan(note);
                    if (source) {
                        const sr = rectToMainAreaSpace(source.getBoundingClientRect());
                        note.offsetX = nx - sr.left;
                        note.offsetY = ny - sr.top;
                    }
                    scheduleChunkNoteConnectorRedraw();
                    saveChunkNotesDebounced();
                } else {
                    tag.classList.remove('dragging');
                }
            };
            document.addEventListener('mousemove', move);
            document.addEventListener('mouseup', up);
        });
    }

    function makeChunkNoteTagResizable(tag, note) {
        if (!tag) return;
        const handle = tag.querySelector('.chunk-note-resize-handle');
        if (!handle) return;
        handle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            document.body.style.userSelect = 'none';
            const sx = e.clientX;
            const sy = e.clientY;
            const rect = tag.getBoundingClientRect();
            const sw = rect.width;
            const sh = rect.height;
            const baseLayout = getChunkNoteLayoutBase();
            const baseMinW = Math.max(44, baseLayout.minW || 40);
            const baseMinH = Math.max(20, baseLayout.minH || 18);
            let lastValidW = sw;
            let lastValidH = sh;
            let pendingW = sw;
            let pendingH = sh;
            let rafId = 0;
            const wasImageMode = tag.classList.contains('image-mode');
            if (wasImageMode) tag.classList.remove('image-mode');
            const paintResize = () => {
                rafId = 0;
                const candidateW = Math.max(baseMinW, pendingW);
                const candidateH = Math.max(baseMinH, pendingH);
                const fits = canChunkNoteTextFitMinReadable(note, candidateW, candidateH);
                if (fits) {
                    lastValidW = candidateW;
                    lastValidH = candidateH;
                }
                tag.style.width = `${lastValidW}px`;
                tag.style.height = `${lastValidH}px`;
                updateChunkNoteTagCompactState(tag);
                const textEl = tag.querySelector('.chunk-note-text');
                if (textEl && !tag.classList.contains('editing')) {
                    applyChunkNoteTextStyle(textEl, note, { forceFit: true, fastFit: true });
                }
                scheduleChunkNoteConnectorRedraw();
            };
            const move = (ev) => {
                pendingW = Math.max(baseMinW, sw + ev.clientX - sx);
                pendingH = Math.max(baseMinH, sh + ev.clientY - sy);
                if (!rafId) rafId = requestAnimationFrame(paintResize);
            };
            const up = () => {
                document.body.style.userSelect = '';
                document.removeEventListener('mousemove', move);
                document.removeEventListener('mouseup', up);
                if (rafId) {
                    cancelAnimationFrame(rafId);
                    rafId = 0;
                }
                note.w = Math.max(baseMinW, lastValidW);
                note.h = Math.max(baseMinH, lastValidH);
                note.autoSize = false;
                tag.style.width = `${note.w}px`;
                tag.style.height = `${note.h}px`;
                const textEl = tag.querySelector('.chunk-note-text');
                if (textEl && !tag.classList.contains('editing')) applyChunkNoteTextStyle(textEl, note, { forceFit: true });
                if (!tag.classList.contains('editing')) {
                    if (wasImageMode) tag.classList.add('image-mode');
                    renderChunkNoteImage(tag, note);
                }
                scheduleChunkNoteConnectorRedraw();
                saveChunkNotesDebounced();
            };
            document.addEventListener('mousemove', move);
            document.addEventListener('mouseup', up);
        });
    }

    function enableChunkNoteInlineEdit(tag, note) {
        if (!tag) return;
        const textEl = tag.querySelector('.chunk-note-text');
        const dragHandle = tag.querySelector('.chunk-note-drag-handle');
        if (!textEl) return;
        tag.addEventListener('dblclick', (e) => {
            if (e.target.closest('.chunk-note-resize-handle')) return;
            const originalText = String(note.note || '').trim();
            // Preserve the current visual size; editing should not force a larger box.
            const rect = tag.getBoundingClientRect();
            if (!Number.isFinite(Number(note.w))) note.w = Math.max(40, Math.round(rect.width));
            if (!Number.isFinite(Number(note.h))) note.h = Math.max(18, Math.round(rect.height));
            const savedW = Math.max(40, Number(note.w) || Math.round(rect.width));
            const savedH = Math.max(18, Number(note.h) || Math.round(rect.height));
            const editW = savedW;
            const editH = savedH;
            tag.style.width = `${editW}px`;
            tag.style.height = `${editH}px`;
            updateChunkNoteTagCompactState(tag);
            tag.classList.add('editing');
            tag.classList.remove('image-mode');
            textEl.contentEditable = 'true';
            applyChunkNoteTextStyle(textEl, note, { forceFit: true, fastFit: true });
            textEl.focus();
            const range = document.createRange();
            range.selectNodeContents(textEl);
            const sel = window.getSelection();
            if (sel) {
                sel.removeAllRanges();
                sel.addRange(range);
            }
            const finish = (cancel = false) => {
                if (!tag.classList.contains('editing')) return;
                if (cancel) textEl.textContent = note.note || '';
                else {
                    const nextText = (textEl.textContent || '').trim();
                    if (!nextText) {
                        delete chunkNotesMap[note.id];
                        saveChunkNotesDebounced();
                        refreshChunkNoteForChunkRef(note.chunkRef);
                        textEl.contentEditable = 'false';
                        tag.classList.remove('editing');
                        textEl.removeEventListener('input', onInput);
                        textEl.removeEventListener('blur', onBlur);
                        textEl.removeEventListener('keydown', onKeydown);
                        return;
                    }
                    const textChanged = nextText !== originalText;
                    if (textChanged) {
                        note.note = nextText;
                        if (note.autoSize !== false) applyChunkNoteAutoSize(note);
                    }
                }
                textEl.contentEditable = 'false';
                tag.classList.remove('editing');
                tag.classList.add('image-mode');
                tag.style.width = `${Math.max(40, Number(note.w) || savedW)}px`;
                tag.style.height = `${Math.max(18, Number(note.h) || savedH)}px`;
                updateChunkNoteTagCompactState(tag);
                textEl.scrollTop = 0;
                applyChunkNoteTextStyle(textEl, note, { forceFit: true, fastFit: true });
                renderChunkNoteImage(tag, note);
                saveChunkNotesDebounced();
                scheduleChunkNoteConnectorRedraw();
                textEl.removeEventListener('input', onInput);
                textEl.removeEventListener('blur', onBlur);
                textEl.removeEventListener('keydown', onKeydown);
                tag.__finishChunkNoteEdit = null;
            };
            const onInput = () => {
                if (!tag.classList.contains('editing')) return;
                const nextText = (textEl.textContent || '').trim();
                if (note.autoSize !== false) {
                    const { minW, minH } = getChunkNoteLayoutBase();
                    const maxW = Math.max(minW, parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--chunk-note-width')) || 260);
                    const box = measureChunkNoteTextBox(nextText, minW, minH, maxW);
                    tag.style.width = `${box.width}px`;
                    tag.style.height = `${box.height}px`;
                    updateChunkNoteTagCompactState(tag);
                }
                applyChunkNoteTextStyle(textEl, { ...note, note: nextText || note.note });
                scheduleChunkNoteConnectorRedraw();
            };
            const onBlur = () => finish(false);
            const onKeydown = (ev) => {
                if (ev.key === 'Enter' && !ev.shiftKey) {
                    ev.preventDefault();
                    textEl.blur();
                } else if (ev.key === 'Escape') {
                    ev.preventDefault();
                    finish(true);
                }
            };
            textEl.addEventListener('input', onInput);
            textEl.addEventListener('blur', onBlur);
            textEl.addEventListener('keydown', onKeydown);
            tag.__finishChunkNoteEdit = finish;
        });
        if (dragHandle) {
            dragHandle.title = '拖拽';
        }
    }

    function spawnChunkNoteTag(note) {
        if (!note || !note.id || !note.note) return;
        ensureChunkNoteOverlayLayers();
        const source = getChunkWordSpan(note);
        const sourceRect = source ? rectToMainAreaSpace(source.getBoundingClientRect()) : {
            left: 12, top: 12, right: 12, bottom: 12, width: 0, height: 0
        };
        if (note.autoSize !== false) applyChunkNoteAutoSize(note);
        ensureChunkNoteLayout(note, sourceRect);

        const tag = document.createElement('div');
        tag.className = 'chunk-note-tag';
        tag.id = `chunk-note-tag-${note.id}`;
        tag.dataset.noteId = note.id;
        tag.style.setProperty('--note-accent', getChunkNoteAccent(note));
        tag.style.left = `${note.x}px`;
        tag.style.top = `${note.y}px`;
        const { minW, minH } = getChunkNoteLayoutBase();
        tag.style.width = `${Math.max(minW, Number(note.w) || minW)}px`;
        tag.style.height = `${Math.max(minH, Number(note.h) || minH)}px`;
        updateChunkNoteTagCompactState(tag);
        tag.innerHTML = `
          <img class="chunk-note-image" alt="" aria-hidden="true" />
          <span class="chunk-note-drag-handle">&#x283F;</span>
          <span class="chunk-note-text"></span>
          <div class="chunk-note-resize-handle"></div>
        `;
        const textEl = tag.querySelector('.chunk-note-text');
        if (textEl) textEl.textContent = note.note || '';
        makeChunkNoteTagDraggable(tag, note);
        makeChunkNoteTagResizable(tag, note);
        enableChunkNoteInlineEdit(tag, note);
        tag.addEventListener('mousedown', (e) => {
            if (e.target.closest('.chunk-note-resize-handle')) return;
            setSelectedChunkNote(note.id);
            closeChunkNoteDeleteDialog();
        });
        tag.addEventListener('mouseenter', () => {
            setChunkNoteHoverTarget(note.id);
            scheduleChunkNoteConnectorRedraw();
        });
        tag.addEventListener('mouseleave', () => {
            setChunkNoteHoverTarget('');
            scheduleChunkNoteConnectorRedraw();
        });
        (chunkNoteLayer || mainAppArea || document.body).appendChild(tag);
        if (source) syncChunkNoteTagToAnchor(note, tag);
        if (textEl) applyChunkNoteTextStyle(textEl, note, { forceFit: true });
        renderChunkNoteImage(tag, note);
    }

    function renderAllChunkNoteTags() {
        setChunkNoteHoverTarget('');
        setSelectedChunkNote('');
        closeChunkNoteDeleteDialog();
        document.querySelectorAll('.chunk-note-tag').forEach(el => el.remove());
        if (!isChunkMode || !chunkNoteVisible) return;
        Object.values(chunkNotesMap)
            .filter(n => n && n.note && String(n.note).trim())
            .sort((a, b) => (a.chunkIdx - b.chunkIdx) || (a.startGlobal - b.startGlobal))
            .forEach(spawnChunkNoteTag);
        scheduleChunkNoteLayoutRefresh();
    }

    function drawChunkNoteConnector(note) {
        if (!chunkNoteSvgLayer || !note || !note.id || !note.chunkRef) return;
        if (!activeChunkNoteId || activeChunkNoteId !== note.id) return;
        const source = getChunkWordSpan(note);
        const tag = getChunkNoteTagById(note.id);
        if (!source || !tag) return;
        const s = rectToMainAreaSpace(source.getBoundingClientRect());
        const t = rectToMainAreaSpace(tag.getBoundingClientRect());
        if (s.width <= 0 || t.width <= 0) return;

        const x1 = s.left + (s.width / 2);
        const y1 = s.bottom;
        const x2 = t.left + (t.width / 2);
        const y2 = t.top;
        const midY = (y1 + y2) / 2;
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('class', 'chunk-note-connector');
        path.style.opacity = '1';
        path.setAttribute('d', `M${x1},${y1} C${x1},${midY} ${x2},${midY} ${x2},${y2}`);
        chunkNoteSvgLayer.appendChild(path);
    }

    function redrawAllChunkNoteConnectors() {
        clearChunkNoteConnectors();
        if (!isChunkMode || !chunkNoteVisible) return;
        ensureChunkNoteOverlayLayers();
        syncChunkNoteOverlaySize();
        Object.values(chunkNotesMap).forEach(drawChunkNoteConnector);
    }

    function scheduleChunkNoteConnectorRedraw() {
        if (chunkNoteConnectorRaf) return;
        chunkNoteConnectorRaf = requestAnimationFrame(() => {
            chunkNoteConnectorRaf = 0;
            redrawAllChunkNoteConnectors();
        });
    }

    function closeChunkNotePopover() {
        if (chunkNoteModalEl) {
            chunkNoteModalEl.remove();
            chunkNoteModalEl = null;
            chunkNoteModalInputEl = null;
        }
        if (chunkNoteDraftSaveTimer) {
            clearTimeout(chunkNoteDraftSaveTimer);
            chunkNoteDraftSaveTimer = null;
        }
        chunkNoteModalDragging = false;
        chunkNoteModalResizing = false;
        notePopoverCtx = null;
        closeChunkNoteContextMenu();
    }

    function getChunkNoteModalPosition(anchorRect, modalEl) {
        const gap = 12;
        const margin = 8;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const rect = modalEl.getBoundingClientRect();
        let left = anchorRect.left;
        let top = anchorRect.bottom + gap;
        if (left + rect.width > vw - margin) left = vw - rect.width - margin;
        if (left < margin) left = margin;
        if (top + rect.height > vh - margin) top = anchorRect.top - rect.height - gap;
        if (top < margin) top = margin;
        return { left, top };
    }

    function applyTempAnnotationByCtx(ctx) {
        if (!ctx || !ctx.chunkRef) return;
        const block = getChunkBlockByRef(ctx.chunkRef);
        if (!block) return;
        const enDiv = block.querySelector('.chunk-en');
        if (!enDiv) return;
        const start = Number(ctx.startGlobal);
        const end = Number(ctx.endGlobal);
        if (!Number.isFinite(start) || !Number.isFinite(end)) return;
        const accent = getChunkNoteAccent({ id: `${ctx.chunkRef}:${start}-${end}` });
        for (let i = start; i <= end; i++) {
            const span = enDiv.querySelector(`#word-${i}`);
            if (!span) continue;
            span.classList.add('annotated');
            span.style.setProperty('--annot-accent', accent);
            if (start === end) span.classList.add('annotated-single');
            else if (i === start) span.classList.add('annotated-start');
            else if (i === end) span.classList.add('annotated-end');
            else span.classList.add('annotated-mid');
        }
    }

    function saveChunkNoteFromModal() {
        if (!notePopoverCtx || !chunkNoteModalInputEl) {
            closeChunkNotePopover();
            return;
        }
        const noteText = (chunkNoteModalInputEl.value || '').trim();
        const ctx = notePopoverCtx;
        if (noteText) {
            upsertChunkNote(ctx, noteText);
            saveChunkNotesDebounced();
            clearChunkNoteDraft();
            if (!chunkNoteVisible) setChunkNoteVisible(true, true);
            refreshChunkNoteForChunkRef(ctx.chunkRef);
        } else {
            if (ctx.noteId && chunkNotesMap[ctx.noteId]) delete chunkNotesMap[ctx.noteId];
            refreshChunkNoteForChunkRef(ctx.chunkRef);
            saveChunkNotesDebounced();
            clearChunkNoteDraft();
        }
        closeChunkNotePopover();
    }

    function cancelChunkNoteModal() {
        clearChunkNoteDraft();
        if (notePopoverCtx && notePopoverCtx.noteId && !notePopoverCtx.noteExists) {
            delete chunkNotesMap[notePopoverCtx.noteId];
            refreshChunkNoteForChunkRef(notePopoverCtx.chunkRef);
        }
        closeChunkNotePopover();
    }

    function openChunkNotePopover(ctx) {
        closeChunkNoteContextMenu();
        closeChunkNotePopover();
        notePopoverCtx = ctx;
        applyTempAnnotationByCtx(ctx);

        const modal = document.createElement('div');
        modal.className = 'chunk-note-modal-wrap';
        modal.innerHTML = `
          <span class="chunk-note-modal-handle">&#x283F;</span>
          <textarea class="chunk-note-modal-input" rows="1"></textarea>
          <div class="chunk-note-modal-resize"></div>
        `;
        document.body.appendChild(modal);
        chunkNoteModalEl = modal;
        chunkNoteModalInputEl = modal.querySelector('.chunk-note-modal-input');
        chunkNoteModalInputEl.value = ctx.initialNote || '';

        modal.style.left = '16px';
        modal.style.top = '16px';
        const pos = getChunkNoteModalPosition(ctx.anchorRect, modal);
        modal.style.left = `${pos.left}px`;
        modal.style.top = `${pos.top}px`;

        const dragHandle = modal.querySelector('.chunk-note-modal-handle');
        const resizeHandle = modal.querySelector('.chunk-note-modal-resize');
        if (dragHandle) {
            dragHandle.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
                chunkNoteModalDragging = true;
                const sx = e.clientX;
                const sy = e.clientY;
                const sl = parseFloat(modal.style.left) || 0;
                const st = parseFloat(modal.style.top) || 0;
                const move = (ev) => {
                    document.body.style.userSelect = 'none';
                    modal.style.left = `${sl + ev.clientX - sx}px`;
                    modal.style.top = `${st + ev.clientY - sy}px`;
                };
                const up = () => {
                    document.body.style.userSelect = '';
                    chunkNoteModalDragging = false;
                    document.removeEventListener('mousemove', move);
                    document.removeEventListener('mouseup', up);
                };
                document.addEventListener('mousemove', move);
                document.addEventListener('mouseup', up);
            });
        }
        if (resizeHandle) {
            resizeHandle.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
                chunkNoteModalResizing = true;
                const sx = e.clientX;
                const sy = e.clientY;
                const r = modal.getBoundingClientRect();
                const sw = r.width;
                const sh = r.height;
                const move = (ev) => {
                    const nw = Math.max(140, sw + ev.clientX - sx);
                    const nh = Math.max(44, sh + ev.clientY - sy);
                    modal.style.width = `${nw}px`;
                    modal.style.height = `${nh}px`;
                };
                const up = () => {
                    chunkNoteModalResizing = false;
                    document.removeEventListener('mousemove', move);
                    document.removeEventListener('mouseup', up);
                };
                document.addEventListener('mousemove', move);
                document.addEventListener('mouseup', up);
            });
        }

        chunkNoteModalInputEl.addEventListener('blur', () => {
            setTimeout(() => {
                if (!chunkNoteModalEl) return;
                if (chunkNoteModalDragging || chunkNoteModalResizing) return;
                saveChunkNoteFromModal();
            }, 0);
        });
        chunkNoteModalInputEl.addEventListener('input', () => {
            persistChunkNoteDraft(false);
        });
        chunkNoteModalInputEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                saveChunkNoteFromModal();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                cancelChunkNoteModal();
            }
        });

        chunkNoteModalInputEl.focus();
        chunkNoteModalInputEl.setSelectionRange(chunkNoteModalInputEl.value.length, chunkNoteModalInputEl.value.length);
        setTimeout(() => {
            if (!chunkNoteModalInputEl) return;
            chunkNoteModalInputEl.focus();
            chunkNoteModalInputEl.setSelectionRange(chunkNoteModalInputEl.value.length, chunkNoteModalInputEl.value.length);
        }, 0);
        persistChunkNoteDraft(true);
    }

    function upsertChunkNote(ctx, noteText) {
        const noteId = String(ctx.noteId || makeSelectionNoteId(ctx.chunkRef, ctx.startGlobal, ctx.endGlobal));
        if (!noteText) {
            delete chunkNotesMap[noteId];
            return;
        }
        const existed = chunkNotesMap[noteId];
        const next = {
            id: noteId,
            chunkRef: ctx.chunkRef,
            chunkIdx: ctx.chunkIdx,
            startGlobal: ctx.startGlobal,
            endGlobal: ctx.endGlobal,
            selectedText: ctx.selectedText || '',
            note: noteText,
            autoSize: existed ? existed.autoSize !== false : true,
            updatedAt: Date.now()
        };
        if (existed) {
            next.coordSpace = existed.coordSpace === 'main' ? 'main' : existed.coordSpace;
            if (Number.isFinite(Number(existed.x))) next.x = Number(existed.x);
            if (Number.isFinite(Number(existed.y))) next.y = Number(existed.y);
            if (Number.isFinite(Number(existed.offsetX))) next.offsetX = Number(existed.offsetX);
            if (Number.isFinite(Number(existed.offsetY))) next.offsetY = Number(existed.offsetY);
            if (Number.isFinite(Number(existed.w))) next.w = Number(existed.w);
            if (Number.isFinite(Number(existed.h))) next.h = Number(existed.h);
            if (Number.isFinite(Number(existed.fontSize))) next.fontSize = Number(existed.fontSize);
            if (typeof existed.color === 'string' && existed.color) next.color = existed.color;
        } else if (ctx && ctx.anchorRect) {
            const { minW, minH, margin } = getChunkNoteLayoutBase();
            const anchorRect = rectToMainAreaSpace(ctx.anchorRect);
            const areaW = mainAppArea ? Math.max(mainAppArea.clientWidth, mainAppArea.scrollWidth) : window.innerWidth;
            const areaH = mainAppArea ? Math.max(mainAppArea.clientHeight, mainAppArea.scrollHeight) : window.innerHeight;
            next.x = Math.min(areaW - minW - margin, Math.max(margin, anchorRect.right + 24));
            next.y = Math.min(areaH - minH - margin, Math.max(margin, anchorRect.top - 6));
            next.offsetX = next.x - anchorRect.left;
            next.offsetY = next.y - anchorRect.top;
            next.coordSpace = 'main';
        }
        applyChunkNoteAutoSize(next);
        chunkNotesMap[noteId] = next;
    }

    function refreshChunkNoteForChunkRef(chunkRef) {
        const block = getChunkBlockByRef(chunkRef);
        if (!block) {
            renderAllChunkNoteTags();
            scheduleChunkNoteConnectorRedraw();
            return;
        }
        const enDiv = block.querySelector('.chunk-en');
        const notes = getChunkNotesForRef(chunkRef);
        if (!notes.length) {
            clearChunkWordAnnotations(enDiv);
            renderAllChunkNoteTags();
            scheduleChunkNoteConnectorRedraw();
            return;
        }
        markChunkWordsByNotes(enDiv, notes);
        renderAllChunkNoteTags();
        scheduleChunkNoteConnectorRedraw();
    }

    function openChunkNoteStyleModal() {
        document.getElementById('modal-backdrop').style.display = 'block';
        document.getElementById('chunk-note-style-modal').style.display = 'block';
        const styles = getComputedStyle(document.documentElement);
        const sz = (styles.getPropertyValue('--chunk-note-size').trim() || '16px').replace('px', '');
        const width = (styles.getPropertyValue('--chunk-note-width').trim() || '260px').replace('px', '');
        const minH = (styles.getPropertyValue('--chunk-note-min-height').trim() || '18px').replace('px', '');
        const arrow = (styles.getPropertyValue('--chunk-note-arrow-size').trim() || '12px').replace('px', '');
        let color = localStorage.getItem('chunkNoteColor') || styles.getPropertyValue('--chunk-note-color').trim();
        if (!color.startsWith('#') || color.length !== 7) color = '#4b5563';
        document.getElementById('chunk-note-size-input').value = parseInt(sz, 10) || 14;
        document.getElementById('chunk-note-color-input').value = color;
        document.getElementById('chunk-note-width-input').value = parseInt(width, 10) || 260;
        document.getElementById('chunk-note-min-height-input').value = parseInt(minH, 10) || 18;
        document.getElementById('chunk-note-arrow-size-input').value = parseInt(arrow, 10) || 12;
    }

    function closeChunkNoteStyleModal() {
        const el = document.getElementById('chunk-note-style-modal');
        if (el) el.style.display = 'none';
    }

    function updateChunkNoteStyle() {
        const size = document.getElementById('chunk-note-size-input').value;
        const color = document.getElementById('chunk-note-color-input').value;
        const width = document.getElementById('chunk-note-width-input').value;
        const minH = document.getElementById('chunk-note-min-height-input').value;
        const arrow = document.getElementById('chunk-note-arrow-size-input').value;
        document.documentElement.style.setProperty('--chunk-note-size', `${size}px`);
        document.documentElement.style.setProperty('--chunk-note-color', color);
        document.documentElement.style.setProperty('--chunk-note-width', `${width}px`);
        document.documentElement.style.setProperty('--chunk-note-min-height', `${minH}px`);
        document.documentElement.style.setProperty('--chunk-note-arrow-size', `${arrow}px`);
        localStorage.setItem('chunkNoteSize', `${size}px`);
        localStorage.setItem('chunkNoteColor', color);
        localStorage.setItem('chunkNoteWidth', `${width}px`);
        localStorage.setItem('chunkNoteMinHeight', `${minH}px`);
        localStorage.setItem('chunkNoteArrowSize', `${arrow}px`);
        adjustChunkNoteArrowSizeByGap();
        if (isChunkMode) {
            renderAllChunkNoteTags();
        }
        scheduleChunkNoteConnectorRedraw();
    }

    function adjustChunkNoteArrowSizeByGap() {
        const styles = getComputedStyle(document.documentElement);
        const gap = parseFloat(styles.getPropertyValue('--chunk-gap')) || 20;
        const desired = parseFloat(styles.getPropertyValue('--chunk-note-arrow-size')) || 12;
        const safeMax = Math.max(6, Math.floor(gap * 0.45));
        const effective = Math.max(6, Math.min(desired, safeMax));
        document.documentElement.style.setProperty('--chunk-note-arrow-size-effective', `${effective}px`);
    }

    // === UI layer entrypoint: DOM bindings ===
    const audioPlayer = document.getElementById('audio-player');
    const transcriptContainer = document.getElementById('transcript-container');
    const toggleFollowBtn = document.getElementById('toggle-follow');
    const highlightModeBtn = document.getElementById('highlight-mode-btn');
    const themeToggleBtn = document.getElementById('theme-toggle');
    const toggleSidebarBtn = document.getElementById('toggle-sidebar-btn');
    const toggleNotePreviewBtn = document.getElementById('toggle-note-preview-btn');
    const toggleChunkBtn = document.getElementById('toggle-chunk-btn'); 
    const chunkCnHoldBtn = document.getElementById('btn-chunk-cn-hold');
    if (chunkCnHoldBtn) {
        chunkCnHoldBtn.addEventListener('click', (e)=>{ e.preventDefault(); e.stopPropagation(); toggleChunkCnHoldMode(); });
    }
    
    // Inputs & Labels
    const audioFileInput = document.getElementById('audio-file');
    const transcriptFileInput = document.getElementById('transcript-file');
    const notesFileInput = document.getElementById('notes-file');
    const visualFileInput = document.getElementById('visual-file'); 
    const chunkFileInput = document.getElementById('chunk-file'); 
    
    const lblAudio = document.getElementById('lbl-audio');
    const lblTranscript = document.getElementById('lbl-transcript');
    const lblNotes = document.getElementById('lbl-notes');
    const lblVisual = document.getElementById('lbl-visual');

    const highlightColorInput = document.getElementById('highlight-color-input');
    const sentenceColorInput = document.getElementById('sentence-color-input');
    
    const hotkeyInput = document.getElementById('hotkey-input');
    const hotkeyNotesInput = document.getElementById('hotkey-notes-input');
    const hotkeyBackwardInput = document.getElementById('hotkey-backward-input');
    const hotkeyForwardInput = document.getElementById('hotkey-forward-input');
    const hotkeySidebarInput = document.getElementById('hotkey-sidebar-input'); 
    const hotkeyChunkCnInput = document.getElementById('hotkey-chunk-cn-input'); 
    const hotkeyChunkShadowInput = document.getElementById('hotkey-chunk-shadow-input');
    const hotkeyChunkNoteInput = document.getElementById('hotkey-chunk-note-input');
    const importChunkNotesBtn = document.getElementById('btn-import-chunk-notes');
    const importChunkNotesInput = document.getElementById('import-chunk-notes-file');
    const exportChunkNotesBtn = document.getElementById('btn-export-chunk-notes');
    const importSentenceNotesBtn = document.getElementById('btn-import-sentence-notes');
    const importSentenceNotesInput = document.getElementById('import-sentence-notes-file');
    const exportSentenceNotesBtn = document.getElementById('btn-export-sentence-notes');
    const chunkNoteSvgLayer = document.getElementById('chunk-note-svg-layer');
    let chunkNoteLayer = document.getElementById('chunk-note-layer');
    const chunkNoteProbe = document.getElementById('chunk-note-probe');
    const chunkNoteCtxMenu = document.getElementById('chunk-note-ctx-menu');
    const chunkNoteCtxAddBtn = document.getElementById('chunk-note-ctx-add');
    const mainAppArea = document.getElementById('main-app-area');
    const notePreviewSidebar = document.getElementById('note-preview-sidebar');
    const notePreviewResizeHandle = document.getElementById('note-preview-resize-handle');
    const notePreviewResizeHandleY = document.getElementById('note-preview-resize-handle-y');
    const notePreviewEmpty = document.getElementById('note-preview-empty');
    const notePreviewList = document.getElementById('note-preview-list');
    
    const importMarksBtn = document.getElementById('import-marks-btn');
    const importMarksInput = document.getElementById('import-marks-file');
    const exportJsonBtn = document.getElementById('export-json');
    const exportMdAllBtn = document.getElementById('export-md-all');

    // === Runtime state ===
    let words = [];
    let segments = [];
    let currentWordIndex = -1;
    let autoFollow = true;
    let userScrollSuppress = false;
    let suppressTimer = null;
    
    let highlightMode = 1; 
    let lastActiveSegIndex = -1;

    let markKey = 'm';
    let notesKey = 'n';
    let sidebarKey = 'v';
    let chunkCnKey = 'c'; 
    let chunkShadowKey = 's'; 
    let chunkNoteKey = 'x';
    let backwardKey = 'ArrowLeft';
    let forwardKey = 'ArrowRight';
    const markedMap = new Map();

    let wordStarts = [];
    let globalVocab = []; 
    let vocabMatchMap = new Map();

    // === AI Chunk Mode State ===
    let isChunkMode = false;
    let chunkItems = [];
    let chunkCnVisible = false; // 默认改为 false，以便观察占位效果
    let chunkCnHoldMode = false; // true=按住快捷键才显示中文
    try { const _h = localStorage.getItem('chunkCnHoldMode'); if (_h !== null) chunkCnHoldMode = (_h === 'true'); } catch(e) {}
    let isHoldingChunkCn = false;
    let holdPrevChunkCnVisible = null;
    let holdPrevHadFocusClass = null;
    let isChunkShadowOn = true; 
    let chunkCnMode = 'global'; // 'global' or 'focus'
    let manualChunkStates = {}; // 记录手动状态
    let lastActiveChunkIndex = -1;
    let lastAiPrevTapChunkIndex = -1;
    let lastAiPrevTapAt = 0;
    let hasAiChunkData = false;
    let chunkNoteVisible = false;
    let chunkNotesMap = {};
    let chunkNoteSaveTimer = null;
    let chunkNoteDraftSaveTimer = null;
    let notePopoverCtx = null;
    let chunkNoteModalEl = null;
    let chunkNoteModalInputEl = null;
    let chunkNoteModalDragging = false;
    let chunkNoteModalResizing = false;
    let pendingChunkSelectionCtx = null;
    let chunkNoteConnectorRaf = 0;
    let chunkNoteLayoutRaf = 0;
    let chunkNoteDraftRestoreDone = false;
    let activeChunkNoteId = '';
    let selectedChunkNoteId = '';
    let chunkNoteDeleteDialogEl = null;
    let chunkNoteExportDialogEl = null;
    let chunkNoteExportDialogKeydownHandler = null;
    let chunkNotesFileHandle = null;
    let chunkNotesFileHandleAudioKey = '';
    let chunkNotesFileName = '';
    let currentAudioMeta = null;
    let currentAudioKey = 'default-audio';
    let currentDocId = 'default-audio::0__0__0.000__0.000__0';
    let notePreviewVisible = true;
    let notePreviewWidth = 340;
    let notePreviewHeight = 640;
    let selectedSentence = null;
    let sentenceNotesMap = {};
    let allSentenceNotesByDoc = {};
    let notePreviewResizeRaf = 0;
    let notePreviewSavedHintTimer = 0;
    let notePreviewSavedItemId = '';
    let notePreviewEditingItemId = '';
    let sentenceNoteDraft = null;
    let notePreviewPendingScrollItemId = '';
    let notePreviewListScrollTop = 0;
    let chunkPointerDown = null;
    ensureChunkNoteOverlayLayers();

    // === 样式编辑器逻辑 (Style Editor Logic) ===
    const styleSettings = {
        word: { prefix: '--v-word-', label: 'Word (单词)' },
        context: { prefix: '--v-context-', label: 'Context (语境)' },
        meaning: { prefix: '--v-meaning-', label: 'Meaning (释义)' },
        not: { prefix: '--v-not-', label: 'Not Meaning (非义)' },
        global: { prefix: '--v-', label: 'Global (全局)' } 
    };
    
    const defaultStyles = {
        '--v-word-size': '28px', '--v-word-color': '#1c1e21', '--v-word-weight': '900', '--v-word-style': 'normal', '--v-word-spacing': '-0.5px',
        '--v-context-size': '14px', '--v-context-color': '#555555', '--v-context-weight': '400', '--v-context-style': 'italic', '--v-context-spacing': '0px',
        '--v-meaning-size': '15px', '--v-meaning-color': '#4b5563', '--v-meaning-weight': '700', '--v-meaning-style': 'normal', '--v-meaning-spacing': '0px',
        '--v-not-size': '12px', '--v-not-color': '#999999', '--v-not-weight': '400', '--v-not-style': 'normal', '--v-not-spacing': '0px',
        '--v-word-display': 'block',
        '--v-context-display': 'block',
        '--v-meaning-display': 'block',
        '--v-not-display': 'block',
        '--v-gap': '8px'
    };

    function initStyleEditor() {
        const saved = safeParseLocalJSON('visualStyles', {});
        Object.keys(defaultStyles).forEach(key => {
            const val = saved[key] || defaultStyles[key];
            document.documentElement.style.setProperty(key, val);
        });

        const container = document.getElementById('style-controls-container');
        container.innerHTML = '';

        container.appendChild(createControlSection('global', '全局布局', [
            { type: 'number', label: '行间距', prop: 'gap', suffix: 'px' }
        ]));

        Object.keys(styleSettings).forEach(key => {
            if(key === 'global') return;
            const def = styleSettings[key];
            const controls = [
                { type: 'toggle', label: 'B', prop: 'weight', onVal: '900', offVal: '400', title: '加粗' },
                { type: 'toggle', label: 'I', prop: 'style', onVal: 'italic', offVal: 'normal', title: '斜体' },
                { type: 'color', label: 'Color', prop: 'color' },
                { type: 'number', label: 'Size', prop: 'size', suffix: 'px' },
                { type: 'number', label: 'Space', prop: 'spacing', suffix: 'px', step: 0.5 }
            ];
            container.appendChild(createControlSection(key, def.label, controls));
        });
    }

   function createControlSection(sectionKey, title, controls) {
        const div = document.createElement('div');
        div.className = 'style-section';
        div.innerHTML = `<h4>${title}</h4>`;
        
        const row = document.createElement('div');
        row.className = 'control-row';
        div.appendChild(row);

        const prefix = styleSettings[sectionKey].prefix;

        if (sectionKey !== 'global') {
            const eyeBtn = document.createElement('button');
            eyeBtn.className = 'style-btn-toggle';
            eyeBtn.style.marginRight = '8px';
            eyeBtn.title = '显示/隐藏';
            const displayVar = prefix + 'display';
            let currentDisplay = getComputedStyle(document.documentElement).getPropertyValue(displayVar).trim();
            if(!currentDisplay) currentDisplay = 'block';

            const isVisible = currentDisplay !== 'none';
            eyeBtn.innerText = isVisible ? '👁️' : '🚫';
            if (!isVisible) eyeBtn.style.opacity = '0.5';

            eyeBtn.onclick = () => {
                const nowVisible = eyeBtn.innerText === '👁️';
                if (nowVisible) {
                    applyStyle(displayVar, 'none');
                    eyeBtn.innerText = '🚫';
                    eyeBtn.style.opacity = '0.5';
                } else {
                    applyStyle(displayVar, 'block');
                    eyeBtn.innerText = '👁️';
                    eyeBtn.style.opacity = '1';
                }
            };
            row.appendChild(eyeBtn);
        }

        controls.forEach(ctrl => {
            const varName = prefix + ctrl.prop;
            let currentVal = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
            if (!currentVal && defaultStyles[varName]) currentVal = defaultStyles[varName];

            if (ctrl.type === 'toggle') {
                const btn = document.createElement('button');
                btn.className = 'style-btn-toggle';
                btn.innerText = ctrl.label;
                btn.title = ctrl.title || '';
                if(currentVal === ctrl.onVal) btn.classList.add('active');
                
                btn.onclick = () => {
                    const isNowActive = btn.classList.toggle('active');
                    const newVal = isNowActive ? ctrl.onVal : ctrl.offVal;
                    applyStyle(varName, newVal);
                };
                row.appendChild(btn);
            } 
            else if (ctrl.type === 'color') {
                const input = document.createElement('input');
                input.type = 'color';
                input.className = 'color-input';
                input.value = (currentVal.length === 7 && currentVal.startsWith('#')) ? currentVal : '#000000'; 
                input.oninput = (e) => applyStyle(varName, e.target.value);
                row.appendChild(input);
            }
            else if (ctrl.type === 'number') {
                const wrap = document.createElement('div');
                wrap.style.display = 'flex'; wrap.style.alignItems='center'; wrap.style.marginRight='4px';
                
                const lbl = document.createElement('span');
                lbl.innerText = ctrl.label;
                lbl.style.fontSize = '12px'; lbl.style.marginRight='2px';

                const input = document.createElement('input');
                input.type = 'number';
                input.className = 'style-input-num';
                input.step = ctrl.step || 1;
                input.value = parseFloat(currentVal) || 0;
                
                input.oninput = (e) => applyStyle(varName, e.target.value + (ctrl.suffix || ''));
                
                wrap.appendChild(lbl);
                wrap.appendChild(input);
                row.appendChild(wrap);
            }
        });
        return div;
    }
    function applyStyle(varName, value) {
        document.documentElement.style.setProperty(varName, value);
        const saved = safeParseLocalJSON('visualStyles', {});
        saved[varName] = value;
        localStorage.setItem('visualStyles', JSON.stringify(saved));
    }

    // Modal Events
    document.getElementById('open-style-editor').onclick = () => {
        document.getElementById('modal-backdrop').style.display = 'block';
        document.getElementById('style-editor-modal').style.display = 'block';
        initStyleEditor(); 
    };
    function closeStyleEditor() {
        document.getElementById('modal-backdrop').style.display = 'none';
        document.getElementById('style-editor-modal').style.display = 'none';
    }
    document.getElementById('modal-backdrop').onclick = () => {
        closeStyleEditor();
        closeChunkStyleModal();
        closeChunkNoteStyleModal();
        closeChunkNotePopover();
    };
    
    // Chunk Style Modal Logic (Modified)
    function openChunkStyleModal() {
        document.getElementById('modal-backdrop').style.display = 'block';
        document.getElementById('chunk-style-modal').style.display = 'block';
        
        // Read current computed values
        const styles = getComputedStyle(document.documentElement);
        
        const enSize = styles.getPropertyValue('--chunk-en-size').trim().replace('px','');
        const cnSize = styles.getPropertyValue('--chunk-cn-size').trim().replace('px','');
        const gapSize = styles.getPropertyValue('--chunk-gap').trim().replace('px','');
        
        // Colors: Try localStorage first for HEX, otherwise use computed (might be RGB) fallback
        let cnColor = localStorage.getItem('chunkCnColor') || styles.getPropertyValue('--chunk-cn-color').trim();
        let bgColor = localStorage.getItem('chunkBgColor') || styles.getPropertyValue('--chunk-active-bg').trim();
        
        // Basic HEX check, default if invalid
        if (!cnColor.startsWith('#') || cnColor.length !== 7) cnColor = '#4b5563';
        if (!bgColor.startsWith('#') || bgColor.length !== 7) bgColor = '#e5e7eb';

        document.getElementById('chunk-en-size-input').value = parseInt(enSize) || 20;
        document.getElementById('chunk-cn-size-input').value = parseInt(cnSize) || 16;
        document.getElementById('chunk-gap-input').value = parseInt(gapSize) || 20;
        
        document.getElementById('chunk-cn-color-input').value = cnColor;
        document.getElementById('chunk-bg-color-input').value = bgColor;
        
        updateShadowBtnText();
    }
    
    function closeChunkStyleModal() {
        document.getElementById('modal-backdrop').style.display = 'none';
        document.getElementById('chunk-style-modal').style.display = 'none';
    }
    
    function updateChunkStyle() {
        const en = document.getElementById('chunk-en-size-input').value;
        const cn = document.getElementById('chunk-cn-size-input').value;
        const gap = document.getElementById('chunk-gap-input').value;
        const cnColor = document.getElementById('chunk-cn-color-input').value;
        const bgColor = document.getElementById('chunk-bg-color-input').value;

        document.documentElement.style.setProperty('--chunk-en-size', en + 'px');
        document.documentElement.style.setProperty('--chunk-cn-size', cn + 'px');
        document.documentElement.style.setProperty('--chunk-gap', gap + 'px');
        document.documentElement.style.setProperty('--chunk-cn-color', cnColor);
        document.documentElement.style.setProperty('--chunk-active-bg', bgColor);

        localStorage.setItem('chunkEnSize', en + 'px');
        localStorage.setItem('chunkCnSize', cn + 'px');
        localStorage.setItem('chunkGap', gap + 'px');
        localStorage.setItem('chunkCnColor', cnColor);
        localStorage.setItem('chunkBgColor', bgColor);
        adjustChunkNoteArrowSizeByGap();
        if (isChunkMode) {
            renderAllChunkNoteTags();
        }
        scheduleChunkNoteConnectorRedraw();
    }

    // === Startup restore/init flow ===
    initDB().then(async () => {
        // [关键修正] 先加载状态，再恢复 Session (渲染)
        // Restore Manual States FIRST
        const savedManualStates = localStorage.getItem('manualChunkStates');
        if (savedManualStates) {
            try { manualChunkStates = JSON.parse(savedManualStates); } catch(e){}
        }

        // Restore CN Mode (Focus/Global)
        const savedCnMode = localStorage.getItem('chunkCnMode');
        if (savedCnMode === 'focus') {
             chunkCnMode = 'focus'; // 设置变量
             // 按钮UI稍后在 restoreSession 后更新
        }

        // Restore Shadow State
        const savedShadowState = localStorage.getItem('isChunkShadowOn');
        if (savedShadowState !== null) {
            isChunkShadowOn = (savedShadowState === 'true');
            if (!isChunkShadowOn) document.body.classList.add('hide-chunk-shadow');
        }

        // Restore Chunk Settings
        if (localStorage.getItem('chunkEnSize')) document.documentElement.style.setProperty('--chunk-en-size', localStorage.getItem('chunkEnSize'));
        if (localStorage.getItem('chunkCnSize')) document.documentElement.style.setProperty('--chunk-cn-size', localStorage.getItem('chunkCnSize'));
        if (localStorage.getItem('chunkGap')) document.documentElement.style.setProperty('--chunk-gap', localStorage.getItem('chunkGap'));
        if (localStorage.getItem('chunkCnColor')) document.documentElement.style.setProperty('--chunk-cn-color', localStorage.getItem('chunkCnColor'));
        if (localStorage.getItem('chunkBgColor')) document.documentElement.style.setProperty('--chunk-active-bg', localStorage.getItem('chunkBgColor'));
        adjustChunkNoteArrowSizeByGap();
        
        await restoreSession(); // Renders UI
        initStyleEditor(); 
        
        // Update UI buttons based on loaded state
        if (chunkCnMode === 'focus') {
             const btn = document.getElementById('btn-chunk-focus');
             if(btn) { btn.innerText = "聚"; btn.classList.add('active'); }
             if(isChunkMode && transcriptContainer) transcriptContainer.classList.add('cn-mode-focus');
        }

        const savedChunkMode = localStorage.getItem('isChunkMode') === 'true';
        const savedChunkVisible = localStorage.getItem('chunkCnVisible');
        if (savedChunkVisible !== null) chunkCnVisible = savedChunkVisible === 'true';
        const savedHoldMode = localStorage.getItem('chunkCnHoldMode');
        if (savedHoldMode !== null) chunkCnHoldMode = savedHoldMode === 'true';
        const savedNoteVisible = localStorage.getItem('chunkNoteVisible');
        if (savedNoteVisible !== null) chunkNoteVisible = savedNoteVisible === 'true';
        setChunkNoteVisible(chunkNoteVisible, false);
        updateChunkCnHoldBtn();
        
        if (savedChunkMode) {
            setTimeout(() => {
                if (chunkItems.length > 0 && hasAiChunkData) toggleChunkMode(true);
            }, 500);
        }
    });

    async function restoreSession() {
        const audioBlob = await loadFromDB('audio');
        if (audioBlob) {
            audioPlayer.src = URL.createObjectURL(audioBlob);
            markFileLoaded(lblAudio, '音频已恢复');
        }
        const audioMeta = await loadFromDB('audioMeta');
        if (audioMeta && typeof audioMeta === 'object') {
            applyCurrentAudioMeta(audioMeta);
        } else if (audioBlob) {
            applyCurrentAudioMeta({ name: audioBlob.name || 'audio', size: audioBlob.size || 0, lastModified: audioBlob.lastModified || 0, type: audioBlob.type || '' });
        }
        await loadChunkNotesForCurrentAudio();
        await loadSentenceNotesForCurrentAudio();

        const transcriptData = await loadFromDB('transcript');
        if (transcriptData) {
            processTranscript(transcriptData);
            await switchSentenceNotesDoc(transcriptData);
            markFileLoaded(lblTranscript, '字幕已恢复');
        } else {
            await switchSentenceNotesDoc();
        }

        const notesData = await loadFromDB('notes');
        if (notesData) {
            processNotes(notesData);
            markFileLoaded(lblNotes, '注释已恢复');
        }

        const visualData = await loadFromDB('visual');
        if (visualData) {
            processVisual(visualData);
            markFileLoaded(lblVisual, '图解已恢复');
        }
        
        const chunkData = await loadFromDB('chunkData'); 
        if (chunkData) {
            // 这里我们可能存的是 Raw 数据，也可能是处理过的
            // 为了安全，如果存的是 raw json，processChunkData 会处理它
            // 如果存的是处理过的 array，我们可能需要判断。
            // 简单起见，假设 DB 里存的是 Processed Array，或者 Raw Data。
            // 由于之前的代码是 processChunkData 负责存，这里我们直接读 raw 重新处理更稳妥？
            // 不，原来的代码是 saveToDB('chunkData', items)。 items 是处理过的数组吗？
            // 看之前的 processChunkData，它存的是 items (raw)。
            processChunkData(chunkData); 
        }
        
        const marksData = await loadFromDB('marks');
        if (marksData && Array.isArray(marksData)) {
            marksData.forEach(mark => {
                if(mark.globalIndex !== undefined) markedMap.set(mark.globalIndex, mark);
            });
            if (!isChunkMode) renderTranscript();
        }
    }

    // --- Settings Load ---
    try {
      if(localStorage.getItem('markKey')) { markKey = localStorage.getItem('markKey').toLowerCase(); hotkeyInput.value = markKey; }
      if(localStorage.getItem('notesKey')) { notesKey = localStorage.getItem('notesKey').toLowerCase(); hotkeyNotesInput.value = notesKey; }
      if(localStorage.getItem('sidebarKey')) { sidebarKey = localStorage.getItem('sidebarKey').toLowerCase(); hotkeySidebarInput.value = sidebarKey; }
      if(localStorage.getItem('chunkCnKey')) { chunkCnKey = localStorage.getItem('chunkCnKey').toLowerCase(); hotkeyChunkCnInput.value = chunkCnKey; }
      if(localStorage.getItem('chunkShadowKey')) { chunkShadowKey = localStorage.getItem('chunkShadowKey').toLowerCase(); hotkeyChunkShadowInput.value = chunkShadowKey; }
      if(localStorage.getItem('chunkNoteKey')) { chunkNoteKey = localStorage.getItem('chunkNoteKey').toLowerCase(); if (hotkeyChunkNoteInput) hotkeyChunkNoteInput.value = chunkNoteKey; }
      if(localStorage.getItem('backwardKey')) { backwardKey = localStorage.getItem('backwardKey'); hotkeyBackwardInput.value = backwardKey; }
      if(localStorage.getItem('forwardKey')) { forwardKey = localStorage.getItem('forwardKey'); hotkeyForwardInput.value = forwardKey; }
      if(localStorage.getItem('highlightColor')) { document.documentElement.style.setProperty('--word-highlight-bg', localStorage.getItem('highlightColor')); highlightColorInput.value = localStorage.getItem('highlightColor'); }
      if(localStorage.getItem('sentenceColor')) { document.documentElement.style.setProperty('--sentence-highlight-bg', localStorage.getItem('sentenceColor')); sentenceColorInput.value = localStorage.getItem('sentenceColor'); }
      if(localStorage.getItem('chunkNoteSize')) { document.documentElement.style.setProperty('--chunk-note-size', localStorage.getItem('chunkNoteSize')); }
      if(localStorage.getItem('chunkNoteColor')) { document.documentElement.style.setProperty('--chunk-note-color', localStorage.getItem('chunkNoteColor')); }
      const storedNoteWidthRaw = localStorage.getItem('chunkNoteWidth');
      if(storedNoteWidthRaw) {
          const parsedW = parseFloat(storedNoteWidthRaw);
          if (Number.isFinite(parsedW)) {
              const migratedW = Math.abs(parsedW - 620) < 0.1 ? 260 : parsedW;
              const safeW = Math.max(140, Math.min(1200, migratedW));
              const nextW = `${safeW}px`;
              document.documentElement.style.setProperty('--chunk-note-width', nextW);
              if (storedNoteWidthRaw !== nextW) localStorage.setItem('chunkNoteWidth', nextW);
          }
      }
      const storedNoteMinHRaw = localStorage.getItem('chunkNoteMinHeight');
      if(storedNoteMinHRaw) {
          const parsedH = parseFloat(storedNoteMinHRaw);
          if (Number.isFinite(parsedH)) {
              const migratedH = (Math.abs(parsedH - 56) < 0.1 || Math.abs(parsedH - 44) < 0.1 || Math.abs(parsedH - 36) < 0.1 || Math.abs(parsedH - 30) < 0.1) ? 18 : parsedH;
              const safeH = Math.max(18, Math.min(360, migratedH));
              const nextH = `${safeH}px`;
              document.documentElement.style.setProperty('--chunk-note-min-height', nextH);
              if (storedNoteMinHRaw !== nextH) localStorage.setItem('chunkNoteMinHeight', nextH);
          }
      }
      if(localStorage.getItem('chunkNoteArrowSize')) { document.documentElement.style.setProperty('--chunk-note-arrow-size', localStorage.getItem('chunkNoteArrowSize')); }
      const storedPreviewVisible = localStorage.getItem('notePreviewVisible');
      if (storedPreviewVisible !== null) notePreviewVisible = storedPreviewVisible === 'true';
      const storedPreviewWidth = parseFloat(localStorage.getItem('notePreviewWidth') || '');
      if (Number.isFinite(storedPreviewWidth)) {
          notePreviewWidth = Math.max(280, Math.min(520, storedPreviewWidth));
      }
      const storedPreviewHeight = parseFloat(localStorage.getItem('notePreviewHeight') || '');
      if (Number.isFinite(storedPreviewHeight)) {
          notePreviewHeight = Math.max(420, Math.min(window.innerHeight - 28, storedPreviewHeight));
      }
    } catch(e){}

    // === Startup wiring: theme + sentence notebook ui events ===
    function initTheme() {
        const savedTheme = localStorage.getItem('theme');
        if (savedTheme === 'dark') {
            document.documentElement.setAttribute('data-theme', 'dark');
            themeToggleBtn.textContent = '☀️';
            if(!localStorage.getItem('sentenceColor')) sentenceColorInput.value = "#2d3748";
            if(!localStorage.getItem('highlightColor')) highlightColorInput.value = "#b7950b";
        } else {
            document.documentElement.removeAttribute('data-theme');
            themeToggleBtn.textContent = '🌙';
        }
    }
    themeToggleBtn.addEventListener('click', () => {
        if (typeof window.__lockChunkNoteDimensionsForTheme === 'function') {
            window.__lockChunkNoteDimensionsForTheme();
        }
        const currentTheme = document.documentElement.getAttribute('data-theme');
        if (currentTheme === 'dark') {
            document.documentElement.removeAttribute('data-theme');
            localStorage.setItem('theme', 'light');
            themeToggleBtn.textContent = '🌙';
            if(!localStorage.getItem('sentenceColor')) sentenceColorInput.value = "#e5e7eb";
            if(!localStorage.getItem('highlightColor')) highlightColorInput.value = "#ffeb3b";
        } else {
            document.documentElement.setAttribute('data-theme', 'dark');
            localStorage.setItem('theme', 'dark');
            themeToggleBtn.textContent = '☀️';
            if(!localStorage.getItem('sentenceColor')) sentenceColorInput.value = "#2d3748";
            if(!localStorage.getItem('highlightColor')) highlightColorInput.value = "#b7950b";
        }
        refreshAllChunkNoteVisuals();
    });
    initTheme();
    if (toggleNotePreviewBtn) {
        toggleNotePreviewBtn.addEventListener('click', () => toggleNotePreviewSidebar());
    }
    if (importSentenceNotesBtn && importSentenceNotesInput) {
        importSentenceNotesBtn.addEventListener('click', () => importSentenceNotesInput.click());
        importSentenceNotesInput.addEventListener('change', e => {
            const file = getFirstFileFromEvent(e);
            if (!file) return;
            readFileAsText(file, (rawText) => {
                try {
                    const data = JSON.parse(rawText);
                    applyImportedSentenceNotesSnapshot(data);
                    showToast('句侧栏笔记已导入', 'success');
                } catch (err) {
                    if (err && err.message === 'docId mismatch') {
                        showError('SENTENCE_NOTE_IMPORT', `当前内容 docId 不匹配，导入已拦截。\ncurrent: ${currentDocId}`);
                    } else {
                        showError('SENTENCE_NOTE_IMPORT', err && err.message ? err.message : 'Invalid sentence notebook JSON');
                    }
                }
            });
            e.target.value = '';
        });
    }
    if (exportSentenceNotesBtn) {
        exportSentenceNotesBtn.addEventListener('click', () => {
            const snapshot = buildSentenceNotesExportSnapshot();
            const filenameBase = getCurrentAudioFilenameBase('document');
            triggerSentenceNotesDownload(snapshot, `${filenameBase}_sentence_notebook.json`);
            showToast('句侧栏笔记已导出', 'success');
        });
    }
    if (transcriptContainer) {
        transcriptContainer.addEventListener('mouseup', scheduleSentenceFocusCapture);
        transcriptContainer.addEventListener('keyup', scheduleSentenceFocusCapture);
    }
    if (notePreviewList) {
        notePreviewList.addEventListener('scroll', () => {
            notePreviewListScrollTop = notePreviewList.scrollTop;
        }, { passive: true });
        notePreviewList.addEventListener('wheel', (e) => {
            e.stopPropagation();
        }, { passive: true });
    }
    initNotePreviewResize();
    renderNotePreviewSidebar();

    // === Import handlers (audio/transcript/notes/visual/chunk/marks) ===
    
    // Audio
    audioFileInput.addEventListener('change', e => { 
        const file = getFirstFileFromEvent(e);
        if(!file) return;
        persistSentenceNotebookBeforeContentSwitch();
        saveToDB('audio', file);
        applyCurrentAudioMeta({ name: file.name || 'audio', size: file.size || 0, lastModified: file.lastModified || 0, type: file.type || '' });
        chunkNotesFileHandle = null;
        chunkNotesFileHandleAudioKey = '';
        chunkNotesFileName = '';
        closeChunkNoteExportDialog();
        saveToDB('audioMeta', currentAudioMeta);
        Promise.all([loadChunkNotesForCurrentAudio(), loadSentenceNotesForCurrentAudio()]).then(async () => {
            await switchSentenceNotesDoc();
            renderNotePreviewSidebar();
            if (isChunkMode) renderChunkMode();
        });
        audioPlayer.src = URL.createObjectURL(file);
        markFileLoaded(lblAudio);
    });

    // Transcript
    transcriptFileInput.addEventListener('change', event => {
      const file = getFirstFileFromEvent(event);
      if(!file) return;
      readFileAsText(file, async (rawText) => {
        try {
          persistSentenceNotebookBeforeContentSwitch();
          const json = validateTranscriptData(JSON.parse(rawText));
          saveToDB('transcript', json);
          processTranscript(json);
          await switchSentenceNotesDoc(json);
          markFileLoaded(lblTranscript);
          showToast('Transcript loaded', 'success');
        } catch(err) { showError('TRANSCRIPT_PARSE', err && err.message ? err.message : 'Invalid transcript JSON'); }
      });
    });

    function processTranscript(json) {
          segments = json.segments || [];
          // Transcript source changed; require re-importing or restoring AI chunk mapping
          hasAiChunkData = false;
          chunkItems = [];
          words = segments.flatMap(s => s.words || []);
          let gIdx = 0;
          segments.forEach((seg, sIdx) => {
            if (seg.words && seg.words.length > 0) {
                 if (!seg.end) seg.end = seg.words[seg.words.length - 1].end;
            }
            if(seg.words) seg.words.forEach(w => {
              w.globalIndex = gIdx++;
              w.segIndex = sIdx;
            });
          });
          wordStarts = words.map(w => w.start ?? 0);
          markedMap.clear();
          rebuildVocabMatching(); 
          if (!isChunkMode) renderTranscript();
          // 如果已经有切分数据，需要重新处理一遍，因为 segments 变了
          if (chunkItems.length > 0) {
             // 实际上 processChunkData 需要原始数据。
             // 这里简化：如果切分文件也是通过 DB 恢复的，restoreSession 会调 processChunkData
          }
    }

    // Notes
    notesFileInput.addEventListener('change', event => {
      const file = getFirstFileFromEvent(event);
      if(!file) return;
      if(segments.length === 0) { showError('NOTES_PRECONDITION', 'Please load transcript first'); return; }
      readFileAsText(file, (text) => {
        saveToDB('notes', text);
        processNotes(text);
        markFileLoaded(lblNotes);
        showToast('Notes loaded', 'success');
      });
    });

    function processNotes(text) {
        text = text.replace(/\r\n/g, '\n');
        const blocks = text.split(/\n\s*\n/).map(s => s.trim()).filter(s => s);
        
        let chineseBlocks = [];
        blocks.forEach(block => {
            const lines = block.split('\n').map(l => l.trim()).filter(l => l);
            const zhLines = lines.filter(l => /[\u4e00-\u9fa5]/.test(l));
            if (zhLines.length > 0) chineseBlocks.push(zhLines.join('  '));
            else if (lines.length > 1) chineseBlocks.push(lines[lines.length - 1]);
        });

        segments.forEach((seg, i) => {
            if (i < chineseBlocks.length) {
                seg.translation = chineseBlocks[i]; 
            }
        });
        if (!isChunkMode) renderTranscript();
    }

    // Visual
    visualFileInput.addEventListener('change', event => {
      const file = getFirstFileFromEvent(event);
      if(!file) return;
      readFileAsText(file, (rawText) => {
        try {
          const data = validateVisualData(JSON.parse(rawText));
          saveToDB('visual', data);
          processVisual(data);
          markFileLoaded(lblVisual);
          showToast('Visual data loaded', 'success');
        } catch(err) { showError('VISUAL_PARSE', err && err.message ? err.message : 'Invalid visual JSON'); }
      });
    });

    function processVisual(data) {
          if (data.vocab_list) {
            globalVocab = data.vocab_list;
          } else {
            globalVocab = Array.isArray(data) ? data : [];
          }
          rebuildVocabMatching(); 
          if(!isChunkMode) renderTranscript();
          else if(isChunkMode) renderChunkMode(); 
    }

    // Chunk File
    chunkFileInput.addEventListener('change', event => {
        const file = getFirstFileFromEvent(event);
        if(!file) return;
        readFileAsText(file, (rawText) => {
            try {
                const data = validateChunkData(JSON.parse(rawText));
                saveToDB('chunkData', data); // 保存原始数据
                processChunkData(data);
                showToast('AI chunk data loaded', 'success');
            } catch(err) { showError('CHUNK_PARSE', err && err.message ? err.message : 'Invalid chunk JSON'); }
        });
    });

    // === AI chunk alignment/matching pipeline ===
    // 保留现有策略：新旧格式兼容 + 内容感知 + 双端锚定
    
    function processChunkData(data) {
        if (!segments || segments.length === 0) {
            chunkItems = [];
            return;
        }

        chunkItems = [];

        // 辅助工具：清理文本以便比较 (去标点、转小写)
        const clean = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

        // 句子分词 (用于精确匹配)
        const tokenize = (s) => (s || "").trim().split(/\s+/).map(clean).filter(t => t);

        // 兜底：拿到一个段落可点击的时间范围
        const getSegTimeRange = (seg) => {
            if (seg && typeof seg.start === "number" && typeof seg.end === "number") return [seg.start, seg.end];
            if (seg && seg.words && seg.words.length) return [seg.words[0].start, seg.words[seg.words.length - 1].end];
            return [0, 0];
        };

        // 兜底：对齐失败也不丢块，至少显示 Gemini 的英文和中文
        const pushFallbackChunk = (seg, chunk, segId) => {
            const [st, ed] = getSegTimeRange(seg);
            chunkItems.push({
                words: [],
                start: st,
                end: ed,
                ch: chunk && (chunk.zh || chunk.ch) ? (chunk.zh || chunk.ch) : " ",
                rawEn: chunk && chunk.en ? chunk.en : "",
                isFallback: true,
                segId: (typeof segId === "number") ? segId : -1
            });
        };

        // 精确匹配：在整段里找完整短语 (最稳，直接无视 a/b 漂移)
        const findExactPhrase = (segWords, phraseTokens) => {
            if (!segWords || !segWords.length || !phraseTokens || !phraseTokens.length) return null;
            if (phraseTokens.length > segWords.length) return null;

            const wTokens = segWords.map(w => clean((w.word || w.text || "")));

            for (let i = 0; i <= wTokens.length - phraseTokens.length; i++) {
                if (wTokens[i] !== phraseTokens[0]) continue;
                let ok = true;
                for (let k = 0; k < phraseTokens.length; k++) {
                    if (wTokens[i + k] !== phraseTokens[k]) { ok = false; break; }
                }
                if (ok) return [i, i + phraseTokens.length - 1];
            }
            return null;
        };

        const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

        // 在指定索引附近寻找目标单词 (用于锚点校准)
        const findMatchIndex = (baseIdx, targetWord, segWords, searchRange) => {
            if (!targetWord || !segWords || !segWords.length) return baseIdx;
            const base = clamp(baseIdx, 0, segWords.length - 1);

            for (let offset of searchRange) {
                let idx = base + offset;
                if (idx >= 0 && idx < segWords.length) {
                    const w = segWords[idx];
                    const wText = clean(w.word || w.text);
                    if (wText === targetWord || wText.startsWith(targetWord) || targetWord.startsWith(wText)) {
                        return idx;
                    }
                }
            }
            return base;
        };

        // 更大的搜索半径：允许 Gemini 的 a/b 有 10 个词以内的误差
        const START_RANGE = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, -1, -2, -3, -4, -5, -6, -7, -8, -9, -10];
        const END_RANGE   = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, -1, -2, -3, -4, -5, -6, -7, -8, -9, -10, -11, -12];

        // 1. 处理新格式
        if (data.s && Array.isArray(data.s)) {
            data.s.forEach(segItem => {
                const segId = segItem.id;
                const targetSeg = (segId >= 0 && segId < segments.length) ? segments[segId] : null;

                if (!segItem.chunks || !Array.isArray(segItem.chunks)) return;

                segItem.chunks.forEach(chunk => {
                    const segWords = targetSeg && targetSeg.words ? targetSeg.words : null;

                    // 没有词级数据也不丢
                    if (!segWords || !segWords.length) {
                        pushFallbackChunk(targetSeg, chunk, segId);
                        return;
                    }

                    const phraseTokens = tokenize(chunk.en);

                    // 先做整句精确匹配：找到就直接用 (最稳)
                    const exact = findExactPhrase(segWords, phraseTokens);

                    let finalStart = null;
                    let finalEnd = null;

                    if (exact) {
                        finalStart = exact[0];
                        finalEnd = exact[1];
                    } else {
                        // 锚点校准 (扩大搜索半径)
                        const a = (typeof chunk.a === "number") ? chunk.a : 0;
                        const b = (typeof chunk.b === "number") ? chunk.b : a;

                        // 同时尝试 0-based 和 1-based 两套坐标，选更靠谱的
                        const candidates = [
                            { s: a,   e: b },
                            { s: a-1, e: b-1 }
                        ];

                        const firstWord = phraseTokens.length ? phraseTokens[0] : "";
                        const lastWord  = phraseTokens.length ? phraseTokens[phraseTokens.length - 1] : "";

                        let best = null;

                        candidates.forEach(c => {
                            const s0 = clamp(c.s, 0, segWords.length - 1);
                            const e0 = clamp(c.e, 0, segWords.length - 1);

                            let st = s0;
                            let ed = e0;

                            if (firstWord) st = findMatchIndex(s0, firstWord, segWords, START_RANGE);

                            const estLen = phraseTokens.length ? phraseTokens.length : Math.max(1, (e0 - s0 + 1));
                            let baseEnd = Math.max(e0, st + estLen - 1);
                            baseEnd = clamp(baseEnd, 0, segWords.length - 1);

                            if (lastWord) ed = findMatchIndex(baseEnd, lastWord, segWords, END_RANGE);

                            const minEnd = st + estLen - 1;
                            if (ed < minEnd) ed = Math.min(segWords.length - 1, minEnd);

                            const wStart = clean(segWords[st] ? (segWords[st].word || segWords[st].text) : "");
                            const wEnd   = clean(segWords[ed] ? (segWords[ed].word || segWords[ed].text) : "");

                            const score = (firstWord && wStart === firstWord ? 1 : 0) + (lastWord && wEnd === lastWord ? 1 : 0);

                            const candidate = { st, ed, score };

                            if (!best || candidate.score > best.score) best = candidate;
                        });

                        if (best) {
                            // 如果连首尾词都对不上，就别冒险切错词了，直接走兜底显示原文
                            if (phraseTokens.length && best.score === 0) {
                                finalStart = null;
                                finalEnd = null;
                            } else {
                                finalStart = best.st;
                                finalEnd = best.ed;
                            }
                        }
                    }

                    // 最终兜底：任何异常都不丢块
                    if (finalStart === null || finalEnd === null || finalStart > finalEnd) {
                        pushFallbackChunk(targetSeg, chunk, segId);
                        return;
                    }

                    if (finalStart < 0 || finalStart >= segWords.length) {
                        pushFallbackChunk(targetSeg, chunk, segId);
                        return;
                    }

                    finalEnd = clamp(finalEnd, 0, segWords.length - 1);

                    const chunkWords = segWords.slice(finalStart, finalEnd + 1);

                    if (!chunkWords.length) {
                        pushFallbackChunk(targetSeg, chunk, segId);
                        return;
                    }

                    chunkItems.push({
                        words: chunkWords,
                        start: chunkWords[0].start,
                        end: chunkWords[chunkWords.length - 1].end,
                        ch: chunk.zh || " ",
                        rawEn: chunk.en || "",
                        isFallback: false,
                        segId: segId
                    });
                });
            });
        }
        // 2. 处理旧格式
        else {
            const items = Array.isArray(data) ? data : (data.items || []);
            chunkItems = items.map(item => {
                const seg = segments[item.segment_id];
                if (!seg || !seg.words || !seg.words.length) {
                    const [st, ed] = getSegTimeRange(seg);
                    return {
                        ...item,
                        words: [],
                        start: st,
                        end: ed,
                        ch: item.ch || item.zh || " ",
                        rawEn: item.en || "",
                        isFallback: true,
                        segId: item.segment_id
                    };
                }

                const startIdx = (item.w_start_1based || 1) - 1;
                const endIdx = (item.w_end_1based || seg.words.length);
                const chunkWords = seg.words.slice(startIdx, endIdx);

                if (!chunkWords.length) {
                    const [st, ed] = getSegTimeRange(seg);
                    return {
                        ...item,
                        words: [],
                        start: st,
                        end: ed,
                        ch: item.ch || item.zh || " ",
                        rawEn: item.en || "",
                        isFallback: true,
                        segId: item.segment_id
                    };
                }

                return {
                    ...item,
                    words: chunkWords,
                    start: chunkWords[0].start,
                    end: chunkWords[chunkWords.length - 1].end,
                    isFallback: false,
                    rawEn: item.en || ""
                };
            }).filter(item => item !== null);
        }

        hasAiChunkData = chunkItems.length > 0;
        toggleChunkBtn.innerText = hasAiChunkData ? "AI切分(已就绪)" : "AI切分";
        if (isChunkMode) renderChunkMode();
    }
    // === Transcript/chunk context matching logic ===
    function rebuildVocabMatching() {
        vocabMatchMap.clear();
        if (!segments.length || !globalVocab.length) return;

        const normalize = (str) => str.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");

        globalVocab.forEach(vData => {
            const anchorText = vData.match_context ? vData.match_context : vData.word;
            const targetWord = vData.word;

            const anchorTokens = anchorText.trim().split(/\s+/).map(normalize).filter(t => t);
            const targetTokens = targetWord.trim().split(/\s+/).map(normalize).filter(t => t);

            if (anchorTokens.length === 0 || targetTokens.length === 0) return;

            for (let i = 0; i <= words.length - anchorTokens.length; i++) {
                let isAnchorMatch = true;
                for (let k = 0; k < anchorTokens.length; k++) {
                    const docWord = words[i + k].word || words[i + k].text || "";
                    if (normalize(docWord) !== anchorTokens[k]) {
                        isAnchorMatch = false;
                        break;
                    }
                }

                if (isAnchorMatch) {
                    let offsetInAnchor = -1;
                    for(let m = 0; m <= anchorTokens.length - targetTokens.length; m++) {
                        let subMatch = true;
                        for(let n = 0; n < targetTokens.length; n++) {
                            if(anchorTokens[m + n] !== targetTokens[n]) {
                                subMatch = false;
                                break;
                            }
                        }
                        if(subMatch) {
                            offsetInAnchor = m;
                            break; 
                        }
                    }

                    if (offsetInAnchor !== -1) {
                        const realStartIndex = i + offsetInAnchor;
                        const groupIndices = [];
                        for (let len = 0; len < targetTokens.length; len++) {
                            const exactIndex = realStartIndex + len;
                            groupIndices.push(exactIndex);
                            vocabMatchMap.set(exactIndex, { 
                                data: vData, 
                                group: groupIndices 
                            });
                        }
                    }
                }
            }
        });
    }

    // === Main transcript/chunk rendering ===
    
    // 1. Normal Mode Render
    function renderTranscript() {
      transcriptContainer.innerHTML = '';
      transcriptContainer.classList.remove('chunk-mode');
      lastActiveSegIndex = -1; 
      
      if (!segments.length && words.length) { 
        const div = document.createElement('div');
        div.className = 'transcript-line';
        renderWordsToContainer(words, div);
        transcriptContainer.appendChild(div);
        return;
      }
      if (!segments.length) return;

      segments.forEach((seg, sIdx) => {
        const lineDiv = document.createElement('div');
        lineDiv.className = 'transcript-line';
        lineDiv.id = `segment-${sIdx}`; 

        if (seg.words) renderWordsToContainer(seg.words, lineDiv);

        if (seg.translation) {
            const details = document.createElement('details');
            details.className = 'grok-box has-content'; 
            details.id = `note-${sIdx}`; 
            
            const summary = document.createElement('summary');
            summary.className = 'grok-summary';
            summary.innerText = ''; 
            const content = document.createElement('div');
            content.className = 'grok-content';
            content.innerText = seg.translation;
            details.appendChild(summary);
            details.appendChild(content);
            lineDiv.appendChild(details);
        }
        transcriptContainer.appendChild(lineDiv);
      });
    }

    // 2. AI Chunk Mode Render (Modified)
    function renderChunkMode() {
        transcriptContainer.innerHTML = '';
        transcriptContainer.classList.add('chunk-mode');
        lastActiveChunkIndex = -1;

        if (chunkCnMode === 'focus') {
            transcriptContainer.classList.add('cn-mode-focus');
        } else {
            transcriptContainer.classList.remove('cn-mode-focus');
        }

        if (!chunkItems.length) {
            transcriptContainer.innerHTML = '<div style="padding:20px;text-align:center;">暂无 AI 切分数据，请点击上方“AI切分”加载 JSON。</div>';
            return;
        }
        adjustChunkNoteArrowSizeByGap();
        chunkItems.forEach((chunk, idx) => {
            const chunkBlock = document.createElement('div');
            chunkBlock.className = 'chunk-block';
            chunkBlock.id = `chunk-${idx}`;
            const chunkRef = getChunkRef(chunk, idx);
            chunkBlock.dataset.chunkRef = chunkRef;
            chunkBlock.dataset.chunkIdx = String(idx);
            if (selectedSentence && selectedSentence.chunkRef === chunkRef) {
                chunkBlock.classList.add('chunk-selected');
            }
            
            // 如果该句在字典里记录为 true，加上 manual-show 类
            if (manualChunkStates[idx]) {
                chunkBlock.classList.add('manual-show');
            }
            
            const rowDiv = document.createElement('div');
            rowDiv.className = 'chunk-row';
            const leftDiv = document.createElement('div');
            leftDiv.className = 'chunk-left';

            const enDiv = document.createElement('div');
            enDiv.className = 'chunk-en';
            if (chunk.words && chunk.words.length) {
                renderWordsToContainer(chunk.words, enDiv);
            } else {
                enDiv.textContent = chunk.rawEn || "";
            }
            leftDiv.appendChild(enDiv);

            const cnDiv = document.createElement('div');
            cnDiv.className = 'chunk-cn';
            if (!chunkCnVisible) cnDiv.classList.add('hidden-cn');
            
            cnDiv.innerText = chunk.ch || " "; // 占位，确保可点
            
            cnDiv.title = "点击显示/隐藏中文";
            cnDiv.onclick = (e) => {
                e.stopPropagation(); 
                toggleManualChunkState(idx, chunkBlock);
            };

            leftDiv.appendChild(cnDiv);
            rowDiv.appendChild(leftDiv);

            const notesForChunk = getChunkNotesForRef(chunkRef);
            if (notesForChunk.length > 0) {
                markChunkWordsByNotes(enDiv, notesForChunk);
            } else {
                clearChunkWordAnnotations(enDiv);
            }
            chunkBlock.appendChild(rowDiv);

            chunkBlock.addEventListener('mousedown', (e) => {
                if (e.button !== 0) return;
                if (e.target.closest('.chunk-note-tag')) return;
                chunkPointerDown = {
                    chunkRef,
                    x: e.clientX,
                    y: e.clientY
                };
            });

            chunkBlock.onclick = (e) => {
                if (e.target.closest('.chunk-note-tag')) return;
                const moved = !!(chunkPointerDown && chunkPointerDown.chunkRef === chunkRef && ((Math.abs(e.clientX - chunkPointerDown.x) > 4) || (Math.abs(e.clientY - chunkPointerDown.y) > 4)));
                chunkPointerDown = null;
                if (hasActiveTextSelectionWithinChunk() || moved) return;
                selectSentenceFromChunkTarget(chunkBlock);
                audioPlayer.currentTime = chunk.start;
                forceUpdateUI(chunk.start);
            };

            transcriptContainer.appendChild(chunkBlock);
        });
        renderAllChunkNoteTags();
        setChunkNoteVisible(chunkNoteVisible, false);
        tryRestoreChunkNoteDraft();
    }

    function getChunkNotesForRef(chunkRef) {
        return Object.values(chunkNotesMap)
            .filter(n => n && n.chunkRef === chunkRef)
            .sort((a, b) => (a.startGlobal - b.startGlobal) || (a.endGlobal - b.endGlobal));
    }

    function refreshAllChunkNoteVisuals() {
        if (!isChunkMode || !hasAiChunkData) return;
        document.querySelectorAll('#transcript-container .chunk-block').forEach(block => {
            const chunkRef = String(block.dataset.chunkRef || '');
            const enDiv = block.querySelector('.chunk-en');
            if (!enDiv) return;
            const notes = getChunkNotesForRef(chunkRef);
            if (notes.length > 0) markChunkWordsByNotes(enDiv, notes);
            else clearChunkWordAnnotations(enDiv);
        });
        renderAllChunkNoteTags();
        scheduleChunkNoteConnectorRedraw();
    }

    function handleChunkSelectionContextMenu(e) {
        if (!isChunkMode || !hasAiChunkData) return;
        if (chunkNoteModalEl) saveChunkNoteFromModal();
        const chunkBlock = e.target.closest('.chunk-block');
        if (!chunkBlock) {
            closeChunkNoteContextMenu();
            return;
        }
        const enDiv = chunkBlock.querySelector('.chunk-en');
        if (!enDiv) {
            closeChunkNoteContextMenu();
            return;
        }
        const selection = window.getSelection();
        let startGlobal = NaN;
        let endGlobal = NaN;
        let selectedText = '';
        let anchorRect = null;
        if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
            const range = selection.getRangeAt(0);
            if (enDiv.contains(range.commonAncestorContainer)) {
                const selectedSpans = Array.from(enDiv.querySelectorAll('span[id^="word-"]')).filter(span => {
                    try { return range.intersectsNode(span); } catch (err) { return false; }
                });
                if (selectedSpans.length) {
                    const indices = selectedSpans.map(span => parseInt(span.id.replace('word-', ''), 10)).filter(Number.isFinite);
                    if (indices.length) {
                        startGlobal = Math.min(...indices);
                        endGlobal = Math.max(...indices);
                        selectedText = selectedSpans.map(s => s.textContent.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
                        anchorRect = range.getBoundingClientRect();
                    }
                }
            }
        }
        if (!Number.isFinite(startGlobal) || !Number.isFinite(endGlobal)) {
            const nearest = findNearestChunkWord(enDiv, e.clientX, e.clientY);
            if (!nearest) {
                closeChunkNoteContextMenu();
                return;
            }
            const idx = parseInt(String(nearest.id || '').replace('word-', ''), 10);
            if (!Number.isFinite(idx)) {
                closeChunkNoteContextMenu();
                return;
            }
            startGlobal = idx;
            endGlobal = idx;
            selectedText = (nearest.textContent || '').trim();
            anchorRect = nearest.getBoundingClientRect();
        }
        e.preventDefault();
        const chunkRef = chunkBlock.dataset.chunkRef || '';
        const chunkIdx = Number(chunkBlock.dataset.chunkIdx || -1);
        openChunkNoteContextMenu(e.clientX, e.clientY, {
            noteId: makeSelectionNoteId(chunkRef, startGlobal, endGlobal),
            chunkRef,
            chunkIdx,
            startGlobal,
            endGlobal,
            selectedText,
            initialNote: '',
            noteExists: false,
            anchorRect
        });
    }

    // 切换单个句块的手动显示状态
    function toggleManualChunkState(index, blockEl) {
        if (manualChunkStates[index]) {
            delete manualChunkStates[index]; 
            blockEl.classList.remove('manual-show');
        } else {
            manualChunkStates[index] = true; 
            blockEl.classList.add('manual-show');
        }
        localStorage.setItem('manualChunkStates', JSON.stringify(manualChunkStates));
    }

    function renderWordsToContainer(wordList, container) {
      const frag = document.createDocumentFragment();
      wordList.forEach(word => {
          const token = (word.word || word.text || '');
          const m = token.match(/^(\s*[\W]*)([\w\u00C0-\u024F\u4E00-\u9FFF'-]+)([\W]*)$/) || [token, '', token, ''];
          const coreTxt = m[2] || token.trim(); 
          const leadTxt = m[1] || '';
          const trailTxt = m[3] || '';

          if(leadTxt) frag.appendChild(makeSpan(leadTxt, -1));
          
          const coreSpan = makeSpan(coreTxt, word.globalIndex, true);
          if(markedMap.has(word.globalIndex)) coreSpan.classList.add('marked');
          frag.appendChild(coreSpan);
          
          if(trailTxt) frag.appendChild(makeSpan(trailTxt, -1));
          frag.appendChild(document.createTextNode(' '));
      });
      container.appendChild(frag);
    }

    function makeSpan(text, index, isCore=false) {
        const s = document.createElement('span');
        s.textContent = text;
        
        let hasVisual = false;
        let vocabData = null;

        if (isCore && vocabMatchMap.has(index)) {
            const matchInfo = vocabMatchMap.get(index);
            const isGroupMarked = matchInfo.group.some(idx => markedMap.has(idx));

            if (isGroupMarked) {
                vocabData = matchInfo.data;
                hasVisual = true;
                s.classList.add('has-visual-data');
                s.title = "点击查看图解: " + vocabData.word;
            }
        }

        if(isCore) {
            s.id = `word-${index}`;
            s.style.cursor = 'pointer';
            s.onclick = (e) => { 
                if (isChunkMode && hasActiveTextSelectionWithinChunk()) return;
                e.stopPropagation(); 
                if (isChunkMode) selectSentenceFromChunkTarget(e.currentTarget);
                const w = words[index];
                if(w) { 
                    audioPlayer.currentTime = w.start; 
                    forceUpdateUI(w.start);
                }
                if (hasVisual) {
                    if (!document.body.classList.contains('sidebar-open')) {
                        toggleSidebar(); 
                    }
                    updateVisualHelper(vocabData);
                }
            };
        } else {
            s.className = 'punct';
            if (index !== -1) { 
                 s.onclick = (e) => { 
                     if (isChunkMode && hasActiveTextSelectionWithinChunk()) return;
                     e.stopPropagation(); 
                     if (isChunkMode) selectSentenceFromChunkTarget(e.currentTarget);
                     audioPlayer.currentTime = words[index].start; 
                     forceUpdateUI(words[index].start);
                 };
                 s.style.cursor = 'pointer';
            }
        }
        return s;
    }

    function selectSentenceFromChunkTarget(target) {
        if (!isChunkMode || !hasAiChunkData) return false;
        const chunkBlock = target && target.closest ? target.closest('.chunk-block') : null;
        if (!chunkBlock) return false;
        const chunkRef = String(chunkBlock.dataset.chunkRef || '');
        const idx = Number(chunkBlock.dataset.chunkIdx || '-1');
        if (!chunkRef || idx < 0) return false;
        const enDiv = chunkBlock.querySelector('.chunk-en');
        const text = ((enDiv && enDiv.textContent) || '').replace(/\s+/g, ' ').trim();
        setSelectedSentence({
            index: idx,
            sentenceId: chunkRef,
            chunkRef,
            text
        });
        return true;
    }

    function hasActiveTextSelectionWithinChunk() {
        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;
        const text = selection.toString().replace(/\s+/g, ' ').trim();
        if (!text) return false;
        const range = selection.getRangeAt(0);
        const element = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement;
        return !!(element && element.closest && element.closest('.chunk-en'));
    }

    // === UI toggles + sentence notebook view layer ===
    function toggleSidebar() {
        document.body.classList.toggle('sidebar-open');
        toggleSidebarBtn.classList.toggle('active', document.body.classList.contains('sidebar-open'));
        setTimeout(() => window.dispatchEvent(new Event('resize')), 300);
    }

    function applyNotePreviewWidth() {
        document.documentElement.style.setProperty('--note-preview-width', `${notePreviewWidth}px`);
        document.documentElement.style.setProperty('--note-preview-height', `${notePreviewHeight}px`);
    }

    // Sentence notebook: item metadata + save feedback
    function formatSentenceNoteItemMeta(item, itemId, isEditing = false) {
        if (isEditing) return 'Editing note...';
        if (notePreviewSavedItemId && notePreviewSavedItemId === itemId) return 'Saved just now';
        if (item && item.updatedAt) return `Last saved ${new Date(item.updatedAt).toLocaleString()}`;
        return 'Draft item';
    }

    function triggerSentenceNoteSavedFeedback(itemId = '') {
        notePreviewSavedItemId = String(itemId || '');
        if (notePreviewSavedHintTimer) clearTimeout(notePreviewSavedHintTimer);
        notePreviewSavedHintTimer = setTimeout(() => {
            notePreviewSavedItemId = '';
            renderNotePreviewSidebar();
        }, 1400);
    }

    // Sentence notebook: draft/commit/persist core
    function findSentenceNoteItem(sentenceId, itemId) {
        const record = getSentenceNoteRecord(sentenceId);
        if (!record) return { record: null, item: null, index: -1 };
        const index = record.items.findIndex(item => String(item.itemId || '') === String(itemId || ''));
        return {
            record,
            item: index >= 0 ? record.items[index] : null,
            index
        };
    }

    function discardSentenceNoteDraft(shouldRender = true) {
        if (!sentenceNoteDraft) return;
        if (notePreviewEditingItemId === sentenceNoteDraft.itemId) notePreviewEditingItemId = '';
        sentenceNoteDraft = null;
        if (shouldRender) renderNotePreviewSidebar();
    }

    function commitSentenceNoteDraft(shouldRender = true) {
        if (!sentenceNoteDraft) return false;
        const noteBody = String(sentenceNoteDraft.noteBody || '');
        if (!noteBody.trim()) {
            discardSentenceNoteDraft(shouldRender);
            return false;
        }
        const sentenceId = String(sentenceNoteDraft.sentenceId || '');
        const record = getSentenceNoteRecord(sentenceId);
        if (!record) {
            discardSentenceNoteDraft(shouldRender);
            return false;
        }
        const now = Date.now();
        const committed = normalizeSentenceNoteItem(sentenceId, {
            itemId: sentenceNoteDraft.itemId,
            selectedText: sentenceNoteDraft.selectedText,
            noteBody,
            createdAt: sentenceNoteDraft.createdAt || now,
            updatedAt: now
        }, sentenceNoteDraft.itemId);
        record.items.push(committed);
        sentenceNotesMap[sentenceId] = record;
        const committedItemId = committed.itemId;
        sentenceNoteDraft = null;
        notePreviewEditingItemId = '';
        saveSentenceNotesDebounced();
        triggerSentenceNoteSavedFeedback(committedItemId);
        if (shouldRender) renderNotePreviewSidebar();
        return true;
    }

    function persistSentenceNoteItem(sentenceId, itemId, shouldRender = true) {
        const { record, item, index } = findSentenceNoteItem(sentenceId, itemId);
        if (!record || !item || index < 0) return false;
        const nextBody = String(item.noteBody || '');
        if (!nextBody.trim()) {
            if (notePreviewList) notePreviewListScrollTop = notePreviewList.scrollTop;
            record.items.splice(index, 1);
            if (!record.items.length) delete sentenceNotesMap[sentenceId];
            else sentenceNotesMap[sentenceId] = record;
            notePreviewEditingItemId = '';
            saveSentenceNotesDebounced();
            if (shouldRender) renderNotePreviewSidebar();
            return false;
        }
        item.updatedAt = Date.now();
        sentenceNotesMap[sentenceId] = record;
        notePreviewEditingItemId = '';
        saveSentenceNotesDebounced();
        triggerSentenceNoteSavedFeedback(itemId);
        if (shouldRender) renderNotePreviewSidebar();
        return true;
    }

    function persistSelectedSentenceNote() {
        if (!selectedSentence) return;
        if (sentenceNoteDraft && sentenceNoteDraft.sentenceId === selectedSentence.sentenceId) {
            commitSentenceNoteDraft(false);
        }
        if (notePreviewEditingItemId) {
            persistSentenceNoteItem(String(selectedSentence.sentenceId || ''), notePreviewEditingItemId, false);
        }
        persistSentenceNotesForCurrentDoc();
        renderNotePreviewSidebar();
    }

    // Sentence notebook: rendering + interaction wiring
    function buildSentenceNoteItemElement(sentenceId, item, { isDraft = false } = {}) {
        const wrapper = document.createElement('article');
        wrapper.className = 'sentence-note-item';
        wrapper.dataset.itemId = String(item.itemId || '');
        if (isDraft) wrapper.classList.add('is-draft');
        if (notePreviewEditingItemId && notePreviewEditingItemId === item.itemId) wrapper.classList.add('is-editing');

        const selectedTextEl = document.createElement('p');
        selectedTextEl.className = 'sentence-note-item-text';
        selectedTextEl.textContent = String(item.selectedText || '').trim() || 'Selected text';
        wrapper.appendChild(selectedTextEl);

        const textarea = document.createElement('textarea');
        textarea.className = 'sentence-note-item-body';
        textarea.placeholder = 'Write note for this selected text...';
        textarea.value = String(item.noteBody || '');
        textarea.dataset.itemId = String(item.itemId || '');
        textarea.dataset.sentenceId = String(sentenceId || '');
        textarea.dataset.isDraft = isDraft ? 'true' : 'false';
        wrapper.appendChild(textarea);

        const meta = document.createElement('div');
        meta.className = 'sentence-note-item-meta';
        if (notePreviewEditingItemId && notePreviewEditingItemId === item.itemId) meta.classList.add('is-editing');
        if (notePreviewSavedItemId && notePreviewSavedItemId === item.itemId) meta.classList.add('is-saved');
        meta.textContent = formatSentenceNoteItemMeta(item, item.itemId, notePreviewEditingItemId === item.itemId);
        wrapper.appendChild(meta);

        textarea.addEventListener('focus', () => {
            notePreviewSavedItemId = '';
            notePreviewEditingItemId = String(item.itemId || '');
            if (notePreviewSidebar) notePreviewSidebar.classList.add('note-editing');
            wrapper.classList.add('is-editing');
            meta.classList.remove('is-saved');
            meta.classList.add('is-editing');
            meta.textContent = 'Editing note...';
            textarea.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        });
        textarea.addEventListener('input', (e) => {
            const value = String(e.target.value || '');
            notePreviewSavedItemId = '';
            notePreviewEditingItemId = String(item.itemId || '');
            if (isDraft && sentenceNoteDraft && sentenceNoteDraft.itemId === item.itemId) {
                sentenceNoteDraft.noteBody = value;
                sentenceNoteDraft.updatedAt = Date.now();
            } else {
                const found = findSentenceNoteItem(sentenceId, item.itemId);
                if (found.item) {
                    found.item.noteBody = value;
                    sentenceNotesMap[String(sentenceId || '')] = found.record;
                }
            }
            wrapper.classList.add('is-editing');
            meta.classList.remove('is-saved');
            meta.classList.add('is-editing');
            meta.textContent = 'Editing note...';
        });
        textarea.addEventListener('blur', () => {
            if (isDraft) commitSentenceNoteDraft();
            else persistSentenceNoteItem(String(sentenceId || ''), String(item.itemId || ''));
        });
        return wrapper;
    }

    function renderNotePreviewSidebar() {
        if (!notePreviewSidebar || !notePreviewEmpty || !notePreviewList) return;
        const previousScrollTop = notePreviewList.scrollTop;
        applyNotePreviewWidth();
        document.body.classList.toggle('note-preview-open', !!notePreviewVisible);
        if (toggleNotePreviewBtn) toggleNotePreviewBtn.classList.toggle('active', !!notePreviewVisible);
        notePreviewSidebar.classList.toggle('note-editing', !!notePreviewEditingItemId);
        notePreviewSidebar.classList.toggle('note-has-selection', !!selectedSentence);
        if (!selectedSentence) {
            showNotePreviewEmptyState('No sentence selected\nClick a sentence to view its note here.');
            return;
        }
        const sentenceId = String(selectedSentence.sentenceId || '');
        const items = getSortedSentenceNoteItems(sentenceId);
        const hasDraft = !!(sentenceNoteDraft && sentenceNoteDraft.sentenceId === sentenceId);
        const renderItems = hasDraft ? [...items, sentenceNoteDraft] : items;
        if (!renderItems.length) {
            showNotePreviewEmptyState('No note items yet.\nSelect a word or phrase in this sentence to start a note.');
            return;
        }
        notePreviewEmpty.hidden = true;
        notePreviewList.hidden = false;
        notePreviewList.innerHTML = '';
        const frag = document.createDocumentFragment();
        renderItems.forEach(item => {
            frag.appendChild(buildSentenceNoteItemElement(sentenceId, item, {
                isDraft: !!(sentenceNoteDraft && sentenceNoteDraft.itemId === item.itemId)
            }));
        });
        notePreviewList.appendChild(frag);
        if (notePreviewPendingScrollItemId) {
            const target = notePreviewList.querySelector(`.sentence-note-item[data-item-id="${CSS.escape(notePreviewPendingScrollItemId)}"]`);
            if (target) {
                requestAnimationFrame(() => {
                    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                });
            }
            notePreviewPendingScrollItemId = '';
            notePreviewListScrollTop = notePreviewList.scrollTop;
            return;
        }
        notePreviewList.scrollTop = Number.isFinite(notePreviewListScrollTop) ? notePreviewListScrollTop : previousScrollTop;
        notePreviewListScrollTop = notePreviewList.scrollTop;
    }

    function showNotePreviewEmptyState(message) {
        notePreviewEmpty.hidden = false;
        notePreviewEmpty.textContent = message;
        notePreviewList.hidden = true;
        notePreviewList.innerHTML = '';
        notePreviewListScrollTop = 0;
    }

    // Sentence notebook: panel visibility + sentence selection
    function toggleNotePreviewSidebar(forceState = null) {
        notePreviewVisible = forceState === null ? !notePreviewVisible : !!forceState;
        try { localStorage.setItem('notePreviewVisible', notePreviewVisible ? 'true' : 'false'); } catch (err) {}
        renderNotePreviewSidebar();
        setTimeout(() => window.dispatchEvent(new Event('resize')), 50);
    }

    function setSelectedSentence(nextSentence) {
        persistSelectedSentenceNote();
        notePreviewSavedItemId = '';
        notePreviewEditingItemId = '';
        selectedSentence = nextSentence ? { ...nextSentence } : null;
        renderNotePreviewSidebar();
    }

    function updateSentenceFocusPhrase(sentence, focusPhrase) {
        if (!sentence) return;
        const sentenceId = String(sentence.sentenceId || '');
        const nextSelectedText = String(focusPhrase || '').replace(/\s+/g, ' ').trim();
        if (!sentenceId || !nextSelectedText) return;
        persistSelectedSentenceNote();
        notePreviewSavedItemId = '';
        notePreviewEditingItemId = '';
        selectedSentence = { ...sentence };
        sentenceNoteDraft = {
            sentenceId,
            itemId: makeSentenceNoteItemId(sentenceId),
            selectedText: nextSelectedText,
            noteBody: '',
            createdAt: Date.now(),
            updatedAt: Date.now()
        };
        notePreviewEditingItemId = sentenceNoteDraft.itemId;
        notePreviewPendingScrollItemId = sentenceNoteDraft.itemId;
        renderNotePreviewSidebar();
    }

    // Sentence notebook: selection capture + import/export integration
    function getSelectionChunkSentence() {
        if (!isChunkMode || !hasAiChunkData) return null;
        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
        const selectedText = selection.toString().replace(/\s+/g, ' ').trim();
        if (!selectedText) return null;
        const range = selection.getRangeAt(0);
        const startElement = range.startContainer.nodeType === Node.ELEMENT_NODE
            ? range.startContainer
            : range.startContainer.parentElement;
        const endElement = range.endContainer.nodeType === Node.ELEMENT_NODE
            ? range.endContainer
            : range.endContainer.parentElement;
        const startBlock = startElement && startElement.closest ? startElement.closest('.chunk-block') : null;
        const endBlock = endElement && endElement.closest ? endElement.closest('.chunk-block') : null;
        if (!startBlock || !endBlock || startBlock !== endBlock) return null;
        const enDiv = startBlock.querySelector('.chunk-en');
        if (!enDiv || !enDiv.contains(range.commonAncestorContainer)) return null;
        const sentenceId = String(startBlock.dataset.chunkRef || '');
        const index = Number(startBlock.dataset.chunkIdx || '-1');
        const text = (enDiv.textContent || '').replace(/\s+/g, ' ').trim();
        if (!sentenceId || index < 0) return null;
        return {
            sentenceId,
            chunkRef: sentenceId,
            index,
            text,
            focusPhrase: selectedText
        };
    }

    function maybeCaptureSentenceFocusPhrase() {
        const selected = getSelectionChunkSentence();
        if (!selected) return false;
        updateSentenceFocusPhrase(selected, selected.focusPhrase);
        return true;
    }

    function applyImportedSentenceNotesSnapshot(data) {
        if (!isPlainObjectRecord(data)) {
            throw new Error('invalid sentence notebook json');
        }
        const importDocId = String(data.docId || '');
        if (!importDocId) {
            throw new Error('missing docId');
        }
        if (importDocId !== currentDocId) {
            throw new Error('docId mismatch');
        }
        if (!isPlainObjectRecord(data.notes)) {
            throw new Error('missing notes payload');
        }
        sentenceNotesMap = normalizeSentenceNotesScope(data.notes);
        allSentenceNotesByDoc[currentDocId] = normalizeSentenceNotesScope(sentenceNotesMap);
        sentenceNoteDraft = null;
        notePreviewEditingItemId = '';
        notePreviewSavedItemId = '';
        saveToDB(getSentenceNotesStorageKey(), allSentenceNotesByDoc);
        renderNotePreviewSidebar();
    }

    function initNotePreviewResize() {
        if (notePreviewResizeHandle && notePreviewSidebar) {
            notePreviewResizeHandle.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const startX = e.clientX;
                const startWidth = notePreviewWidth;
                const move = (ev) => {
                    const delta = startX - ev.clientX;
                    notePreviewWidth = Math.max(280, Math.min(520, startWidth + delta));
                    if (!notePreviewResizeRaf) {
                        notePreviewResizeRaf = requestAnimationFrame(() => {
                            notePreviewResizeRaf = 0;
                            applyNotePreviewWidth();
                        });
                    }
                };
                const up = () => {
                    document.removeEventListener('mousemove', move);
                    document.removeEventListener('mouseup', up);
                    document.body.classList.remove('note-preview-resizing');
                    if (notePreviewResizeRaf) {
                        cancelAnimationFrame(notePreviewResizeRaf);
                        notePreviewResizeRaf = 0;
                    }
                    applyNotePreviewWidth();
                    try { localStorage.setItem('notePreviewWidth', String(notePreviewWidth)); } catch (err) {}
                };
                document.body.classList.add('note-preview-resizing');
                document.addEventListener('mousemove', move);
                document.addEventListener('mouseup', up);
            });
        }
        if (notePreviewResizeHandleY && notePreviewSidebar) {
            notePreviewResizeHandleY.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const startY = e.clientY;
                const startHeight = notePreviewHeight;
                const move = (ev) => {
                    const delta = ev.clientY - startY;
                    notePreviewHeight = Math.max(420, Math.min(window.innerHeight - 28, startHeight + delta));
                    if (!notePreviewResizeRaf) {
                        notePreviewResizeRaf = requestAnimationFrame(() => {
                            notePreviewResizeRaf = 0;
                            applyNotePreviewWidth();
                        });
                    }
                };
                const up = () => {
                    document.removeEventListener('mousemove', move);
                    document.removeEventListener('mouseup', up);
                    document.body.classList.remove('note-preview-resizing-y');
                    if (notePreviewResizeRaf) {
                        cancelAnimationFrame(notePreviewResizeRaf);
                        notePreviewResizeRaf = 0;
                    }
                    applyNotePreviewWidth();
                    try { localStorage.setItem('notePreviewHeight', String(notePreviewHeight)); } catch (err) {}
                };
                document.body.classList.add('note-preview-resizing-y');
                document.addEventListener('mousemove', move);
                document.addEventListener('mouseup', up);
            });
        }
    }

    function toggleChunkMode(forceState = null) {
        if (!chunkItems || chunkItems.length === 0 || !hasAiChunkData) {
            chunkFileInput.click(); 
            return;
        }

        const newState = forceState !== null ? forceState : !isChunkMode;
        if (newState === isChunkMode) return;
        
        // Scroll Anchoring
        let anchorRatio = 0;
        const container = document.getElementById('main-app-area');
        let anchorEl = null;
        if (isChunkMode) {
             anchorEl = document.querySelector('.chunk-active') || document.querySelector('.chunk-block');
        } else {
             anchorEl = document.querySelector('.sentence-active') || document.querySelector('.transcript-line');
        }

        if (anchorEl) {
            const rect = anchorEl.getBoundingClientRect();
            const containerRect = container.getBoundingClientRect();
            anchorRatio = (rect.top - containerRect.top);
        }

        isChunkMode = newState;
        if (!isChunkMode) {
            lastAiPrevTapChunkIndex = -1;
            lastAiPrevTapAt = 0;
        }
        localStorage.setItem('isChunkMode', isChunkMode);
        toggleChunkBtn.classList.toggle('active', isChunkMode);
        closeChunkNoteContextMenu();
        closeChunkNotePopover();
        
        if (isChunkMode) {
            renderChunkMode();
        } else {
            renderTranscript();
            document.querySelectorAll('.chunk-note-tag').forEach(el => el.remove());
            clearChunkNoteConnectors();
        }
        
        requestAnimationFrame(() => {
            forceUpdateUI(audioPlayer.currentTime);
            
            let newAnchor = null;
             if (isChunkMode) {
                 newAnchor = document.querySelector('.chunk-active');
            } else {
                 newAnchor = document.querySelector('.sentence-active');
            }
            
            if (newAnchor) {
                 const rect = newAnchor.getBoundingClientRect();
                 const currentTop = rect.top - container.getBoundingClientRect().top;
                 container.scrollTop += (currentTop - anchorRatio);
            }
        });
    }

    function setChunkCnVisible(value, persist=true) {
        if (!isChunkMode) return;
        chunkCnVisible = !!value;
        if (persist) localStorage.setItem('chunkCnVisible', chunkCnVisible);
        const els = document.querySelectorAll('.chunk-cn');
        els.forEach(el => {
            if (chunkCnVisible) el.classList.remove('hidden-cn');
            else el.classList.add('hidden-cn');
        });
    }

    function toggleChunkCn() {
        if (!isChunkMode) return;
        setChunkCnVisible(!chunkCnVisible, true);
    }

    function updateChunkCnHoldBtn() {
        const btn = document.getElementById('btn-chunk-cn-hold');
        if (!btn) return;
        btn.classList.toggle('active', chunkCnHoldMode);
        btn.innerText = chunkCnHoldMode ? '按住' : '持续';
    }

    function toggleChunkCnHoldMode() {
        chunkCnHoldMode = !chunkCnHoldMode;
        localStorage.setItem('chunkCnHoldMode', chunkCnHoldMode);
        updateChunkCnHoldBtn();
    }

    function beginHoldChunkCn() {
        if (!isChunkMode) return;
        if (isHoldingChunkCn) return;
        isHoldingChunkCn = true;
        holdPrevChunkCnVisible = chunkCnVisible;
        const container = document.getElementById('transcript-container');
        holdPrevHadFocusClass = container.classList.contains('cn-mode-focus');
        // 临时强制聚焦，只显示当前句块的中文
        if (!holdPrevHadFocusClass) container.classList.add('cn-mode-focus');
        // 临时显示中文（不写入本地存储）
        if (!chunkCnVisible) setChunkCnVisible(true, false);
    }

    function endHoldChunkCn() {
        if (!isChunkMode) return;
        if (!isHoldingChunkCn) return;
        isHoldingChunkCn = false;
        const container = document.getElementById('transcript-container');
        if (holdPrevHadFocusClass === false) container.classList.remove('cn-mode-focus');
        if (holdPrevChunkCnVisible === false) setChunkCnVisible(false, false);
        holdPrevChunkCnVisible = null;
        holdPrevHadFocusClass = null;
    }

    // Toggle Focus Mode

    function toggleChunkFocusMode() {
        if (!isChunkMode) return;

        const btn = document.getElementById('btn-chunk-focus');
        const container = document.getElementById('transcript-container');

        if (chunkCnMode === 'global') {
            chunkCnMode = 'focus';
            btn.innerText = "聚"; // 按钮变文字
            btn.classList.add('active'); // 按钮变色
            container.classList.add('cn-mode-focus'); // 添加 CSS 类
        } else {
            chunkCnMode = 'global';
            btn.innerText = "全";
            btn.classList.remove('active');
            container.classList.remove('cn-mode-focus');
        }
        
        // 保存状态
        localStorage.setItem('chunkCnMode', chunkCnMode);
    }

    // Shadow Toggle Logic
    function toggleChunkShadow() {
        isChunkShadowOn = !isChunkShadowOn;
        localStorage.setItem('isChunkShadowOn', isChunkShadowOn);
        
        if (isChunkShadowOn) {
            document.body.classList.remove('hide-chunk-shadow');
        } else {
            document.body.classList.add('hide-chunk-shadow');
        }
        updateShadowBtnText();
    }
    
    function updateShadowBtnText() {
        const btn = document.getElementById('btn-toggle-shadow-manual');
        if(btn) btn.innerText = isChunkShadowOn ? "显示中 (S)" : "已隐藏 (S)";
    }
    
    function toggleChunkShadowManual() {
        toggleChunkShadow();
    }

    function updateVisualHelper(target) {
        if (!target) return;

        document.getElementById('placeholder').style.display = 'none';
        document.getElementById('info-card').style.display = 'flex'; 

        const wordEl = document.getElementById('show-word');
        const ctxEl  = document.getElementById('show-context');
        const wordTxt = (target.word || '').trim();
        const ctxTxt  = (target.match_context || '').trim();
        wordEl.innerText = wordTxt;
        if (!ctxTxt || ctxTxt === wordTxt) {
            ctxEl.innerText = '';
            ctxEl.hidden = true;
        } else {
            ctxEl.innerText = ctxTxt;
            ctxEl.hidden = false;
        }
        document.getElementById('show-meaning').innerText = target.meaning;
        document.getElementById('show-not').innerText = target.not_meaning || ""; 

        const sceneList = document.getElementById('scene-list');
        sceneList.innerHTML = ''; 

        if (target.visual_scenes && target.visual_scenes.length > 0) {
            target.visual_scenes.forEach((scene, index) => {
                const btn = document.createElement('div');
                btn.className = 'scene-btn';
                btn.innerText = scene.desc; 
                
                btn.onclick = function() {
                    document.querySelectorAll('.scene-btn').forEach(b => b.classList.remove('active'));
                    btn.classList.add('active');
                    activateSearch(target.word, index, scene.query);
                };
                sceneList.appendChild(btn);
            });
            sceneList.firstChild.click();
        }
    }

    function activateSearch(word, sceneIndex, query) {
        const safeKey = word.replace(/[^a-zA-Z0-9]/g, '_') + '_' + sceneIndex;
        const pool = document.getElementById('search-pool');
        Array.from(pool.children).forEach(child => child.style.display = 'none');

        let targetDiv = document.getElementById('wrapper_' + safeKey);

        if (targetDiv) {
            targetDiv.style.display = 'block';
        } else {
            targetDiv = document.createElement('div');
            targetDiv.id = 'wrapper_' + safeKey;
            targetDiv.className = 'search-instance';
            targetDiv.style.display = 'block';
            pool.appendChild(targetDiv);

            if (window.google && google.search && google.search.cse && google.search.cse.element) {
                google.search.cse.element.render({
                    div: targetDiv.id,
                    tag: 'searchresults-only',
                    gname: safeKey, 
                    attributes: { defaultToImageSearch: "true", disableWebSearch: "true" }
                });
                
                var element = google.search.cse.element.getElement(safeKey);
                if (element) element.execute(query);
            }
        }
    }

    function cycleHighlightMode() {
        highlightMode = (highlightMode + 1) % 3;
        lastActiveSegIndex = -1; 
        updateHighlightModeUI();
        forceUpdateUI(audioPlayer.currentTime);
    }

    function updateHighlightModeUI() {
        const txt = ['高亮:关', '高亮:词', '高亮:句'][highlightMode];
        highlightModeBtn.textContent = txt;
        highlightModeBtn.classList.toggle('active', highlightMode !== 0);
    }

    function findChunkIndexByTime(t) {
        if (!chunkItems || chunkItems.length === 0) return -1;
        let lo = 0, hi = chunkItems.length - 1;
        let ans = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (t >= chunkItems[mid].start) {
                ans = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        return ans;
    }

    window.mainUpdateHighlight = function(wordIndex) {
        if (isChunkMode) {
             const currentTime = audioPlayer.currentTime;
             const chunkIdx = findChunkIndexByTime(currentTime);
             
             if (wordIndex !== -1) {
                document.querySelectorAll('.word-highlight').forEach(el => el.classList.remove('word-highlight'));
                if (highlightMode === 1) {
                    const span = document.getElementById(`word-${wordIndex}`);
                    if (span) span.classList.add('word-highlight');
                }
             }

             if (chunkIdx !== -1) {
                 if (chunkIdx !== lastActiveChunkIndex) {
                     document.querySelectorAll('.chunk-active').forEach(el => el.classList.remove('chunk-active'));
                     const chunkBlock = document.getElementById(`chunk-${chunkIdx}`);
                     if (chunkBlock) {
                         chunkBlock.classList.add('chunk-active');
                         if (autoFollow && !userScrollSuppress) {
                             chunkBlock.scrollIntoView({behavior: 'smooth', block: 'center'});
                         }
                     }
                     lastActiveChunkIndex = chunkIdx;
                 }
             } else {
                 document.querySelectorAll('.chunk-active').forEach(el => el.classList.remove('chunk-active'));
                 lastActiveChunkIndex = -1;
             }
             return; 
        }

        // === Playback navigation logic (kept intact) ===
        if (wordIndex !== -1) {
            currentWordIndex = wordIndex;
        }

        if (highlightMode === 2) {
            const currentTime = audioPlayer.currentTime;
            const segIdx = segments.findIndex(s => currentTime >= s.start && currentTime <= s.end);

            if (segIdx !== -1) {
                if (segIdx !== lastActiveSegIndex) {
                    document.querySelectorAll('.word-highlight').forEach(el => el.classList.remove('word-highlight'));
                    document.querySelectorAll('.sentence-active').forEach(el => el.classList.remove('sentence-active'));
                    
                    const lineDiv = document.getElementById(`segment-${segIdx}`);
                    if (lineDiv) lineDiv.classList.add('sentence-active');
                    if (autoFollow && !userScrollSuppress && lineDiv) {
                        lineDiv.scrollIntoView({behavior: 'smooth', block: 'center'});
                    }
                    lastActiveSegIndex = segIdx;
                }
            } else {
                document.querySelectorAll('.sentence-active').forEach(el => el.classList.remove('sentence-active'));
                lastActiveSegIndex = -1;
            }
            return;
        }

        document.querySelectorAll('.word-highlight').forEach(el => el.classList.remove('word-highlight'));
        document.querySelectorAll('.sentence-active').forEach(el => el.classList.remove('sentence-active'));

        if (highlightMode === 1 && wordIndex !== -1) {
            const span = document.getElementById(`word-${wordIndex}`);
            if (span) span.classList.add('word-highlight');
            if (autoFollow && !userScrollSuppress) {
                if (span) span.scrollIntoView({behavior: 'smooth', block: 'center'});
            }
        }
        lastActiveSegIndex = -1; 
    };

    function bsFindActive(time) {
        if(wordStarts.length === 0) return -1;
        let lo=0, hi=wordStarts.length-1, ans=-1;
        while(lo<=hi){
          let mid=(lo+hi)>>1;
          if(wordStarts[mid]<=time){ ans=mid; lo=mid+1; } else { hi=mid-1; }
        }
        return (ans !== -1 && time < (words[ans].end || words[ans].start+2.0)) ? ans : -1;
    }

    function forceUpdateUI(time) {
        const idx = bsFindActive(time);
        window.mainUpdateHighlight(idx);
    }

    function getSegmentCheckpoints(segIndex) {
        if (segIndex < 0 || segIndex >= segments.length) return [];
        const seg = segments[segIndex];
        let points = [seg.start];
        if (seg.words && seg.words.length > 0) {
            for (let i = 0; i < seg.words.length - 1; i++) {
                const w = seg.words[i];
                const txt = w.word || w.text || '';
                if (/[.。,，?？!！;；:：]/.test(txt)) points.push(seg.words[i+1].start);
            }
        }
        return points;
    }

    function smartBackward() {
        const cur = audioPlayer.currentTime;
        let sIdx = segments.findIndex(s => cur >= s.start && cur <= s.end);
        if (sIdx === -1) {
             let nextIdx = segments.findIndex(s => s.start > cur);
             if (nextIdx > 0) sIdx = nextIdx - 1;
             else if (nextIdx === -1 && segments.length > 0) sIdx = segments.length - 1;
        }
        if (sIdx === -1) { audioPlayer.currentTime = 0; forceUpdateUI(0); return; }

        let points = getSegmentCheckpoints(sIdx);
        let validPoints = points.filter(p => p < cur - 0.5);

        if (validPoints.length > 0) {
            let target = validPoints[validPoints.length - 1];
            audioPlayer.currentTime = Math.max(0, target - 0.15);
            forceUpdateUI(audioPlayer.currentTime);
            return;
        }
        if (sIdx > 0) {
            let prevPoints = getSegmentCheckpoints(sIdx - 1);
            if (prevPoints.length > 0) {
                let target = prevPoints[prevPoints.length - 1];
                audioPlayer.currentTime = Math.max(0, target - 0.15);
            } else {
                audioPlayer.currentTime = Math.max(0, segments[sIdx - 1].start - 0.15);
            }
            forceUpdateUI(audioPlayer.currentTime);
        } else {
            audioPlayer.currentTime = 0;
            forceUpdateUI(0);
        }
    }

    function smartForward() {
        const cur = audioPlayer.currentTime;
        const nextSeg = segments.find(s => s.start > cur + 0.2);
        if (nextSeg) {
            audioPlayer.currentTime = nextSeg.start;
            forceUpdateUI(nextSeg.start);
        }
    }

    function getActiveAiChunkIndex(time = audioPlayer.currentTime) {
        if (!chunkItems || chunkItems.length === 0 || !hasAiChunkData) return -1;
        const idx = findChunkIndexByTime(time);
        if (idx !== -1) return idx;
        return time < chunkItems[0].start ? 0 : chunkItems.length - 1;
    }

    function isAiChunkNavMode() {
        return isChunkMode && hasAiChunkData && Array.isArray(chunkItems) && chunkItems.length > 0;
    }

    function seekAndPlay(targetTime) {
        audioPlayer.currentTime = targetTime;
        forceUpdateUI(targetTime);
        if (audioPlayer.paused) {
            const p = audioPlayer.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
        }
    }

    function aiChunkBackward() {
        const idx = getActiveAiChunkIndex();
        if (idx === -1) return;

        const repeatWindowMs = 600;
        const now = Date.now();
        const isRepeatedPrevOnSameChunk =
            lastAiPrevTapChunkIndex === idx &&
            (now - lastAiPrevTapAt) <= repeatWindowMs;
        const targetIdx = isRepeatedPrevOnSameChunk ? Math.max(0, idx - 1) : idx;
        const targetTime = chunkItems[targetIdx].start;

        seekAndPlay(targetTime);
        lastAiPrevTapChunkIndex = targetIdx;
        lastAiPrevTapAt = now;
    }

    function aiChunkForward() {
        const idx = getActiveAiChunkIndex();
        if (idx === -1) return;

        const targetIdx = Math.min(chunkItems.length - 1, idx + 1);
        const targetTime = chunkItems[targetIdx].start;

        seekAndPlay(targetTime);
        lastAiPrevTapChunkIndex = -1;
        lastAiPrevTapAt = 0;
    }

    // Keep normal mode navigation logic untouched.
    function handleBackwardClickNormalMode() {
        if (highlightMode === 2 && !isChunkMode) jumpPrevSentence();
        else smartBackward();
    }

    // Keep normal mode navigation logic untouched.
    function handleForwardClickNormalMode() {
        if (highlightMode === 2 && !isChunkMode) jumpNextSentence();
        else smartForward();
    }

    function handleBackwardClick() {
        if (isAiChunkNavMode()) aiChunkBackward();
        else handleBackwardClickNormalMode();
    }

    function handleForwardClick() {
        if (isAiChunkNavMode()) aiChunkForward();
        else handleForwardClickNormalMode();
    }

    document.addEventListener('keydown', e => {
        if (isInputLikeTarget(e.target)) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const key = e.key; 
        const lowerKey = key.toLowerCase();
        
        if (key === ' ') {
            e.preventDefault();
            audioPlayer.paused ? audioPlayer.play() : audioPlayer.pause();
        } 
        else if (lowerKey === markKey) {
            e.preventDefault();
            toggleMarkCurrent();
        } 
        else if (lowerKey === notesKey) {
            e.preventDefault();
            toggleCurrentNote(); 
        }
        else if (lowerKey === sidebarKey) { 
            e.preventDefault();
            toggleSidebar();
        }
        else if (lowerKey === chunkCnKey && isChunkMode) {
            e.preventDefault();
            if (chunkCnHoldMode) {
                if (!e.repeat) beginHoldChunkCn();
            } else {
                toggleChunkCn();
            }
        }
        else if (lowerKey === chunkShadowKey && isChunkMode) { 
            e.preventDefault();
            toggleChunkShadow();
        }
        else if (lowerKey === chunkNoteKey && isChunkMode) {
            e.preventDefault();
            setChunkNoteVisible(!chunkNoteVisible, true);
        }
        else if (key === backwardKey) {
            e.preventDefault();
            handleBackwardClick(); 
        }
        else if (key === forwardKey) {
            e.preventDefault();
            handleForwardClick();  
        }
    });

    addEventListener('keyup', e => {
        if (isInputLikeTarget(e.target)) return;
        if (!isChunkMode) return;
        const key = e.key;
        const lowerKey = key.toLowerCase();
        if (lowerKey === chunkCnKey && chunkCnHoldMode) {
            endHoldChunkCn();
        }
    });

    window.addEventListener('blur', () => {
        if (chunkCnHoldMode) endHoldChunkCn();
    });

    document.addEventListener('contextmenu', handleChunkSelectionContextMenu);
    if (chunkNoteCtxAddBtn) {
        chunkNoteCtxAddBtn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!pendingChunkSelectionCtx) return;
            const ctx = pendingChunkSelectionCtx;
            closeChunkNoteContextMenu();
            openChunkNotePopover(ctx);
            const selection = window.getSelection();
            if (selection) {
                try { selection.removeAllRanges(); } catch (err) {}
            }
        });
    }
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            cancelChunkNoteModal();
            closeChunkNoteContextMenu();
            closeChunkNoteDeleteDialog();
            closeChunkNoteExportDialog();
            setSelectedChunkNote('');
        } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedChunkNoteId) {
            const target = e.target;
            if (isInputLikeTarget(target) || (target && target.isContentEditable)) return;
            e.preventDefault();
            openChunkNoteDeleteDialog(selectedChunkNoteId);
        }
    });
    document.addEventListener('mousedown', (e) => {
        document.querySelectorAll('.chunk-note-tag.editing').forEach((tag) => {
            if (tag.contains(e.target)) return;
            const finish = tag.__finishChunkNoteEdit;
            if (typeof finish === 'function') finish(false);
        });
        if (chunkNoteCtxMenu && chunkNoteCtxMenu.style.display === 'block') {
            if (!chunkNoteCtxMenu.contains(e.target)) closeChunkNoteContextMenu();
        }
        if (chunkNoteDeleteDialogEl && !chunkNoteDeleteDialogEl.contains(e.target) && !e.target.closest('.chunk-note-tag')) {
            closeChunkNoteDeleteDialog();
            setSelectedChunkNote('');
        }
        if (chunkNoteExportDialogEl && !chunkNoteExportDialogEl.contains(e.target)) {
            closeChunkNoteExportDialog();
        }
        if (!chunkNoteModalEl) return;
        if (chunkNoteModalEl.contains(e.target)) return;
        saveChunkNoteFromModal();
    }, true);
    window.addEventListener('resize', () => {
        if (!isChunkMode) return;
        scheduleChunkNoteLayoutRefresh();
    });
    window.addEventListener('beforeunload', () => {
        persistChunkNoteDraft(true);
    });

    function toggleCurrentNote() {
        if (isChunkMode) return;
        let targetIdx = -1;
        if (currentWordIndex !== -1) {
            const w = words[currentWordIndex];
            if (w) targetIdx = w.segIndex;
        } else if (lastActiveSegIndex !== -1) {
            targetIdx = lastActiveSegIndex;
        }

        if (targetIdx !== -1) {
            const noteEl = document.getElementById(`note-${targetIdx}`);
            if (noteEl) noteEl.open = !noteEl.open;
        }
    }

    function jumpPrevSentence() {
        const cur = audioPlayer.currentTime;
        let sIdx = segments.findIndex(s => cur >= s.start && cur <= s.end);
        if (sIdx === -1) {
             for(let i=0; i<segments.length; i++) {
                 if(segments[i].start > cur) { sIdx = i - 1; break; }
             }
             if(sIdx === -1 && segments.length > 0 && cur > segments[segments.length-1].end) sIdx = segments.length - 1;
        }
        let targetTime = 0;
        if (sIdx !== -1) {
            const seg = segments[sIdx];
            if (cur - seg.start > 1.5) targetTime = seg.start;
            else {
                if (sIdx > 0) targetTime = segments[sIdx - 1].start;
                else targetTime = 0;
            }
        }
        audioPlayer.currentTime = targetTime;
        forceUpdateUI(targetTime);
    }

    function jumpNextSentence() {
        const cur = audioPlayer.currentTime;
        const next = segments.find(s => s.start > cur + 0.5);
        if(next) {
            audioPlayer.currentTime = next.start;
            forceUpdateUI(next.start);
        }
    }

    function toggleMarkCurrent() {
        if(currentWordIndex === -1) return;
        const w = words[currentWordIndex];
        
        if(markedMap.has(currentWordIndex)) {
            markedMap.delete(currentWordIndex);
        } else {
            markedMap.set(currentWordIndex, { word: w.word, start: w.start, globalIndex: currentWordIndex });
        }
        const arr = Array.from(markedMap.values());
        saveToDB('marks', arr);
        
        if(isChunkMode) renderChunkMode(); else renderTranscript();
    }

    highlightColorInput.addEventListener('input', e => {
        document.documentElement.style.setProperty('--word-highlight-bg', e.target.value);
        localStorage.setItem('highlightColor', e.target.value);
    });
    sentenceColorInput.addEventListener('input', e => {
        document.documentElement.style.setProperty('--sentence-highlight-bg', e.target.value);
        localStorage.setItem('sentenceColor', e.target.value);
    });

    [hotkeyInput, hotkeyNotesInput, hotkeySidebarInput, hotkeyBackwardInput, hotkeyForwardInput, hotkeyChunkCnInput, hotkeyChunkShadowInput, hotkeyChunkNoteInput].filter(Boolean).forEach(inp => {
       inp.addEventListener('keydown', e => {
           e.preventDefault();
           const validKey = (e.key.length === 1) ? e.key.toLowerCase() : e.key;
           inp.value = validKey;
           
           if(inp === hotkeyInput) { markKey = validKey; localStorage.setItem('markKey', markKey); }
           if(inp === hotkeyNotesInput) { notesKey = validKey; localStorage.setItem('notesKey', notesKey); }
           if(inp === hotkeySidebarInput) { sidebarKey = validKey; localStorage.setItem('sidebarKey', sidebarKey); }
           if(inp === hotkeyChunkCnInput) { chunkCnKey = validKey; localStorage.setItem('chunkCnKey', chunkCnKey); }
           if(inp === hotkeyChunkShadowInput) { chunkShadowKey = validKey; localStorage.setItem('chunkShadowKey', chunkShadowKey); }
           if(inp === hotkeyChunkNoteInput) { chunkNoteKey = validKey; localStorage.setItem('chunkNoteKey', chunkNoteKey); }
           if(inp === hotkeyBackwardInput) { backwardKey = validKey; localStorage.setItem('backwardKey', backwardKey); }
           if(inp === hotkeyForwardInput) { forwardKey = validKey; localStorage.setItem('forwardKey', forwardKey); }
       });
    });

    function applyImportedChunkNotes(data) {
        const arr = Array.isArray(data) ? data : (data && Array.isArray(data.notes) ? data.notes : null);
        if (!arr) throw new Error('invalid chunk notes json');
        const next = {};
        arr.forEach((n, i) => {
            if (!n || typeof n !== 'object') return;
            const chunkRef = String(n.chunkRef || '');
            const startGlobal = Number(n.startGlobal);
            const endGlobal = Number(n.endGlobal);
            const note = String(n.note || '').trim();
            const selectedText = String(n.selectedText || '').trim();
            if (!chunkRef || !Number.isFinite(startGlobal) || !Number.isFinite(endGlobal) || !note) return;
            const id = String(n.id || makeSelectionNoteBaseId(chunkRef, startGlobal, endGlobal));
            next[id] = {
                id,
                chunkRef,
                chunkIdx: Number.isFinite(Number(n.chunkIdx)) ? Number(n.chunkIdx) : -1,
                startGlobal,
                endGlobal,
                selectedText,
                note,
                coordSpace: typeof n.coordSpace === 'string' ? n.coordSpace : undefined,
                x: Number.isFinite(Number(n.x)) ? Number(n.x) : undefined,
                y: Number.isFinite(Number(n.y)) ? Number(n.y) : undefined,
                offsetX: Number.isFinite(Number(n.offsetX)) ? Number(n.offsetX) : undefined,
                offsetY: Number.isFinite(Number(n.offsetY)) ? Number(n.offsetY) : undefined,
                w: Number.isFinite(Number(n.w)) ? Number(n.w) : undefined,
                h: Number.isFinite(Number(n.h)) ? Number(n.h) : undefined,
                autoSize: n.autoSize !== false,
                fontSize: sanitizeChunkNoteFontSize(n.fontSize),
                color: (typeof n.color === 'string' && n.color.trim()) ? n.color.trim() : undefined,
                updatedAt: Number.isFinite(Number(n.updatedAt)) ? Number(n.updatedAt) : Date.now()
            };
        });
        chunkNotesMap = next;
    }

    if (importChunkNotesBtn && importChunkNotesInput) {
        importChunkNotesBtn.addEventListener('click', () => importChunkNotesInput.click());
        importChunkNotesInput.addEventListener('change', e => {
            const f = getFirstFileFromEvent(e);
            if (!f) return;
            readFileAsText(f, (rawText) => {
                try {
                    const data = JSON.parse(rawText);
                    applyImportedChunkNotes(data);
                    saveToDB(getChunkNotesStorageKey(), buildChunkNotesSnapshot());
                    if (hasAiChunkData) {
                        if (!isChunkMode) toggleChunkMode(true);
                        setChunkNoteVisible(true, true);
                        renderChunkMode();
                    }
                    showToast('备注 JSON 已导入', 'success');
                } catch (err) {
                    showError('CHUNK_NOTE_IMPORT', err && err.message ? err.message : 'Invalid notes json');
                }
            });
            e.target.value = '';
        });
    }

    if (exportChunkNotesBtn) {
        exportChunkNotesBtn.addEventListener('click', async () => {
            const snapshot = buildChunkNotesSnapshot();
            const filenameBase = getCurrentAudioFilenameBase('audio');
            const suggestedName = `${filenameBase}_chunk_notes.json`;
            const sameAudioHandle = !!chunkNotesFileHandle && (chunkNotesFileHandleAudioKey === (currentAudioKey || 'default-audio'));
            try {
                if (!sameAudioHandle) {
                    await saveChunkNotesAs(snapshot, suggestedName);
                    showToast('备注已保存', 'success');
                    return;
                }
                openChunkNotesExportConfirmDialog(
                    chunkNotesFileName || suggestedName,
                    async () => {
                        await saveChunkNotesAs(snapshot, suggestedName);
                        showToast('备注已另存', 'success');
                    },
                    async () => {
                        if (!chunkNotesFileHandle) {
                            await saveChunkNotesAs(snapshot, suggestedName);
                        } else {
                            await writeChunkNotesToHandle(chunkNotesFileHandle, snapshot);
                        }
                        showToast('备注已覆盖', 'success');
                    }
                );
            } catch (err) {
                if (err && err.name === 'AbortError') return;
                showError('CHUNK_NOTE_EXPORT', err && err.message ? err.message : 'Export failed');
            }
        });
    }

    importMarksBtn.addEventListener('click', () => importMarksInput.click());
    
    importMarksInput.addEventListener('change', e => {
        const f = getFirstFileFromEvent(e);
        if(!f) return;
        readFileAsText(f, (rawText) => {
            try {
                const arr = validateMarksArray(JSON.parse(rawText), words.length);
                markedMap.clear();
                arr.forEach(mark => {
                    if (mark.globalIndex < words.length) markedMap.set(mark.globalIndex, mark);
                });
                saveToDB('marks', arr); 
                if(isChunkMode) renderChunkMode(); else renderTranscript();
                showToast('Marks imported', 'success');
            } catch(x){ showError('MARKS_IMPORT', x && x.message ? x.message : 'Invalid marks file'); }
        });
    });

    exportJsonBtn.addEventListener('click', () => {
        if(markedMap.size === 0) { showError('MARKS_EMPTY', 'No marks to export'); return; }
        const arr = Array.from(markedMap.values());
        const blob = new Blob([JSON.stringify(arr, null, 2)], {type:'application/json'});
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = 'marks.json';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
    });

    exportMdAllBtn.addEventListener('click', () => {
        if (!segments.length) { showError('TRANSCRIPT_EMPTY', 'No transcript to export'); return; }
        const lines = segments.map(seg => {
            if(!seg.words) return "";
            return seg.words.map(w => {
                const txt = w.word || w.text || "";
                if (markedMap.has(w.globalIndex)) return `**${txt.trim()}**`; 
                return txt.trim();
            }).join(" "); 
        }).join("\n\n");
        const blob = new Blob([lines], {type:'text/plain'});
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = 'transcript_full.txt';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
    });

    function changeSpeed(r) { 
        audioPlayer.playbackRate = r;
        document.querySelectorAll('.speed-btn').forEach(b => b.classList.toggle('speed-button-active', parseFloat(b.dataset.speed) === r));
    }
    toggleFollowBtn.onclick = () => {
        autoFollow = !autoFollow;
        toggleFollowBtn.classList.toggle('on', autoFollow);
        toggleFollowBtn.innerText = autoFollow ? '跟随：开' : '跟随：关';
    };

    (function(){
      function loop(){
        if(!audioPlayer.paused){
          const idx = bsFindActive(audioPlayer.currentTime);
          window.mainUpdateHighlight(idx);
        }
        requestAnimationFrame(loop);
      }
      loop();
      document.getElementById('main-app-area').addEventListener('wheel', () => {
        userScrollSuppress = true;
        if(suppressTimer) clearTimeout(suppressTimer);
        suppressTimer = setTimeout(() => userScrollSuppress = false, 3000);
      }, {passive:true});
    })();

    (function initLiquidGlassUIInteractions() {
      const panelSelector = [
        '.controls',
        '.extra-controls',
        '.transcript-header',
        '#helper-panel',
        '#style-editor-modal',
        '#chunk-style-modal',
        '#chunk-note-style-modal',
        '#app-toast',
        '#chunk-note-ctx-menu',
        '.control-group',
        '.hotkey-box'
      ].join(', ');

      function lockChunkNoteDimensions() {
        Object.values(chunkNotesMap).forEach((note) => {
          if (!note || !note.id) return;
          const tag = getChunkNoteTagById(note.id);
          if (tag) {
            const rect = tag.getBoundingClientRect();
            const w = Math.max(40, Math.round(rect.width));
            const h = Math.max(18, Math.round(rect.height));
            note.w = w;
            note.h = h;
          }
          if (Number.isFinite(Number(note.w)) && Number.isFinite(Number(note.h))) {
            note.autoSize = false;
          }
        });
      }
      const buttonSelector = [
        'button',
        '.file-btn',
        '.mini-toggle',
        '.style-btn-toggle'
      ].join(', ');

      function setGlassPointerVars(el, clientX, clientY) {
        const rect = el.getBoundingClientRect();
        const x = ((clientX - rect.left) / Math.max(rect.width, 1)) * 100;
        const y = ((clientY - rect.top) / Math.max(rect.height, 1)) * 100;
        el.style.setProperty('--glass-mx', `${Math.max(0, Math.min(100, x))}%`);
        el.style.setProperty('--glass-my', `${Math.max(0, Math.min(100, y))}%`);
      }

      function bindGlassDynamic(el) {
        if (!el || el.dataset.glassBound === '1') return;
        el.dataset.glassBound = '1';
        el.classList.add('ui-glass-dynamic');

        let rafId = 0;
        let px = 50;
        let py = 50;
        const onMove = (ev) => {
          px = ev.clientX;
          py = ev.clientY;
          if (rafId) return;
          rafId = requestAnimationFrame(() => {
            setGlassPointerVars(el, px, py);
            rafId = 0;
          });
        };
        const onEnter = (ev) => {
          setGlassPointerVars(el, ev.clientX, ev.clientY);
        };
        const onLeave = () => {
          el.style.setProperty('--glass-mx', '50%');
          el.style.setProperty('--glass-my', '50%');
        };
        el.addEventListener('pointermove', onMove, { passive: true });
        el.addEventListener('pointerenter', onEnter, { passive: true });
        el.addEventListener('pointerleave', onLeave, { passive: true });
      }

      function decorateExisting() {
        document.querySelectorAll(panelSelector).forEach((el) => {
          el.classList.add('glass-panel');
          bindGlassDynamic(el);
        });
        document.querySelectorAll(buttonSelector).forEach((el) => {
          el.classList.add('glass-button');
          bindGlassDynamic(el);
        });
      }

      decorateExisting();

      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (!mutation.addedNodes || mutation.addedNodes.length === 0) continue;
          for (const node of mutation.addedNodes) {
            if (!(node instanceof Element)) continue;
            if (node.matches && node.matches(panelSelector)) {
              node.classList.add('glass-panel');
              bindGlassDynamic(node);
            }
            if (node.matches && node.matches(buttonSelector)) {
              node.classList.add('glass-button');
              bindGlassDynamic(node);
            }
            node.querySelectorAll?.(panelSelector).forEach((el) => {
              el.classList.add('glass-panel');
              bindGlassDynamic(el);
            });
            node.querySelectorAll?.(buttonSelector).forEach((el) => {
              el.classList.add('glass-button');
              bindGlassDynamic(el);
            });
          }
        }
      });

      observer.observe(document.body, { childList: true, subtree: true });
      window.__lockChunkNoteDimensionsForTheme = lockChunkNoteDimensions;
    })();
  
    // Init hold button label
    setTimeout(()=>{ try{updateChunkCnHoldBtn();}catch(e){} }, 0);
