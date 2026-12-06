import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createReadingSessionsRouter } from '../server/reading_sessions/reading_sessions.service.ts';

test('private sessions: consent, host authority, matching identity, leave, close and expiry', async () => {
  let clock = 1000;
  const app = express(); app.use(express.json({limit:'4kb'}));
  app.use('/sessions', createReadingSessionsRouter({now:()=>clock,lifetimeMs:60000,maxRooms:2}));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const base = `http://127.0.0.1:${server.address().port}/sessions`;
  async function call(path='', body, token, method=body ? 'POST':'GET') {
    const response = await fetch(base+path,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},body:body?JSON.stringify(body):undefined});
    return {status:response.status, body:response.status===204?null:await response.json()};
  }
  try {
    const state={edition:'16_lines',page:1,pageCount:548,digest:'a'.repeat(64)};
    assert.equal((await call('',{state:{...state,page:549}})).status,400);
    const room=(await call('',{state})).body;
    assert.equal((await call('/'+room.roomId)).status,404);
    assert.equal((await call('/'+room.roomId+'/join',{inviteToken:'x'.repeat(32)})).status,404);
    const guest=(await call('/'+room.roomId+'/join',{inviteToken:room.inviteToken})).body;
    assert.ok(guest.guestToken); assert.deepEqual(guest.state,state);
    assert.equal((await call('/'+room.roomId+'/close',{},guest.guestToken)).status,404);
    assert.equal((await call('/'+room.roomId+'/state',{state:{...state,notes:'must not be relayed'}},room.hostToken)).status,400);
    assert.equal((await call('/'+room.roomId,undefined,room.inviteToken)).status,404);
    for(let i=0;i<7;i++) assert.equal((await call('/'+room.roomId+'/join',{inviteToken:room.inviteToken})).status,201);
    assert.equal((await call('/'+room.roomId+'/join',{inviteToken:room.inviteToken})).status,409);
    assert.equal((await call('/'+room.roomId+'/state',{state:{...state,page:2}},guest.guestToken)).status,404);
    const moved=await call('/'+room.roomId+'/state',{state:{...state,page:2}},room.hostToken);
    assert.equal(moved.body.revision,2);
    const read=await call('/'+room.roomId,undefined,guest.guestToken);
    assert.equal(read.body.state.page,2); assert.equal(read.body.hostToken,undefined);
    clock+=31000;
    assert.equal((await call('/'+room.roomId,undefined,guest.guestToken)).body.hostPresent,false);
    assert.equal((await call('/'+room.roomId+'/leave',{},guest.guestToken)).status,204);
    assert.equal((await call('/'+room.roomId,undefined,guest.guestToken)).status,404);
    assert.equal((await call('/'+room.roomId+'/close',{},room.hostToken)).status,204);
    assert.equal((await call('/'+room.roomId,undefined,room.hostToken)).status,404);
    const expired=(await call('',{state})).body; clock+=60001;
    assert.equal((await call('/'+expired.roomId,undefined,expired.hostToken)).status,404);
    assert.equal((await call('/'+expired.roomId+'/join',{inviteToken:expired.inviteToken})).status,404);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});


test('a guest can pause for several minutes without losing membership before room expiry', async () => {
  let clock=1000;
  const app=express();app.use(express.json({limit:'4kb'}));
  app.use(createReadingSessionsRouter({now:()=>clock}));
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  const state={edition:'16_lines',page:1,pageCount:548,digest:'a'.repeat(64)};
  const post=async (path,body,token)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},body:JSON.stringify(body)});
  try {
    const room=await (await post('/',{state})).json();
    const guest=await (await post('/'+room.roomId+'/join',{inviteToken:room.inviteToken})).json();
    clock+=180000;
    assert.equal((await post('/'+room.roomId+'/state',{state:{...state,page:2}},room.hostToken)).status,200);
    const resumed=await fetch(base+'/'+room.roomId,{headers:{Authorization:`Bearer ${guest.guestToken}`}});
    assert.equal(resumed.status,200);assert.equal((await resumed.json()).state.page,2);
  } finally {await new Promise(resolve=>server.close(resolve));}
});
