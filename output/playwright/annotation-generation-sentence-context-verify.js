const path = require('path');
const { chromium } = require('playwright');

const ROOT = process.cwd();
const BASE_URL = 'http://127.0.0.1:4173/read-26.html';
const TRANSCRIPT_PATH = path.join(ROOT, 'output', 'playwright', 'annotation-generation-sentence-context-transcript.json');
const MARKS_PATH = path.join(ROOT, 'output', 'playwright', 'annotation-generation-sentence-context-marks.json');

async function createPage(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  await context.addInitScript(() => {
    window.__ANNOTATION_API_CONFIG__ = {
      mode: 'real',
      provider: 'gemini',
      apiKey: 'test-key',
      model: 'test-model',
      baseUrl: 'https://example.com'
    };

    window.fetch = async (_url, options = {}) => {
      const payload = JSON.parse(options.body || '{}');
      const promptText = payload && payload.contents && payload.contents[0] && payload.contents[0].parts && payload.contents[0].parts[0]
        ? String(payload.contents[0].parts[0].text || '')
        : '';

      const targetLines = promptText
        .split('\n')
        .filter((line) => /^\d+\.\s+\[/.test(line));

      const items = targetLines.map((line) => {
        const id = (line.match(/\[([^\]]+)\]/) || [null, ''])[1];
        const markedText = (line.match(/markedText=([^|]+)/) || [null, ''])[1].trim();
        const sentenceText = (line.match(/TARGET_SENTENCE=(.+)$/) || [null, ''])[1].trim();

        let boundary = markedText;
        let type = 'word';
        let meaning = `这里的 ${markedText} 要结合整句理解。`;
        let memoryHint = `记忆提示：先回到原句，再记 ${markedText} 这个 English item。`;

        if (/looked up the word/i.test(sentenceText) && /looked/i.test(markedText)) {
          boundary = 'looked up';
          type = 'phrase';
          meaning = '这里的 looked up 不是单看 looked，而是表示“查找、查阅”的整块表达。';
          memoryHint = '记忆提示：把 looked up 当成一个 English chunk，一起记“look up = 查找/查阅”。';
        } else if (/rare animal crossed the road/i.test(sentenceText) && /animal/i.test(markedText)) {
          boundary = 'animal';
          type = 'word';
          meaning = '这里的 animal 就是句子里的核心名词，直接理解为“动物”即可，不需要硬扩成更长短语。';
          memoryHint = '记忆提示：animal 先记基础义“动物”，再顺带留意 rare animal 这个常见搭配。';
        } else if (/keep in touch/i.test(sentenceText) && /keep/i.test(markedText)) {
          boundary = 'keep in touch';
          type = 'phrase';
          meaning = '这里的 keep in touch 表示“保持联系”，要按整块短语来理解，不要只看 keep。';
          memoryHint = '记忆提示：把 keep in touch 当成一个 English chunk，一起记“保持 + 联系”。';
        }

        return { targetId: id, markedText, boundary, type, meaning, memoryHint };
      });

      return {
        ok: true,
        async json() {
          return {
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
          };
        }
      };
    };
  });
  const page = await context.newPage();
  await page.goto(BASE_URL);
  return { context, page };
}

async function loadTranscript(page) {
  await page.locator('#transcript-file').setInputFiles(TRANSCRIPT_PATH);
  await page.waitForSelector('#transcript-container span[data-word-index="0"]');
}

async function importMarks(page) {
  await page.locator('#import-marks-file').setInputFiles(MARKS_PATH);
  await page.waitForFunction(() => {
    try {
      const raw = localStorage.getItem('reader_marks');
      return !!raw || document.querySelectorAll('.marked').length >= 2;
    } catch (error) {
      return document.querySelectorAll('.marked').length >= 2;
    }
  });
}

async function triggerGeneration(page) {
  await page.click('#btn-annotation-generate');
  await page.waitForFunction(() => {
    const el = document.querySelector('#annotation-generation-status');
    return el && el.dataset && el.dataset.state === 'complete';
  });
}

async function runImportedMarksCase(page) {
  await loadTranscript(page);
  await importMarks(page);
  await triggerGeneration(page);

  const generated = await page.evaluate(async () => {
    const scope = window.AnnotationGeneratedResultStore.getScope();
    const bundle = await window.AnnotationGenerationStorage.loadBundle(scope || {
      audioKey: 'default-audio',
      documentId: 'default-document'
    });
    return bundle.generated;
  });

  const lookedUp = generated.items.find((item) => item.markedText === 'looked');
  const animal = generated.items.find((item) => item.markedText === 'animal');
  return {
    state: await page.locator('#annotation-generation-status').evaluate((el) => el.dataset.state),
    generated,
    lookedUp,
    animal
  };
}

async function runManualMarksCase(page) {
  await page.reload();
  await loadTranscript(page);

  await page.click('span[data-word-index="17"]');
  await page.keyboard.press('m');
  await page.waitForSelector('span[data-word-index="17"].marked');
  await triggerGeneration(page);

  await page.keyboard.press('b');
  await page.click('span[data-word-index="17"]');
  await page.waitForSelector('#annotation-bubble.is-visible');

  const bubble = await page.evaluate(() => {
    const root = document.querySelector('#annotation-bubble');
    const rows = Array.from(root.querySelectorAll('.annotation-bubble__field')).map((row) => {
      const label = row.querySelector('.annotation-bubble__label')?.textContent?.trim() || '';
      const value = row.querySelector('.annotation-bubble__value')?.textContent?.trim() || '';
      return { label, value };
    });
    return rows;
  });

  const generated = await page.evaluate(async () => {
    const scope = window.AnnotationGeneratedResultStore.getScope();
    const bundle = await window.AnnotationGenerationStorage.loadBundle(scope || {
      audioKey: 'default-audio',
      documentId: 'default-document'
    });
    return bundle.generated;
  });

  return {
    state: await page.locator('#annotation-generation-status').evaluate((el) => el.dataset.state),
    generated,
    bubble
  };
}

async function runNoTargetsCase(page) {
  await page.reload();
  await loadTranscript(page);
  await page.click('#btn-annotation-generate');
  await page.waitForFunction(() => {
    const el = document.querySelector('#annotation-generation-status');
    return el && el.dataset && el.dataset.state === 'no-targets';
  });

  return {
    state: await page.locator('#annotation-generation-status').evaluate((el) => el.dataset.state),
    text: await page.locator('#annotation-generation-status').innerText()
  };
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const importedSession = await createPage(browser);
  await importedSession.page.screenshot({ path: path.join(ROOT, 'output', 'playwright', 'annotation-generation-before.png') });
  const imported = await runImportedMarksCase(importedSession.page);
  await importedSession.context.close();

  const manualSession = await createPage(browser);
  const manual = await runManualMarksCase(manualSession.page);
  await manualSession.context.close();

  const noTargetsSession = await createPage(browser);
  const noTargets = await runNoTargetsCase(noTargetsSession.page);
  await noTargetsSession.page.screenshot({ path: path.join(ROOT, 'output', 'playwright', 'annotation-generation-after.png') });
  await noTargetsSession.context.close();

  await browser.close();

  const report = {
    importedMarks: {
      state: imported.state,
      lookedUpBoundary: imported.lookedUp && imported.lookedUp.boundary,
      animalBoundary: imported.animal && imported.animal.boundary,
      persistedFields: imported.generated.items.map((item) => Object.keys(item).sort())
    },
    manualMarks: {
      state: manual.state,
      keepInTouchBoundary: (manual.generated.items.find((item) => item.markedText === 'keep') || {}).boundary,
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
