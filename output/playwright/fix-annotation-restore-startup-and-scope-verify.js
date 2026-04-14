const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');

const transcriptPath = path.join(__dirname, 'annotation-generation-sentence-context-transcript.json');
const marksPath = path.join(__dirname, 'annotation-generation-sentence-context-marks.json');

async function main() {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.addInitScript(() => {
        window.__ANNOTATION_GENERATION_DIAGNOSTICS__ = { enabled: true };
        window.__ANNOTATION_API_CONFIG__ = { mode: 'mock', provider: 'gemini' };
    });

    await page.goto('http://127.0.0.1:4173/read-26.html');
    await page.waitForTimeout(300);

    await page.setInputFiles('#transcript-file', transcriptPath);
    await page.waitForSelector('[data-word-index="1"]');
    await page.setInputFiles('#import-marks-file', marksPath);
    await page.waitForTimeout(200);

    await setMockConfig(page);
    await page.click('#btn-annotation-generate');
    await waitForStatus(page, ['complete']);
    await page.waitForTimeout(300);

    const preReload = await collectState(page);
    const preSave = findLast(preReload.events, 'storage.save_bundle');
    const preImportScope = findLast(preReload.events, 'app.import_scope_updated');
    assert(preSave, '刷新前应记录 storage.save_bundle');
    assert(preImportScope, '手动导入 transcript 后应记录 app.import_scope_updated');
    assert.equal(
        preImportScope.scopeKey,
        preSave.scopeKey,
        '手动导入后 currentDocId 应立即与保存 scope 对齐'
    );

    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1500);
    await setMockConfig(page);

    const postReload = await collectState(page);
    const restoreStart = findLast(postReload.events, 'app.restore_session_start');
    const restoreScope = findLast(postReload.events, 'app.restore_scope_updated');
    const restoreComplete = findLast(postReload.events, 'app.restore_session_complete');
    const refreshComplete = findLast(postReload.events, 'app.generated_index_refresh_complete');
    const startupSkip = findLast(postReload.events, 'app.startup_clear_reader_skipped');

    assert(startupSkip, '启动时应记录跳过 reader 清空 diagnostics');
    assert(restoreStart, '刷新后应进入 restoreSession');
    assert(restoreScope, '刷新后应记录 restore scope 更新');
    assert(restoreComplete, '刷新后应记录 restore 完成');
    assert(refreshComplete, '刷新后应重新 load 并 index generated bundle');

    assert(postReload.wordCount > 0, '刷新后 transcript 应恢复，不应出现 words = 0');
    assert.equal(
        preSave.scopeKey,
        restoreScope.scopeKey,
        '刷新前保存 scope 与刷新后 restore scope 应一致'
    );
    assert(refreshComplete.generatedItemCount >= preReload.generatedItemCount, '刷新后 generated bundle 应被重新读取');
    assert(refreshComplete.indexedItemCount >= preReload.generatedItemCount, '刷新后 generated index 应恢复到至少刷新前的数量');

    console.log(JSON.stringify({
        preReload: {
            wordCount: preReload.wordCount,
            generatedItemCount: preReload.generatedItemCount,
            saveScopeKey: preSave.scopeKey
        },
        postReload: {
            wordCount: postReload.wordCount,
            generatedItemCount: postReload.generatedItemCount,
            restoreScopeKey: restoreScope.scopeKey,
            indexedItemCount: refreshComplete.indexedItemCount,
            statusState: postReload.statusState
        }
    }, null, 2));

    await browser.close();
}

async function collectState(page) {
    return page.evaluate(() => {
        const store = window.AnnotationGeneratedResultStore;
        const items = store && typeof store.getItems === 'function' ? store.getItems() : [];
        return {
            events: window.AnnotationGenerationDiagnostics.getEvents(),
            statusState: document.getElementById('annotation-generation-status')?.dataset?.state || '',
            wordCount: document.querySelectorAll('[data-word-index]').length,
            generatedItemCount: Array.isArray(items) ? items.length : 0
        };
    });
}

async function waitForStatus(page, states) {
    await page.waitForFunction((nextStates) => {
        const state = document.getElementById('annotation-generation-status')?.dataset?.state || '';
        return nextStates.includes(state);
    }, states, { timeout: 20000 });
}

async function setMockConfig(page) {
    await page.evaluate(() => {
        window.__ANNOTATION_API_CONFIG__ = { mode: 'mock', provider: 'gemini' };
    });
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
