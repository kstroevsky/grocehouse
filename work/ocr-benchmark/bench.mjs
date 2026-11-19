import { createWorker, PSM, OEM } from 'tesseract.js';
import deuData from '@tesseract.js-data/deu';
import fs from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve('work/ocr-benchmark/variants');
const cases = [
  ['upright.jpg', PSM.AUTO],
  ['crop.jpg', PSM.AUTO],
  ['gray.png', PSM.SINGLE_BLOCK],
  ['clahe.png', PSM.SINGLE_BLOCK],
  ['adaptive.png', PSM.SINGLE_BLOCK],
  ['otsu.png', PSM.SINGLE_BLOCK],
  ['clahe.png', PSM.SPARSE_TEXT],
];
const worker = await createWorker('deu', OEM.LSTM_ONLY, {
  langPath: deuData.langPath,
  gzip: deuData.gzip,
  cacheMethod: 'none',
});
const anchors = [
  /E-?CENTER/i,
  /PL[ÄA]RRER/i,
  /SPRITE\s+ZERO/i,
  /MANGOS/i,
  /COCA-?COLA/i,
  /20[,.]15/,
];
for (const [name, psm] of cases) {
  await worker.setParameters({ tessedit_pageseg_mode: psm, preserve_interword_spaces: '1' });
  const started = Date.now();
  const { data } = await worker.recognize(path.join(root, name));
  const ms = Date.now() - started;
  const hits = anchors.map((re) => re.test(data.text));
  const score = hits.filter(Boolean).length;
  await fs.writeFile(path.join(root, `${name.replace(/\W+/g,'_')}-psm${psm}.txt`), data.text);
  console.log(JSON.stringify({ name, psm, confidence: data.confidence, ms, score, hits, sample: data.text.slice(0, 700).replace(/\n/g, ' | ') }));
}
await worker.terminate();
