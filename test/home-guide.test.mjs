import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearPersonalPlaceholders,
  hasPersonalRender,
  isPersonalProgrammeFresh,
  selectFavouriteAirings,
  selectFeaturedAiring,
} from '../public/home.js';

const episode=(id,showId,start,end=start+60_000)=>({id,showId,start,end});

test('featured airing disappears at its end and falls through to a future showing',()=>{
  const first={...episode('evening','happy-together',100,200),blockId:'sitcom-evening'};
  const next=episode('next','happy-together',300,400);
  assert.equal(selectFeaturedAiring([first,next],199),first);
  assert.equal(selectFeaturedAiring([first,next],200),next);
  assert.equal(selectFeaturedAiring([first,next],400),undefined);
});

test('personal picks are the first three favourite airings in chronological order',()=>{
  const now=1_000_000;
  const episodes=[
    episode('late','show-a',now+3_000_000),
    episode('first','show-a',now+60_000),
    episode('second','show-a',now+120_000),
    episode('current','show-b',now-30_000,now+30_000),
    episode('outside','show-a',now+86_500_000),
    episode('ended','show-b',now-120_000,now-1),
  ];

  assert.deepEqual(
    selectFavouriteAirings(episodes,new Set(['show-a','show-b']),now,now+86_400_000).map(item=>item.id),
    ['current','first','second'],
  );
});

test('transition from loading or an empty message removes placeholders before cards render',()=>{
  const host={children:[],dataset:{}};
  const child=className=>({className,remove(){host.children=host.children.filter(item=>item!==this);}});
  const loading=child('home-loading');
  const empty=child('home-personal-empty');
  const existing=child('home-tonight-card');
  host.children=[loading,existing,empty];
  clearPersonalPlaceholders(host);

  assert.deepEqual(host.children,[existing]);
});

test('a successful personal render survives refresh errors and expires from cache',()=>{
  const host={dataset:{rendered:'true'}};
  assert.equal(hasPersonalRender(host),true);
  assert.equal(hasPersonalRender({dataset:{}}),false);
  assert.equal(isPersonalProgrammeFresh(10_000,24_999),true);
  assert.equal(isPersonalProgrammeFresh(10_000,25_001),false);
  assert.equal(isPersonalProgrammeFresh(10_000,9_999),false);
});
