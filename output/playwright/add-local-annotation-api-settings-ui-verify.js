const path = require('path');
const { chromium } = require('playwright');

const ROOT = process.cwd();
const BASE_URL = 'http://127.0.0.1:4173/read-26.html';
const TRANSCRIPT_PATH = path.join(ROOT, 'output', 'playwright', 'annotation-generation-occurrence-transcript.json');
const MARKS_PATH = path.join(ROOT, 'output', 'playwright', 'annotation-generation-occurrence-marks.json');

const PROFILE_A = {
  name: 'Gemini A',
  platform: 'gemini',
  apiKey: 'test-real-key-a',
  model: 'gemini-3.1-flash-lite-preview',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  useCustomBaseUrl: false
};

const PROFILE_B = {
  name: 'Gemini B',
  platform: 'gemini',
  apiKey: 'test-real-key-b',
  model: 'gemini-2.5-flash',
  baseUrl: 'https://mirror.example.test/v1beta',
  useCustomBaseUrl: true
};

async function waitForStatus(page, state) {
  await page.waitForFunction((expected) => {
    const el = document.querySelector('#annotation-generation-status');
    return el && el.dataset.state === expected;
  }, state);
}

async function openSettings(page) {
  const expanded = await page.getAttribute('#btn-annotation-api-settings', 'aria-expanded');
  if (expanded !== 'true') {
    await page.click('#btn-annotation-api-settings');
  }
  await page.waitForSelector('#annotation-api-settings-panel:not([hidden])');
}

async function closeSettings(page) {
  const expanded = await page.getAttribute('#btn-annotation-api-settings', 'aria-expanded');
  if (expanded === 'true') {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => {
      const panel = document.getElementById('annotation-api-settings-panel');
      return !!panel && panel.hidden;
    });
  }
}

async function createProfile(page) {
  await openSettings(page);
  await page.click('#annotation-api-settings-panel [data-role="create"]');
}

async function openAdvanced(page) {
  await openSettings(page);
  const isOpen = await page.$eval('#annotation-api-settings-panel [data-role="advanced"]', (el) => el.open);
  if (!isOpen) {
    await page.click('#annotation-api-settings-panel [data-role="advanced"] > summary');
  }
}

async function saveCurrentProfile(page, profile) {
  await openSettings(page);
  await page.fill('#annotation-api-settings-panel [name="profileName"]', profile.name);
  await page.selectOption('#annotation-api-settings-panel [name="platform"]', profile.platform);
  await page.fill('#annotation-api-settings-panel [name="apiKey"]', profile.apiKey);
  await page.fill('#annotation-api-settings-panel [name="model"]', profile.model);
  await openAdvanced(page);
  await page.fill('#annotation-api-settings-panel [name="baseUrl"]', profile.baseUrl);
  await page.click('#annotation-api-settings-panel [data-role="save"]');
}

async function selectCurrentProfile(page, label) {
  await openSettings(page);
  await page.selectOption('#annotation-api-settings-panel [name="currentProfile"]', { label });
}

async function deleteCurrentProfile(page) {
  await openSettings(page);
  await page.click('#annotation-api-settings-panel [data-role="delete"]');
}

async function importFixtureFiles(page) {
  await page.setInputFiles('#transcript-file', TRANSCRIPT_PATH);
  await page.waitForFunction(() => {
    const container = document.querySelector('#transcript-container');
    return container && container.textContent && container.textContent.includes('immense');
  });
  await page.setInputFiles('#import-marks-file', MARKS_PATH);
  await page.waitForTimeout(200);
}

