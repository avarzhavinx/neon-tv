import test from 'node:test';
import assert from 'node:assert/strict';
import {playerShortcut,claimWins,pauseKeyAllowed,toggleMuteState} from '../public/player.js';

test('player shortcuts follow physical keys in English and Russian layouts',()=>{
  for(const [code,key,action] of [['KeyF','а','fullscreen'],['KeyK','л','pause'],['KeyM','ь','mute'],['Space',' ','pause'],['ArrowUp','ArrowUp','louder'],['ArrowDown','ArrowDown','quieter']])assert.equal(playerShortcut({code,key}),action);
  assert.equal(playerShortcut({key:'F'}),'fullscreen');assert.equal(playerShortcut({key:'m'}),'mute');
});

test('player does not consume browser commands or composing input',()=>{
  for(const modifier of ['altKey','ctrlKey','metaKey','isComposing'])assert.equal(playerShortcut({code:'KeyF',key:'f',[modifier]:true}),'');
  assert.equal(playerShortcut({code:'KeyQ',key:'q'}),'');
});

test('I opens the info card',()=>{
  assert.equal(playerShortcut({code:'KeyI',key:'ш'}),'info');assert.equal(playerShortcut({key:'I'}),'info');
});

test('Space only pauses when the player has focus or is fullscreen, so the page can scroll',()=>{
  const space={code:'Space',key:' '};
  assert.equal(pauseKeyAllowed(space,{}),false);
  assert.equal(pauseKeyAllowed(space,{focusInside:true}),true);
  assert.equal(pauseKeyAllowed(space,{fullscreen:true}),true);
  assert.equal(pauseKeyAllowed({code:'KeyK',key:'k'},{}),true);
});

test('unmuting from volume 0 restores the last audible volume',()=>{
  assert.deepEqual(toggleMuteState({volume:.4,muted:false,last:.7}),{volume:.4,muted:true});
  assert.deepEqual(toggleMuteState({volume:.4,muted:true,last:.7}),{volume:.4,muted:false});
  assert.deepEqual(toggleMuteState({volume:0,muted:false,last:.5}),{volume:.5,muted:false});
  assert.deepEqual(toggleMuteState({volume:0,muted:true,last:0}),{volume:.7,muted:false});
});

test('simultaneous playback claims choose one tab instead of pausing both',()=>{
  const a={type:'claim',id:'a',at:100},b={type:'claim',id:'b',at:100};
  assert.equal(claimWins(b,a.id,a.at),true);assert.equal(claimWins(a,b.id,b.at),false);
  assert.equal(claimWins(a,a.id,a.at),false);assert.equal(claimWins({...a,at:99},b.id,b.at),false);
  assert.equal(claimWins({...a,at:101},b.id,b.at),true);
  assert.equal(claimWins({type:'claim',id:'c',at:NaN},b.id,b.at),false);
});
