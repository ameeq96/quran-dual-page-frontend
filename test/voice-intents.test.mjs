import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicAiService } from '../server-dist/public/public_ai.service.js';

const actions = [
  { id:'back', label:'Back to the previous screen | واپس | الرجوع', kind:'command' },
  { id:'settings', label:'Open settings | ترتیبات | الإعدادات', kind:'command' },
  { id:'next', label:'Next Quran page | اگلا صفحہ | الصفحة التالية', kind:'command' },
  { id:'search', label:'Search', kind:'setText' },
];
const config = { endpoint:'http://127.0.0.1:11435', provider:'ollama', customHeaders:{}, secret:'',
  model:'qwen3:0.6b', providerLabel:'Ollama', statusLabel:'Ready', systemPrompt:'' };
function service(output, suppliedActions=actions) {
  const instance = new PublicAiService({}, {});
  instance.loadRuntimeConfig = async () => config;
  instance.runProvider = async (_config, system, prompt, schema) => {
    assert.match(system, /English, Urdu or Arabic/);
    if (system.startsWith('Classify a spoken')) {
      assert.equal(schema.additionalProperties,false);
      return JSON.stringify({intent:output.actionId!==null?'other':'none'});
    }
    assert.ok(schema.oneOf.every(branch => branch.additionalProperties === false));
    assert.deepEqual(Object.keys(JSON.parse(prompt)).sort(), ['actions','language','request']);
    const supplied=JSON.parse(prompt).actions;
    const index=suppliedActions.findIndex(item=>item.id===output.actionId);
    const token=index<0?output.actionId:supplied.find(item=>item.id.startsWith(`a${index}_`))?.id ?? 'not-offered';
    return JSON.stringify({...output,actionId:token});
  };
  return instance;
}
test('voice API only returns an allowed supplied action', async () => {
  const result = await service({actionId:'back',value:null}).runVoiceIntent({text:'واپس لے چلو',language:'ur',actions});
  assert.deepEqual(result,{actionId:'back',value:null});
});
for (const invalid of [
  {actionId:'arbitrary',value:null}, {actionId:'back',value:'execute'},
  {actionId:'back',value:null,code:'anything'}, {actionId:'search',value:null},
  {actionId:'search',value:'invented query'},
]) test(`rejects unsafe model output ${JSON.stringify(invalid)}`, async () => {
  await assert.rejects(service(invalid).runVoiceIntent({text:'back',language:'en',actions}), error => error.statusCode === 503);
});
test('uncertain input produces no action; search preserves the requested script', async () => {
  assert.deepEqual(await service({actionId:null,value:null}).runVoiceIntent({text:'maybe',language:'en',actions}),{actionId:null,value:null});
  assert.deepEqual(await service({actionId:'search',value:'الرحمن'}).runVoiceIntent({text:'ابحث عن الرحمن',language:'ar',actions}),{actionId:'search',value:'الرحمن'});
  await assert.rejects(service({actionId:'search',value:'What is the weather tomorrow?'}).runVoiceIntent({text:'What is the weather tomorrow?',language:'en',actions}),error=>error.statusCode===503);
});
test('negative speech never reaches the model',async()=>{
  const instance=service({actionId:'next',value:null});
  instance.loadRuntimeConfig=async()=>{throw new Error('Must not request AI');};
  for(const text of ["do not open settings",'ترتیبات مت کھولو','لا تفتح الإعدادات']) {
    assert.deepEqual(await instance.runVoiceIntent({text,language:'en',actions}),{actionId:null,value:null});
  }
});
test('explicit sensitive commands can select only an offered control; client confirmation remains required',async()=>{
  const supplied=[{id:'delete',label:'Delete bookmark',kind:'tap'},{id:'send',label:'Send report',kind:'tap'}];
  assert.deepEqual(await service({actionId:'delete',value:null},supplied).runVoiceIntent({text:'Please remove that bookmark',language:'en',actions:supplied}),{actionId:'delete',value:null});
  assert.deepEqual(await service({actionId:'send',value:null},supplied).runVoiceIntent({text:'أرسل هذا التقرير',language:'ar',actions:supplied}),{actionId:'send',value:null});
});
test('AI classifies non-command speech before it can select an action',async()=>{
  const instance=service({actionId:'next',value:null});let calls=0;
  instance.runProvider=async()=>{calls++;return JSON.stringify({intent:'none'});};
  assert.deepEqual(await instance.runVoiceIntent({text:'آج موسم کیسا ہے',language:'ur',actions}),{actionId:null,value:null});
  assert.equal(calls,1);
  instance.runProvider=async()=>JSON.stringify({intent:'invalid'});
  await assert.rejects(instance.runVoiceIntent({text:'پڑھو',language:'ur',actions}),error=>error.statusCode===503);
});
test('semantic reading intent uses only the supplied current reading action',async()=>{
  const instance=service({actionId:'settings',value:null});let calls=0;
  instance.runProvider=async()=>{calls++;return JSON.stringify({intent:'read'});};
  const supplied=[{id:'continue',label:'متابعة القراءة',kind:'tap'},{id:'settings',label:'Settings',kind:'command'}];
  assert.deepEqual(await instance.runVoiceIntent({text:'أكمل القراءة',language:'ar',actions:supplied}),{actionId:'continue',value:null});
  assert.equal(calls,1);
  instance.runProvider=async()=>JSON.stringify({intent:'next'});
  const duplicate=[...supplied,{id:'continue2',label:'متابعة القراءة',kind:'tap'},
    {id:'feature:reader',label:'Read Quran',kind:'command'}];
  assert.deepEqual(await instance.runVoiceIntent({text:'آگے پیج',language:'ur',actions:duplicate}),{actionId:'feature:reader',value:null});
});
test('semantic Back and Stop cannot become Previous page or audio Stop',async()=>{
  const instance=service({actionId:'previous',value:null});
  const supplied=[{id:'back',label:'Back to previous screen',kind:'command'},
    {id:'previous',label:'Previous Quran page',kind:'command'},
    {id:'stop',label:'Stop microphone',kind:'command'},
    {id:'audio',label:'Stop recitation',kind:'command'}];
  instance.runProvider=async()=>JSON.stringify({intent:'back'});
  assert.deepEqual(await instance.runVoiceIntent({text:'ارجع للخلفي',language:'ar',actions:supplied}),{actionId:'back',value:null});
  instance.runProvider=async()=>JSON.stringify({intent:'stopMicrophone'});
  assert.deepEqual(await instance.runVoiceIntent({text:'مائیک بند کرو',language:'ur',actions:supplied}),{actionId:'stop',value:null});
});
test('natural reading requests reach AI without a fixed command-word gate',async()=>{
  const supplied=[{id:'continue',label:'Continue reading',kind:'tap'}];
  for(const [language,text] of [['en','I would like to carry on'],['ur','پڑھو'],['ur','آگے پیج'],['ar','اقرأ'],['ar','أكمل القراءة']]) {
    assert.deepEqual(await service({actionId:'continue',value:null},supplied).runVoiceIntent({
      text,language,actions:supplied}),{actionId:'continue',value:null});
  }
  assert.deepEqual(await service({actionId:null,value:null}).runVoiceIntent({
    text:'What is the weather tomorrow?',language:'en',actions}),{actionId:null,value:null});
});
test('Arabic opening wording reaches the bounded model even without the definite article in the label',async()=>{
  assert.deepEqual(await service({actionId:'settings',value:null}).runVoiceIntent({
    text:'أريد فتح إعدادات التطبيق',language:'ar',actions}),{actionId:'settings',value:null});
});
test('validates request bounds, duplicates and per-peer rate limit', async () => {
  const instance = service({actionId:'back',value:null});
  for (const request of [null, {text:'x',language:'en',actions:[]},
    {text:'x',language:'ur',actions:[actions[0],actions[0]]},
    {text:'x'.repeat(401),language:'en',actions}, {text:'x',language:'zz',actions}]) {
    await assert.rejects(instance.runVoiceIntent(request), error => error.statusCode === 400);
  }
  for (let i=0;i<12;i++) await instance.runVoiceIntent({text:'back',language:'en',actions},'same-peer');
  await assert.rejects(instance.runVoiceIntent({text:'back',language:'en',actions},'same-peer'),error=>error.statusCode===429);
});
test('optional real Ollama multilingual command check', {skip:!process.env.QURAN_VOICE_OLLAMA_TEST_URL}, async () => {
  const instance = new PublicAiService({}, {});
  instance.loadRuntimeConfig = async () => ({...config,endpoint:process.env.QURAN_VOICE_OLLAMA_TEST_URL});
  const catalogue=[...actions,...[
    'Go home','Stop microphone','Play recitation','Pause recitation','Stop recitation','Replay recitation',
    'Next Qari','Listening tools','Audio bookmarks','Continue reading','Surah list','Juz list','Bookmarks',
    'Listen','Prayer times','Worship','More','Study','Learning','Tajweed','Notes','AI studio','Downloads',
    'Audio downloads','History','Reading plans','Hifz','Reading reminder','Family profiles','Backup',
    'Dashboard','Thumbnails','Compare','Kanzul Iman','Travel','Hifz progress','Ayah collections',
    'Family challenges','Mushaf tools','Practice','Read together','Scan match','Azkar','Children learning',
    'Namaz guide','Full screen','Brightness','Night mode','Reading ruler','Zoom in','Zoom out',
  ].map((label,index)=>({id:`control-${index}`,label,kind:'tap'}))];
  for (const [language,text,expected] of [
    ['en','Take me back to the screen I was on before.','back'],
    ['ur','مجھے پچھلی اسکرین پر واپس جانا ہے','back'],
    ['ar','أريد الرجوع إلى الشاشة السابقة','back'],
    ['en','Can you bring up the app settings for me?','settings'],
    ['ur','ایپ کی ترتیبات دکھا دیں','settings'],
    ['ar','من فضلك افتح إعدادات التطبيق','settings'],
    ['ar','أريد فتح إعدادات التطبيق','settings'],
    ['en','Let me see the next Quran page.','next'],
    ['ur','قرآن کا اگلا صفحہ دکھا دو','next'],
    ['ar','اعرض الصفحة التالية من القرآن','next'],
    ['ar','ابحث عن الرحمن','search'],
    ['en','What is the weather tomorrow?',null],
  ]) {
    const started=Date.now();
    const actual=await instance.runVoiceIntent({text,language,actions:catalogue},`qa-${language}-${expected}`);
    assert.equal(actual.actionId,expected,`${language} ${expected}: ${JSON.stringify(actual)}`);
    console.log(`Verified ${language}/${expected} in ${Date.now()-started}ms`);
  }
});
