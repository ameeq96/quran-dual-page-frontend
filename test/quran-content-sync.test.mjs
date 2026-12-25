import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url), loaded = new Map();
function source(relative) {
  const filename = path.resolve(root, relative);
  if (loaded.has(filename)) return loaded.get(filename).exports;
  const module = { exports: {} }; loaded.set(filename, module);
  const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2021,
    module: ts.ModuleKind.CommonJS, esModuleInterop: true }, fileName: filename }).outputText;
  const localRequire = specifier => {
    if (specifier.startsWith('.')) {
      const target = path.resolve(path.dirname(filename), specifier.replace(/\.js$/, '.ts'));
      if (existsSync(target)) return source(path.relative(root, target));
    }
    return require(specifier);
  };
  vm.runInThisContext(Module.wrap(compiled), { filename })(module.exports, localRequire, module, filename, path.dirname(filename));
  return module.exports;
}
const { ReaderSync } = source('server/study/quran_content_sync.service.ts');
const lengths = [7,286,200,176,120,165,206,75,129,109,123,111,43,52,99,128,111,110,98,135,112,78,118,64,77,227,93,88,69,60,34,30,73,54,45,83,182,88,75,85,54,53,89,59,37,35,38,29,18,45,60,49,62,55,78,96,29,22,24,13,14,11,11,18,12,12,30,52,52,44,28,28,20,56,40,31,50,40,46,42,29,19,36,25,22,17,19,26,30,20,15,21,11,8,8,19,5,8,8,11,11,8,3,9,5,4,7,3,6,3,5,4,5,6];
const rows = id => lengths.flatMap((n,i) => Array.from({length:n}, (_,j) => ({
  resource_content_id:id, verse_key:`${i+1}:${j+1}`, text:'fixture-'+id,
  text_uthmani:'must not be copied', foot_notes:[],
})));
const change = (id, type='RESOURCE_CREATE', group='translations') =>
  ({resource_group:group,resource_id:id,type});
function page(mutations, next=null) {
  return {mutations, sync_until_sequence:8,has_more:!!next,next_page_url:next,next_sync_token:next?null:'checkpoint'};
}
function setup() {
  const calls = [];
  let now = 0;
  const client = {
    async syncBootstrap(filter) {
      calls.push(filter);
      return page([change(84)],'cursor');
    },
    async nextSyncPage(cursor) {
      assert.equal(cursor,'cursor');
      return page([change(97)]);
    },
    async syncChanges(filter,token) {
      calls.push(token);
      return page([change(97,'ROW_UPDATE'),change(97,'ROW_UPDATE')]);
    },
    async snapshot(group,id) {
      calls.push(id);
      return {resource_group:group,resource_id:id,records:rows(id)};
    },
  };
  const sync = new ReaderSync(client,'translations',()=>now);
  return {sync,client,calls,days:n=>{now+=n*86400000}};
}

test('one paginated bootstrap for concurrent readers, no Arabic fields, one snapshot per changed edition',async()=>{
  const {sync,client,calls,days}=setup();
  const [a,b]=await Promise.all([sync.current(),sync.current()]);
  assert.equal(a,b);
  assert.deepEqual(calls,['translations:84,97',84,97]);
  assert.equal(Object.keys(a.data[97]).length,6236);
  assert.equal(a.data[84]['114:6'],'fixture-84');
  assert.ok(!JSON.stringify(a).includes('must not be copied'));
  days(2); await sync.current(); assert.equal(calls.length,3);
  const old=client.snapshot;
  client.snapshot=async(...args)=>{const s=await old(...args);s.records[0].foot_notes=[{text:'original note'}];return s};
  days(1);const next=await sync.current();
  assert.deepEqual(calls.slice(3),['checkpoint',97]);
  assert.notEqual(next.version,a.version);
  assert.equal(next.data[97]['1:1'],'fixture-97\noriginal note');
  assert.equal(a.data[97]['1:1'],'fixture-97');
});
for(const [name,inject] of Object.entries({
  duplicate: r=>{r[1].verse_key='1:1'},missing:r=>r.pop(),invalid:r=>{r[0].verse_key='114:7'},
  swapped:r=>{r[0].resource_content_id=84},empty:r=>{r[0].text=' '},
  interrupted:()=>{throw Error('network')},
})){
  test(name+' cannot replace validated translations',async()=>{
    const {sync,client,days}=setup();
    const prev=await sync.current();days(3);
    const old=client.snapshot;
    client.snapshot=async(...args)=>{const s=await old(...args);inject(s.records);return s};
    assert.equal(await sync.current(),prev);
    days(5);assert.equal(await sync.current(),undefined);
  });
}
test('rejects core text, missing translation and cursor cycles',async()=>{
  for(const build of [()=>page([change(1,'RESOURCE_CREATE','quran_core')]),()=>page([change(84)]),()=>page([],'cursor')]){
    const {sync,client}=setup();
    client.syncBootstrap=client.nextSyncPage=async()=>build();
    assert.equal(await sync.current(),undefined);
  }
});
test('recording URL is tied to reciter and chapter; changed, withdrawn and untrusted files',async()=>{
  let now=0;const {client}=setup();
  const mutation=type=>change(7,type,'chapter_recitations');
  client.syncBootstrap=async()=>page([mutation('RESOURCE_CREATE')]);
  client.syncChanges=async()=>page([mutation('ROW_UPDATE')]);
  let url='https://download.quranicaudio.com/a.mp3';
  client.snapshot=async(group,id)=>({resource_group:group,resource_id:id,records:[
    {record_type:'chapter_audio_file',audio_recitation_id:id,chapter_id:1,audio_url:url}]});
  const sync=new ReaderSync(client,'chapter_recitations',()=>now);
  assert.equal((await sync.current()).data[7][1],url);
  now+=3*86400000;url='https://audio.qurancdn.com/b.mp3';
  const good=await sync.current();assert.equal(good.data[7][1],url);
  now+=3*86400000;url='https://unknown.invalid/x';assert.equal(await sync.current(),good);
  now+=86400000;client.syncChanges=async()=>page([mutation('RESOURCE_DELETE')]);
  assert.deepEqual((await sync.current()).data[7],{});
});
