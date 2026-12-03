import test from 'node:test';
import assert from 'node:assert/strict';
import {PlayoutWarmup} from '../lib/playout.mjs';

function fixture({phase='episode',prepare=async()=>({status:'queued'}),now=()=>1000}={}){
  const calls={schedules:0,prepared:[],protected:[],warnings:0};
  const episodes=[0,1,2].map(n=>({id:`ep${n}`,audio:[{language:'ru'},{language:'en'}]}));
  const schedule={current:{id:'ep0',start:100},upcoming:[{id:'ep1',start:200},{id:'ep2',start:300}],phase};
  const playout=new PlayoutWarmup({
    channel:{getSchedule:async({count})=>{calls.schedules++;assert.equal(count,3);return schedule;}},
    library:{getEpisodes:async()=>episodes},
    transcoder:{prepare:async(ep,track,options)=>{calls.prepared.push({id:ep.id,track,...options});return prepare(ep,track,options);},setProtectedKeys:keys=>{calls.protected.push(keys);}},
    logger:{warn(){calls.warnings++;}},now,
  });
  return {playout,calls,schedule};
}

test('background warmup prepares current and next two with bounded priorities',async()=>{
  const {playout,calls}=fixture();await playout.runOnce();
  assert.deepEqual(calls.prepared,[{id:'ep0',track:0,priority:20},{id:'ep1',track:0,priority:-20},{id:'ep2',track:0,priority:-20}]);
  assert.deepEqual(calls.protected.at(-1),['ep0/0','ep1/0','ep2/0']);await playout.stop();
});

test('fresh playback heartbeat warms only the selected current track',async()=>{
  const {playout,calls,schedule}=fixture();playout.heartbeat({id:'ep0',start:schedule.current.start,track:1});await playout.runOnce();
  assert.deepEqual(calls.prepared,[{id:'ep0',track:1,priority:20},{id:'ep1',track:0,priority:-20},{id:'ep2',track:0,priority:-20}]);await playout.stop();
});

test('bumper skips the ended current episode',async()=>{
  const {playout,calls}=fixture({phase:'bumper'});await playout.runOnce();
  assert.deepEqual(calls.prepared,[{id:'ep1',track:0,priority:-20},{id:'ep2',track:0,priority:-20}]);
  assert.deepEqual(calls.protected.at(-1),['ep1/0','ep2/0']);await playout.stop();
});

test('viewer protected keys expire and warmup errors recover without overlapping runs',async()=>{
  let time=Date.now(),release;const gate=new Promise(resolve=>{release=resolve;});let first=true;
  const {playout,calls,schedule}=fixture({now:()=>time,prepare:async()=>{if(first){first=false;await gate;throw Error('temporary');}return{status:'queued'};}});
  playout.setViewerProtectedKeys(['old/viewer']);playout.heartbeat({id:'ep0',start:schedule.current.start,track:1});
  const firstRun=playout.runOnce(),sameRun=playout.runOnce();assert.equal(firstRun,sameRun);assert.equal(calls.schedules,0);await Promise.resolve();assert.equal(calls.schedules,1);
  release();await firstRun;assert.equal(calls.warnings,1);
  time+=61_000;await playout.runOnce();assert.ok(!calls.protected.at(-1).includes('old/viewer'));
  assert.deepEqual(calls.prepared.slice(-3).map(x=>[x.id,x.track]),[['ep0',0],['ep1',0],['ep2',0]]);await playout.stop();
});

test('stop cancels delayed startup and waits for an active warmup',async()=>{
  let cleared=false,release;const gate=new Promise(resolve=>{release=resolve;});
  const {playout,calls}=fixture({prepare:async()=>gate});
  playout.initialDelayMs=100_000;playout.setTimeoutFn=fn=>({unref(){}});playout.clearTimeoutFn=()=>{cleared=true;};
  playout.setIntervalFn=()=>({unref(){}});playout.clearIntervalFn=()=>{};
  await playout.start();assert.equal(calls.schedules,0);await playout.stop();assert.equal(cleared,true);assert.equal(calls.schedules,0);
  assert.throws(()=>playout.start(),/stopped/);release();
});

test('a future source cannot start while the current source is still being fingerprinted',async()=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const {playout,calls}=fixture({prepare:async ep=>{if(ep.id==='ep0')await gate;return{status:'queued'};}});
  const running=playout.runOnce();await new Promise(setImmediate);
  assert.deepEqual(calls.prepared.map(job=>job.id),['ep0']);
  release();await running;assert.deepEqual(calls.prepared.map(job=>job.id),['ep0','ep1','ep2']);await playout.stop();
});
