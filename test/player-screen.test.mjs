import test from 'node:test';
import assert from 'node:assert/strict';
import {createScreenMode} from '../public/player.js';

function fixture(){
  const classes=()=>{const values=new Set();return {contains:v=>values.has(v),toggle(v,on){on?values.add(v):values.delete(v);},remove(...items){items.forEach(v=>values.delete(v));}};};
  const doc=new EventTarget();doc.body={classList:classes()};doc.fullscreenElement=null;
  const element={classList:classes(),contains:node=>node===element};
  doc.exitFullscreen=async()=>{doc.fullscreenElement=null;doc.dispatchEvent(new Event('fullscreenchange'));};
  element.requestFullscreen=async()=>{doc.fullscreenElement=element;doc.dispatchEvent(new Event('fullscreenchange'));};
  const states=[];const mode=createScreenMode(element,doc,on=>states.push(on));
  return {doc,element,mode,states};
}

test('native fullscreen toggles in both directions and follows browser Escape',async()=>{
  const {doc,element,mode,states}=fixture();
  await mode.toggle();assert.equal(doc.fullscreenElement,element);assert.equal(mode.active(),true);
  await mode.toggle();assert.equal(mode.active(),false);
  await mode.toggle();await doc.exitFullscreen();assert.equal(mode.active(),false);
  assert.equal(states.at(-1),false);assert.equal(doc.body.classList.contains('tv-fullscreen'),false);mode.dispose();
});

test('denied and unavailable native fullscreen use a reversible viewport fallback',async()=>{
  for(const request of [undefined,async()=>{throw Error('Denied');}]){
    const {doc,element,mode,states}=fixture();element.requestFullscreen=request;
    await mode.toggle();assert.equal(mode.active(),true);assert.equal(element.classList.contains('is-fullscreen-fallback'),true);assert.equal(states.at(-1),true);
    await mode.toggle();assert.equal(mode.active(),false);assert.equal(doc.body.classList.contains('tv-fullscreen'),false);mode.dispose();
  }
});

test('repeated activation does not race a pending fullscreen request',async()=>{
  const {element,doc,mode}=fixture();let resolve,calls=0;
  element.requestFullscreen=()=>{calls++;return new Promise(r=>{resolve=()=>{doc.fullscreenElement=element;r();};});};
  const pending=mode.toggle();await mode.toggle();assert.equal(calls,1);
  resolve();await pending;assert.equal(mode.active(),true);await mode.exit();mode.dispose();
});

test('Escape or disposal during a pending request cannot reopen fullscreen',async()=>{
  for(const dispose of [false,true]){
    const {element,doc,mode}=fixture();let resolve;
    element.requestFullscreen=()=>new Promise(r=>{resolve=()=>{doc.fullscreenElement=element;r();};});
    const pending=mode.toggle();if(dispose)mode.dispose();else await mode.exit();
    resolve();await pending;assert.equal(doc.fullscreenElement,null);assert.equal(mode.active(),false);assert.equal(doc.body.classList.contains('tv-fullscreen'),false);mode.dispose();
  }
});

test('another fullscreen surface is never closed by player exit',async()=>{
  const {doc,mode}=fixture();const other={};doc.fullscreenElement=other;
  await mode.exit();assert.equal(doc.fullscreenElement,other);mode.dispose();assert.equal(doc.fullscreenElement,other);
});
