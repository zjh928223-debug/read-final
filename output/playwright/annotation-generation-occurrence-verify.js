const path = require('path');
const { chromium } = require('playwright');

const ROOT = process.cwd();
const BASE_URL = 'http://127.0.0.1:4173/read-26.html';
const TRANSCRIPT_PATH = path.join(ROOT, 'output', 'playwright', 'annotation-generation-occurrence-transcript.json');
const MARKS_PATH = path.join(ROOT, 'output', 'playwright', 'annotation-generation-occurrence-marks.json');

async function createPage(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await context.addInitScript(() => {
    function buildAnnotationItem(target) {
      const sentence = String(target.sentenceText || '').toLowerCase();
      const markedText = String(target.markedText || '');

      if (/looked immense from the hill/.test(sentence) && /immense/i.test(markedText)) {
        return {
          targetId: target.targetId,
          markedText,
          boundary: 'immense',
          type: 'word',
          meaning: '这里的 immense 就是在说这座城市看起来特别巨大、特别开阔。',
          memoryHint: '记忆提示：immense 先记“巨大”，再留意它常用来形容规模或视觉感受。'
        };
      }

      if (/built immense wealth/.test(sentence) && /immense/i.test(markedText)) {
        return {
          targetId: target.targetId,
          markedText,
          boundary: 'immense wealth',
          type: 'collocation',
          meaning: '这里更自然的是 immense wealth，表示“巨额财富、非常多的财富”。',
          memoryHint: '记忆提示：把 immense wealth 当成一个 English chunk，一起记“巨额财富”。'
        };
      }

      if (/keep in touch/.test(sentence) && /keep/i.test(markedText)) {
        return {
          targetId: target.targetId,
          markedText,
          boundary: 'keep in touch',
          type: 'phrase',
          meaning: '这里的 keep in touch 就是“保持联系”，要整块理解。',
          memoryHint: '记忆提示：keep in touch 整块记，别把 keep 单独拆开背。'
        };
      }

      return {
        targetId: target.targetId,
        markedText,
        boundary: target.boundaryHint || markedText,
        type: 'word',
        meaning: `${markedText} 在这句话里按当前语境理解就行。`,
        memoryHint: `记忆提示：先回到原句，再一起记住 ${target.boundaryHint || markedText}。`
      };
    }

    window.__ANNOTATION_API_CONFIG__ = {
      mode: 'real',
      provider: 'gemini',
      apiKey: 'test-key',
      model: 'test-model',
      baseUrl: 'https://example.com'
    };

    window.fetch = async (_url, options = {}) => {
      const body = JSON.parse(options.body || '{}');
      const promptText = body && body.contents && body.contents[0] && body.contents[0].parts && body.contents[0].parts[0]
        ? String(body.contents[0].parts[0].text || '')
        : '';

      const blocks = [];
      const lines = promptText.split('\n');
      let current = null;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line.startsWith('- targetId=')) {
          if (current) blocks.push(current);
          current = { targetId: line.slice('- targetId='.length).trim() };
          continue;
        }
        if (!current) continue;
        if (line.startsWith('markedText=')) current.markedText = line.slice('markedText='.length).trim();
        if (line.startsWith('boundaryHint=')) current.boundaryHint = line.slice('boundaryHint='.length).trim();
        if (line.startsWith('sourceType=')) current.sourceType = line.slice('sourceType='.length).trim();
        if (line.startsWith('occurrenceKey=')) current.occurrenceKey = line.slice('occurrenceKey='.length).trim();
        if (line.startsWith('TARGET_SENTENCE=')) current.sentenceText = line.slice('TARGET_SENTENCE='.length).trim();
      }
      if (current) blocks.push(current);

      const items = blocks.map((target) => buildAnnotationItem(target));
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({ items })
                    }
                  ]
                }
              }
            ]
          });
        }
      };
    };
  });

  const page = await context.newPage();
  page.on('console', (msg) => console.log('[page-console]', msg.type(), msg.text()));
  page.on('pageerror', (error) => console.log('[page-error]', error && error.stack ? error.stack : String(error)));
  await page.goto(BASE_URL);
  return { context, page };
}

async function loadTranscript(page) {
  await page.locator('#transcript-file').setInputFiles(TRANSCRIPT_PATH);
  await page.waitForSelector('#transcript-container span[data-word-index="0"]');
}

async function importMarks(page) {
  await page.locator('#import-marks-file').setInputFiles(MARKS_PATH);
  await page.waitForFunction(() => document.querySelectorAll('#transcript-container .marked').length >= 2);
}

