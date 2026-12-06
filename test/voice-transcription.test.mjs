import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createVoiceTranscriptionRouter, validCommandWave } from '../server-dist/voice/voice_transcription.service.js';

function wave() {
  const b=Buffer.alloc(32044);
  b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
  b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);
  b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(b.length-44,40);
  return b;
}
test('accepts bounded mono PCM and rejects malformed duration/channel/header fields',()=>{
  assert.equal(validCommandWave(wave()),true);
  for(const mutate of [b=>b.writeUInt16LE(2,22),b=>b.writeUInt32LE(48000,24),b=>b.writeUInt32LE(1,40),b=>b.write('evil',0)]) {
    const b=wave();mutate(b);assert.equal(validCommandWave(b),false);
  }
  assert.equal(validCommandWave(Buffer.alloc(40)),false);
  assert.equal(validCommandWave(Buffer.alloc(400000)),false);
});
test('HTTP guard rejects bad audio and returns only text/language with no-store',async()=>{
  let calls=0;
  const app=express();
  app.use('/voice',createVoiceTranscriptionRouter({start(){},async transcribe(audio){calls++;assert.deepEqual(audio,wave());return {text:'ترتیبات کھولو',language:'ur'};}}));
  const server=app.listen(0,'127.0.0.1'); await new Promise(resolve=>server.once('listening',resolve));
  const url=`http://127.0.0.1:${server.address().port}/voice`;
  try {
    const bad=await fetch(url,{method:'POST',headers:{'Content-Type':'audio/wav'},body:Buffer.alloc(40)});
    assert.equal(bad.status,400);assert.equal(calls,0);
    const good=await fetch(url,{method:'POST',headers:{'Content-Type':'audio/wav'},body:wave()});
    assert.equal(good.status,200);assert.equal(good.headers.get('cache-control'),'no-store');
    assert.deepEqual(await good.json(),{text:'ترتیبات کھولو',language:'ur'});assert.equal(calls,1);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});
test('unavailable transcription returns an error without exposing audio or worker details',async()=>{
  const app=express();app.use('/voice',createVoiceTranscriptionRouter({start(){},async transcribe(){throw new Error('internal details');}}));
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  try {
    const response=await fetch(`http://127.0.0.1:${server.address().port}/voice`,{method:'POST',headers:{'Content-Type':'audio/wav'},body:wave()});
    assert.equal(response.status,503);assert.doesNotMatch(await response.text(),/internal details/);
  } finally {await new Promise(resolve=>server.close(resolve));}
});


test('optional real synthetic speech round-trip recognizes English, Urdu and Arabic',
  { skip: process.env.READER_VOICE_REAL_QA !== '1', timeout: 120000 }, async t => {
    const cases = [
      ['en', /open settings/i],
      ['ur-natural', /ترتیبات/],
      ['ar-natural', /الإعدادات/],
      ['ur-next', /اگلا صفحہ/],
      ['ar-back', /[اإ]رجع/],
      ['ur-listen', /تلاوت/],
      ['ur-interface', /اردو/],
      ['ar-interface', /بالعربية/],
      ['en-interface', /english/i],
    ];
    for (const [name, expected] of cases) await t.test(name, async () => {
      const fixture = await fetch(`http://127.0.0.1:8752/__qa_audio/${name}`);
      assert.equal(fixture.status, 200);
      const response = await fetch('http://127.0.0.1:8750/public/ai/voice-transcribe', {
        method: 'POST', headers: { 'Content-Type': 'audio/wav' },
        body: await fixture.arrayBuffer(), signal: AbortSignal.timeout(25000),
      });
      assert.equal(response.status, 200);
      assert.match((await response.json()).text, expected);
    });
    await t.test('silence produces no command', async () => {
      const response = await fetch('http://127.0.0.1:8750/public/ai/voice-transcribe', {
        method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wave(),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { text: '', language: null });
    });
  });