async function stubRealFetch(page) {
  await page.evaluate(() => {
    window.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                items: [
                  {
                    targetId: 'target-0',
                    markedText: 'immense',
                    boundary: 'immense',
                    type: 'adjective',
                    meaning: '这里就是“非常大”的意思，用来强调规模感。',
                    memoryHint: '记 immense = 很大，常搭配空间或规模。'
                  }
                ]
              })
            }]
          }
        }]
      })
    });
  });
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });

  await page.goto(BASE_URL);
  await page.evaluate(() => {
    localStorage.removeItem('annotationApiConfig');
    delete window.__ANNOTATION_API_CONFIG__;
  });
  await page.reload();

  await importFixtureFiles(page);
  await waitForStatus(page, 'unconfigured');

  await page.evaluate(() => {
    localStorage.setItem('annotationApiConfig', JSON.stringify({
      version: 2,
      currentProfileId: 'legacy-a',
      profiles: [
        {
          id: 'legacy-a',
          name: 'Legacy Gemini',
          provider: 'gemini',
          apiKey: 'legacy-key',
          model: 'gemini-2.5-flash',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta'
        }
      ]
    }));
  });

  await page.reload();
  await importFixtureFiles(page);
  await waitForStatus(page, 'ready');

  await openSettings(page);
  const migratedState = await page.evaluate(() => {
    const store = JSON.parse(localStorage.getItem('annotationApiConfig'));
    return {
      version: store.version,
      currentProfileId: store.currentProfileId,
      profile: store.profiles[0],
      platformLabel: document.querySelector('#annotation-api-settings-panel [name="platform"]')?.previousElementSibling?.textContent?.trim() || '',
      hasProviderLabel: Array.from(document.querySelectorAll('#annotation-api-settings-panel span')).some((el) => el.textContent.trim() === 'Provider')
    };
  });

  await createProfile(page);
  const defaultPlatformState = await page.evaluate(() => ({
    platformValue: document.querySelector('#annotation-api-settings-panel [name="platform"]').value,
    advancedOpen: document.querySelector('#annotation-api-settings-panel [data-role="advanced"]').open,
    baseUrlValue: document.querySelector('#annotation-api-settings-panel [name="baseUrl"]').value,
    baseUrlHint: document.querySelector('#annotation-api-settings-panel [data-role="baseUrlHint"]').textContent.trim()
  }));

  await saveCurrentProfile(page, PROFILE_A);
  await waitForStatus(page, 'ready');

  await createProfile(page);
  await saveCurrentProfile(page, PROFILE_B);
  await waitForStatus(page, 'ready');

  const customBaseUrlState = await page.evaluate(() => {
    const store = JSON.parse(localStorage.getItem('annotationApiConfig'));
    const current = store.profiles.find((item) => item.id === store.currentProfileId);
    return {
      current,
      runtime: window.__ANNOTATION_API_CONFIG__
    };
  });

  await selectCurrentProfile(page, 'Gemini A');
  await waitForStatus(page, 'ready');
  const switchedBackState = await page.evaluate(() => ({
    runtime: window.__ANNOTATION_API_CONFIG__,
    currentHint: document.querySelector('#annotation-api-settings-panel [data-role="baseUrlHint"]').textContent.trim()
  }));
  await closeSettings(page);

  await stubRealFetch(page);
  await page.click('#btn-annotation-generate');
  await page.waitForFunction(() => {
    const state = document.querySelector('#annotation-generation-status')?.dataset.state;
    return state === 'complete' || state === 'partial-failed';
  });
  const generationState = await page.evaluate(() => document.querySelector('#annotation-generation-status')?.dataset.state || '');

  await page.reload();
  await page.waitForSelector('#btn-annotation-api-settings');
  await importFixtureFiles(page);
  await waitForStatus(page, 'ready');
  const restoredState = await page.evaluate(() => ({
    runtime: window.__ANNOTATION_API_CONFIG__,
    storedRaw: localStorage.getItem('annotationApiConfig')
  }));

  await selectCurrentProfile(page, 'Gemini B');
  await waitForStatus(page, 'ready');
  const switchedToBState = await page.evaluate(() => ({
    runtime: window.__ANNOTATION_API_CONFIG__,
    customBaseUrl: document.querySelector('#annotation-api-settings-panel [name="baseUrl"]').value
  }));

  await deleteCurrentProfile(page);
  await waitForStatus(page, 'ready');
  const afterDeleteB = await page.evaluate(() => ({
    runtime: window.__ANNOTATION_API_CONFIG__,
    selected: document.querySelector('#annotation-api-settings-panel [name="currentProfile"]').selectedOptions[0]?.textContent?.trim() || ''
  }));

  await deleteCurrentProfile(page);
  await deleteCurrentProfile(page);
  await waitForStatus(page, 'unconfigured');
  const finalState = await page.evaluate(() => ({
    statusState: document.querySelector('#annotation-generation-status')?.dataset.state || '',
    config: window.__ANNOTATION_API_CONFIG__ || null,
    storedRaw: localStorage.getItem('annotationApiConfig'),
    apiKeyType: document.querySelector('#annotation-api-settings-panel [name="apiKey"]')?.type || ''
  }));

  console.log(JSON.stringify({
    migratedState,
    defaultPlatformState,
    customBaseUrlState,
    switchedBackState,
    generationState,
    restoredState,
    switchedToBState,
    afterDeleteB,
    finalState
  }, null, 2));

  await browser.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
