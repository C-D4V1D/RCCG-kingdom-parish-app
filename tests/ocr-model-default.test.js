// OpenAI shut down gpt-5-mini on 11 Dec 2026 (https://developers.openai.com/api/docs/deprecations).
// The handwritten-notes OCR default, the budget-advisor OpenAI fallback and the KPSC
// Settings UI must not reference it any more — the replacement is gpt-6-luna, the cheapest
// current OpenAI vision model (verified reading a sample handwritten-notes photo, 2 Dec 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const route = readFileSync(new URL('../functions/api/[[route]].js', import.meta.url), 'utf8');
const kpsc = readFileSync(new URL('../src/js/kpsc.js', import.meta.url), 'utf8');

test('no retired gpt-5-mini references remain in the OCR, budget or settings code', () => {
  assert.equal(route.includes('gpt-5-mini'), false, 'functions/api/[[route]].js still references gpt-5-mini');
  assert.equal(kpsc.includes('gpt-5-mini'), false, 'src/js/kpsc.js still references gpt-5-mini');
});

test('gpt-6-luna is the OCR default, the settings fallback and the budget-advisor fallback', () => {
  assert.match(route, /ai_ocr_model: 'gpt-6-luna'/);
  assert.match(route, /let ocrModel = 'gpt-6-luna';/);
  assert.match(route, /model: 'gpt-6-luna',/);
  assert.match(kpsc, /res\?\.ai_ocr_model\s+\|\| 'gpt-6-luna';/);
  assert.match(kpsc, /ks-ocr-model'\)\?\.value\s+\|\| 'gpt-6-luna';/);
});
