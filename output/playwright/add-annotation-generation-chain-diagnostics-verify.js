const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..', '..');
const transcriptPath = path.join(__dirname, 'annotation-generation-sentence-context-transcript.json');
const initialMarksPath = path.join(__dirname, 'annotation-generation-sentence-context-marks.json');
const expandedMarksPath = path.join(__dirname, 'annotation-generation-diagnostics-expanded-marks.json');

async function main() {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.addInitScript(() => {
        window.__ANNOTATION_GENERATION_DIAGNOSTICS__ = { enabled: true };
    });

    await page.goto('http://127.0.0.1:4173/read-26.html');
    await setMockConfig(page);
    console.log('loaded page');
    await page.waitForTimeout(300);

    await page.setInputFiles('#transcript-file', transcriptPath);
    console.log('uploaded transcript');
    await page.waitForSelector('[data-word-index="1"]');
    console.log('transcript rendered');

    await page.setInputFiles('#import-marks-file', initialMarksPath);
    console.log('uploaded initial marks');
    await page.waitForTimeout(200);

    await setMockConfig(page);
    await page.click('#btn-annotation-generate');
    console.log('clicked first generate');
    await waitForStatus(page, ['complete']);
    console.log('first generate complete');

    await page.setInputFiles('#import-marks-file', expandedMarksPath);
    console.log('uploaded expanded marks');
    await page.waitForTimeout(200);

    await setMockConfig(page);
    await page.click('#btn-annotation-generate');
    console.log('clicked second generate');
    await waitForStatus(page, ['complete']);
    console.log('second generate complete');

    await page.evaluate(() => {
        if (window.AnnotationBubble && typeof window.AnnotationBubble.show === 'function') {
            window.AnnotationBubble.show();
        }
    });
    await page.click('[data-word-index="1"]');
    await page.waitForTimeout(200);
    console.log('clicked generated word before reload');

    const preReload = await collectState(page);
    console.log('collected pre-reload state');

    await page.reload({ waitUntil: 'load' });
    console.log('reloaded page');
    await page.waitForTimeout(2000);
    console.log('restore rendered');

    const postReload = await collectState(page);
    console.log('collected post-reload pre-run state');

    const processEvent = findLast(preReload.events, 'app.process_transcript');
    assert(processEvent, '应记录 app.process_transcript diagnostics');
    assert.notEqual(
        processEvent.currentDocId,
        processEvent.derivedDocId,
        '手动导入 transcript 后 currentDocId 应暴露出与 derivedDocId 不一致的问题'
    );

    const initialSave = findLast(preReload.events, 'storage.save_bundle');
    assert(initialSave, '应记录初始/增量保存 diagnostics');
    const clickHit = findLast(preReload.events, 'app.generated_click_resolved');
    assert(clickHit && clickHit.hit, '刷新前点击消费应命中 generated annotation');

    assert(
        postReload.storageKeys.filter((key) => key.includes('annotation.generated.json')).length >= 1,
        '刷新后 generated localStorage key 应仍然存在'
    );
    assert.equal(postReload.wordCount, 0, '刷新后 transcript 未恢复，页面词项应为空');
    assert.equal(postReload.events.length, 0, '刷新后 diagnostics 事件为空，说明 restore 链路未拿到 transcript 并未进入 annotation restore');

    console.log(JSON.stringify({
        preReloadProcessEvent: pickFields(processEvent, ['currentDocId', 'derivedDocId', 'audioKey', 'scopeKey']),
        initialSave: pickFields(initialSave, ['generatedKey', 'generatedItemCount', 'scopeKey']),
        clickHit: pickFields(clickHit, ['hit', 'occurrenceKey', 'generatedItemCount']),
        postReload: {
            wordCount: postReload.wordCount,
            statusState: postReload.statusState,
            storageKeys: postReload.storageKeys
        }
    }, null, 2));

    await browser.close();
}

async function collectState(page) {
    return page.evaluate(() => ({
        events: window.AnnotationGenerationDiagnostics.getEvents(),
        storageKeys: Object.keys(window.localStorage).filter((key) => key.includes('AnnotationGenerationStorage::')),
        statusState: document.getElementById('annotation-generation-status')?.dataset?.state || '',
        wordCount: document.querySelectorAll('[data-word-index]').length
    }));
}

async function waitForStatus(page, states) {
    await page.waitForFunction((nextStates) => {
        const state = document.getElementById('annotation-generation-status')?.dataset?.state || '';
        return nextStates.includes(state);
    }, states, { timeout: 20000 });
}

function findLast(events, eventName) {
    const list = Array.isArray(events) ? events : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
        if (list[index] && list[index].event === eventName) return list[index];
    }
    return null;
}

async function setMockConfig(page) {
    await page.evaluate(() => {
        window.__ANNOTATION_API_CONFIG__ = { mode: 'mock', provider: 'gemini' };
    });
}

function pickFields(source, keys) {
    const next = {};
    keys.forEach((key) => {
        next[key] = source ? source[key] : undefined;
    });
    return next;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