async function triggerGeneration(page, expectedState = 'complete') {
  await page.click('#btn-annotation-generate');
  try {
    await page.waitForFunction(() => {
      const el = document.querySelector('#annotation-generation-status');
      const state = el && el.dataset ? el.dataset.state : '';
      return ['complete', 'partial-failed', 'failed', 'no-targets', 'unconfigured'].includes(state);
    }, { timeout: 30000 });
  } catch (error) {
    const snapshot = await page.locator('#annotation-generation-status').evaluate((el) => ({
      state: el && el.dataset ? el.dataset.state : '',
      text: el ? el.innerText : ''
    }));
    throw new Error(`Generation wait timeout. Last status: ${JSON.stringify(snapshot)}`);
  }
  const state = await page.locator('#annotation-generation-status').evaluate((el) => el.dataset.state);
  if (state !== expectedState) {
    throw new Error(`Unexpected generation state: expected ${expectedState}, got ${state}`);
  }
}

async function openBubble(page) {
  await page.keyboard.press('b');
  await page.waitForSelector('#annotation-bubble.is-visible');
}

async function clickWordAndReadBubble(page, wordIndex) {
  await page.locator(`span[data-word-index="${wordIndex}"]`).evaluate((el) => {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(120);
  return page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#annotation-bubble .annotation-bubble__field')).map((row) => ({
      label: row.querySelector('.annotation-bubble__label')?.textContent?.trim() || '',
      value: row.querySelector('.annotation-bubble__value')?.textContent?.trim() || ''
    }));
    return {
      rows,
      labels: rows.map((row) => row.label),
      valuesByLabel: rows.reduce((acc, row) => {
        acc[row.label] = row.value;
        return acc;
      }, {})
    };
  });
}

async function readGeneratedBundle(page) {
  return page.evaluate(async () => {
    const scope = window.AnnotationGeneratedResultStore.getScope();
    const bundle = await window.AnnotationGenerationStorage.loadBundle(scope || {
      audioKey: 'default-audio',
      documentId: 'default-document'
    });
    return bundle.generated;
  });
}

async function runImportedRepeatedCase(page) {
  await loadTranscript(page);
  await importMarks(page);
  await triggerGeneration(page, 'complete');
  const generationState = await page.locator('#annotation-generation-status').evaluate((el) => el.dataset.state);
  await openBubble(page);

  const firstBubble = await clickWordAndReadBubble(page, 3);
  const secondBubble = await clickWordAndReadBubble(page, 10);
  const generated = await readGeneratedBundle(page);

  await page.reload();
  await loadTranscript(page);
  await openBubble(page);
  const restoredBubble = await clickWordAndReadBubble(page, 10);

  return {
    state: generationState,
    firstBubble,
    secondBubble,
    restoredBubble,
    generatedItems: generated.items
  };
}

async function runManualMarkCase(page) {
  await page.reload();
  await loadTranscript(page);
  await page.click('span[data-word-index="16"]');
  await page.keyboard.press('m');
  await page.waitForSelector('span[data-word-index="16"].marked');
  await triggerGeneration(page, 'complete');
  await openBubble(page);
  const bubble = await clickWordAndReadBubble(page, 16);
  const generated = await readGeneratedBundle(page);
  return {
    state: await page.locator('#annotation-generation-status').evaluate((el) => el.dataset.state),
    bubble,
    generatedItems: generated.items
  };
}

async function runNoTargetsCase(page) {
  await page.reload();
  await loadTranscript(page);
  await triggerGeneration(page, 'no-targets');
  return {
    state: await page.locator('#annotation-generation-status').evaluate((el) => el.dataset.state),
    text: await page.locator('#annotation-generation-status').innerText()
  };
}

async function main() {
  const browser = await chromium.launch({ headless: true });

  const repeatedSession = await createPage(browser);
  const repeated = await runImportedRepeatedCase(repeatedSession.page);
  await repeatedSession.context.close();

  const manualSession = await createPage(browser);
  const manual = await runManualMarkCase(manualSession.page);
  await manualSession.context.close();

  const noTargetsSession = await createPage(browser);
  const noTargets = await runNoTargetsCase(noTargetsSession.page);
  await noTargetsSession.context.close();

  await browser.close();

  const report = {
    repeated: {
      state: repeated.state,
      boundaries: repeated.generatedItems.map((item) => ({
        markedText: item.markedText,
        boundary: item.boundary,
        occurrenceKey: item.occurrenceKey,
        occurrenceGlobalStart: item.occurrenceGlobalStart,
        occurrenceGlobalEnd: item.occurrenceGlobalEnd
      })),
      firstBubble: repeated.firstBubble,
      secondBubble: repeated.secondBubble,
      restoredBubble: repeated.restoredBubble
    },
    manual: {
      state: manual.state,
      generated: manual.generatedItems.map((item) => ({
        markedText: item.markedText,
        boundary: item.boundary,
        meaning: item.meaning,
        memoryHint: item.memoryHint
      })),
      bubble: manual.bubble
    },
    noTargets
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
