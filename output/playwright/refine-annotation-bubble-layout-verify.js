const path = require('path');
const { chromium } = require('playwright');

const ROOT = process.cwd();
const BASE_URL = 'http://127.0.0.1:4173/read-26.html';

async function main() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();

  await page.goto(BASE_URL);
  await page.keyboard.press('b');
  await page.waitForSelector('#annotation-bubble.is-visible');

  await page.evaluate(() => {
    window.AnnotationBubble.setAnnotation({
      markedText: 'looked',
      boundary: 'looked up',
      type: 'phrasal-verb',
      meaning: '这里的 looked up 是“查找、查阅”的意思，用法比单看 looked 更完整。',
      memoryHint: '记忆提示：把 looked up 当成一个 English chunk 一起记。'
    });
  });

  const beforeFrame = await page.locator('#annotation-bubble').evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  });

  const summary = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#annotation-bubble .annotation-bubble__field'));
    const labels = rows.map((row) => row.querySelector('.annotation-bubble__label')?.textContent?.trim() || '');
    const badge = document.querySelector('#annotation-bubble .annotation-bubble__type-badge');
    const boundaryRow = document.querySelector('#annotation-bubble .annotation-bubble__field--boundary');
    return {
      rowCount: rows.length,
      labels,
      hasTypeRow: labels.includes('类型：'),
      hasMarkedTextRow: labels.includes('标注内容：'),
      badgeText: badge?.textContent?.trim() || '',
      boundaryText: boundaryRow?.querySelector('.annotation-bubble__value--boundary')?.textContent?.trim() || '',
      separators: rows.slice(1).map((row) => getComputedStyle(row).borderTopStyle),
      bodyPaddingTop: getComputedStyle(document.querySelector('#annotation-bubble .annotation-bubble__body')).paddingTop,
      fieldPadding: getComputedStyle(rows[0]).paddingTop
    };
  });

  await page.evaluate(() => {
    const body = document.querySelector('#annotation-bubble .annotation-bubble__body');
    window.AnnotationBubble.setAnnotation({
      markedText: 'phrase',
      boundary: 'keep in touch',
      type: 'phrase',
      meaning: '这里要按整块理解。'.repeat(20),
      memoryHint: '记忆提示：整块记。'.repeat(12)
    });
    body.scrollTop = 200;
  });

  const scrollState = await page.evaluate(() => {
    const body = document.querySelector('#annotation-bubble .annotation-bubble__body');
    return {
      scrollTop: body.scrollTop,
      scrollHeight: body.scrollHeight,
      clientHeight: body.clientHeight
    };
  });

  const header = page.locator('#annotation-bubble .annotation-bubble__header');
  await header.dispatchEvent('pointerdown', { pointerId: 1, clientX: beforeFrame.left + 40, clientY: beforeFrame.top + 20, bubbles: true });
  await header.dispatchEvent('pointermove', { pointerId: 1, clientX: beforeFrame.left + 120, clientY: beforeFrame.top + 70, bubbles: true });
  await header.dispatchEvent('pointerup', { pointerId: 1, clientX: beforeFrame.left + 120, clientY: beforeFrame.top + 70, bubbles: true });

  const afterDrag = await page.locator('#annotation-bubble').evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  });

  const resizeHandle = await page.locator('#annotation-bubble .annotation-bubble__resize').boundingBox();
  await page.mouse.move(resizeHandle.x + resizeHandle.width / 2, resizeHandle.y + resizeHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(resizeHandle.x + resizeHandle.width / 2 + 54, resizeHandle.y + resizeHandle.height / 2 + 48, { steps: 8 });
  await page.mouse.up();

  const afterResize = await page.locator('#annotation-bubble').evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, hidden: el.hidden };
  });

  await page.click('#annotation-bubble .annotation-bubble__close');
  const afterClose = await page.locator('#annotation-bubble').evaluate((el) => ({ hidden: el.hidden, className: el.className }));

  await page.keyboard.press('b');
  const afterHotkey = await page.locator('#annotation-bubble').evaluate((el) => ({ hidden: el.hidden, className: el.className }));

  console.log(JSON.stringify({
    summary,
    scrollState,
    beforeFrame,
    afterDrag,
    afterResize,
    afterClose,
    afterHotkey
  }, null, 2));

  await browser.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
