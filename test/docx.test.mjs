import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import { buildDocx, textToParagraphs, zip } from '../src/main/docx.mjs';

// 테스트용 최소 zip 읽기: 중앙 디렉터리를 따라 파일을 푼다.
function unzip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'EOCD 없음');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lnameLen = buf.readUInt16LE(local + 26);
    const lextra = buf.readUInt16LE(local + 28);
    const data = buf.subarray(local + 30 + lnameLen + lextra, local + 30 + lnameLen + lextra + size);
    files[name] = (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    p += 46 + nameLen;
  }
  return files;
}

test('zip: 한글 파일 이름과 내용을 그대로 담는다', () => {
  const files = unzip(zip([{ name: '가.txt', data: '나다라' }, { name: 'b/c.xml', data: '<x/>' }]));
  assert.deepEqual(files, { '가.txt': '나다라', 'b/c.xml': '<x/>' });
});

test('원고 텍스트 → 문단: 빈 줄은 간격, 두 줄 이상 비면 장면 전환', () => {
  assert.deepEqual(textToParagraphs('a\n\nb\n\n\nc\r\nd  \n'), ['a', 'b', '', 'c', 'd']);
  assert.deepEqual(textToParagraphs('\n\n\n첫 줄'), ['첫 줄']);
  assert.deepEqual(textToParagraphs(''), []);
});

test('docx: Word가 요구하는 부품과 장 구조, 특수 문자 처리', () => {
  const files = unzip(buildDocx({
    title: '비의 서점 & <특수>', logline: '소개',
    chapters: [{ title: '하나', text: '첫 문단\t탭\n\n둘째 \u0001문단 \ud800' }, { title: '둘', text: '본문' }],
  }, { font: 'sans', sizePt: 12, lineSpacing: 2, indent: false }));
  for (const part of ['[Content_Types].xml', '_rels/.rels', 'word/_rels/document.xml.rels', 'word/document.xml', 'word/styles.xml', 'docProps/core.xml']) assert.ok(files[part], part);
  const doc = files['word/document.xml'];
  assert.match(doc, /<w:pStyle w:val="Title"\/><\/w:pPr><w:r><w:t xml:space="preserve">비의 서점 &amp; &lt;특수&gt;<\/w:t>/);
  assert.equal((doc.match(/w:val="Heading1"/g) || []).length, 2);
  assert.match(doc, /첫 문단<\/w:t><w:tab\/><w:t xml:space="preserve">탭/);
  assert.ok(!doc.includes('\u0001'));
  assert.ok(doc.includes('�') && !/[\ud800-\udfff]/.test(doc));
  const styles = files['word/styles.xml'];
  assert.match(styles, /w:eastAsia="맑은 고딕"/);
  assert.match(styles, /<w:sz w:val="24"\/>/);
  assert.match(styles, /w:line="480"/);
  assert.ok(!/w:firstLine="2/.test(styles.split('</w:docDefaults>')[0]), '들여쓰기 끔');
  assert.match(styles, /<w:pageBreakBefore\/>/);
});
