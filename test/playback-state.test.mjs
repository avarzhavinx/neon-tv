import test from 'node:test';
import assert from 'node:assert/strict';
import {episodeKey,liveOffset,broadcastPhase,playbackPresentation,scheduledBumper,playbackToggleAction} from '../public/playback-state.js';
const episode={id:'one',start:1000,end:61000,duration:60},next={id:'two',start:69000,end:129000,duration:60};
test('broadcast occurrence includes its start so a repeating single episode reloads',()=>{
  assert.notEqual(episodeKey(episode),episodeKey({...episode,start:69000}));
});
test('playback boundaries distinguish a real episode, eight-second bumper and stale data',()=>{
  assert.equal(broadcastPhase(episode,next,60999),'episode');
  assert.equal(broadcastPhase(episode,next,61000),'bumper');
  assert.equal(broadcastPhase(episode,next,68999),'bumper');
  assert.equal(broadcastPhase(episode,next,69000),'stale');
  assert.equal(liveOffset(episode,0),0);assert.equal(liveOffset(episode,999999),59.8);
});
test('a cold start before the first scheduled episode presents its pre-roll gap as a bumper',()=>{
  assert.equal(broadcastPhase(null,next,next.start-1),'bumper');
  assert.deepEqual(scheduledBumper(null,next,next.start-1),{next,secondsRemaining:1});
  assert.equal(broadcastPhase(null,next,next.start),'connecting');
});
test('bumper countdown follows the scheduled next start and never invents an interval',()=>{
  assert.deepEqual(scheduledBumper(episode,next,61000),{next,secondsRemaining:8});
  assert.deepEqual(scheduledBumper(episode,next,62001),{next,secondsRemaining:7});
  assert.equal(broadcastPhase(episode,next,68999),'bumper');
  assert.equal(broadcastPhase(episode,next,69000),'stale');
  assert.equal(scheduledBumper(episode,next,69000),null);
  assert.equal(broadcastPhase(episode,null,61000),'stale');
  assert.equal(broadcastPhase(episode,{...next,start:episode.end},61000),'stale');
});
test('play and pause toggles follow playback intent while the media element is paused in the gap',()=>{
  assert.equal(playbackToggleAction('play'),'pause');
  assert.equal(playbackToggleAction('pause'),'resume');
  assert.equal(playbackToggleAction('play',true),'resume');
});
test('stale boundary reconnects on schedule and the adopted next episode is live at its start',()=>{
  assert.equal(playbackPresentation({episode,next,now:next.start,intent:'play',online:true}).state,'connecting');
  assert.equal(playbackPresentation({episode:next,next:{id:'three',start:137000},now:next.start,intent:'play',online:true,ready:true}).state,'playing');
});
test('user pause wins over a bumper and autoplay blocking never becomes a network error',()=>{
  assert.equal(playbackPresentation({episode,next,now:62000,intent:'pause',ready:true}).state,'paused');
  const blocked=playbackPresentation({episode,next,now:2000,intent:'play',blocked:true,online:true});
  assert.equal(blocked.state,'blocked');assert.equal(blocked.overlay,true);
});
test('loss of control connection leaves a buffered playing video visible',()=>{
  const presentation=playbackPresentation({episode,next,now:2000,intent:'play',online:false,ready:true});
  assert.equal(presentation.state,'offline');assert.equal(presentation.overlay,false);
  assert.equal(playbackPresentation({episode,next,now:70000,intent:'play',online:false,ready:true}).overlay,true);
});
