import path from 'node:path';
import {stat,readFile} from 'node:fs/promises';
import {promisify} from 'node:util';
import zlib from 'node:zlib';
import {HttpError,etagMatches,serveFile} from './http.mjs';

const gzip=promisify(zlib.gzip),brotli=promisify(zlib.brotliCompress);
const html='text/html; charset=utf-8',js='text/javascript; charset=utf-8',css='text/css; charset=utf-8';
export const ASSETS={
  '/':['index.html',html],'/home.js':['home.js',js],'/player.js':['player.js',js],'/view-scope.js':['view-scope.js',js],'/editorial-catalogue.js':['editorial-catalogue.js',js],
  '/playback-state.js':['playback-state.js',js],'/style.css':['style.css',css],'/home.css':['home.css',css],'/player.css':['player.css',css],
  '/favicon.svg':['favicon.svg','image/svg+xml'],
  '/control':['control.html',html],'/control.js':['control.js',js],'/control.css':['control.css',css],'/control-films.css':['control-films.css',css],
  '/remote':['remote.html',html],'/remote.js':['remote.js',js],'/remote.css':['remote.css',css],
  '/about':['portal.html',html],'/news':['portal.html',html],'/programme':['programme.html',html],'/programme.js':['programme.js',js],
  '/airing-link.js':['airing-link.js',js],'/favourites.js':['favourites.js',js],'/titles.js':['titles.js',js],'/programme.css':['programme.css',css],
  '/cinema':['cinema.html',html],'/cinema.js':['cinema.js',js],'/cinema.css':['cinema.css',css],
  '/collection':['collection.html',html],'/collection.js':['collection.js',js],'/collection.css':['collection.css',css],
  '/festive.css':['festive.css',css],'/festive.js':['festive.js',js],'/portal.css':['portal.css',css],'/portal.js':['portal.js',js],'/editorial.js':['editorial.js',js],
  '/portal-features.js':['portal-features.js',js],'/teletext':['teletext.html',html],'/teletext.js':['teletext.js',js],'/today':['today.html',html],'/today.js':['today.js',js],'/today.css':['today.css',css],
  '/stats':['stats.html',html],'/stats.js':['stats.js',js],'/stats.css':['stats.css',css],'/archive':['archive.html',html],'/archive.js':['archive.js',js],'/archive.css':['archive.css',css],
  '/show.js':['show.js',js],'/show-data.js':['show-data.js',js],'/show.css':['show.css',css],'/not-found.html':['not-found.html',html],
};
export const IMMUTABLE='public, max-age=31536000, immutable';
const COMPRESSIBLE=/^(?:text\/|image\/svg\+xml|application\/(?:json|javascript))/;
const MIN_COMPRESS=256,MAX_COMPRESS=4*1024*1024;
const cache=new Map(); // `${file}|${etag}` -> Buffer; bounded, oldest evicted first.
const CACHE_LIMIT=96;

export function pickEncoding(header){
  if(typeof header!=='string')return null;
  const accepted=new Map();
  for(const part of header.split(',')){
    const [name,...params]=part.trim().toLowerCase().split(';');
    const q=params.map(p=>/^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find(Boolean);
    accepted.set(name,q===undefined?1:Number(q));
  }
  const ok=name=>(accepted.get(name)??accepted.get('*')??0)>0;
  return ok('br')?'br':ok('gzip')?'gzip':null;
}

/** Serves a file from public/. Assets revalidate with ETags by default; callers may mark versioned files immutable. */
export async function serveAsset(req,res,file,type,{immutable=false}={}){
  const cacheControl=immutable?IMMUTABLE:'no-cache';
  if(!COMPRESSIBLE.test(type))return serveFile(req,res,file,type,{cacheControl});
  const info=await stat(file);
  if(!info.isFile())throw new HttpError(404,'Файл недоступен.');
  const encoding=info.size>=MIN_COMPRESS&&info.size<=MAX_COMPRESS?pickEncoding(req.headers['accept-encoding']):null;
  if(!encoding)return serveFile(req,res,file,type,{cacheControl,vary:true});
  const etag=`"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}-${encoding}"`;
  const headers={'Content-Type':type,'Cache-Control':cacheControl,'ETag':etag,'Content-Encoding':encoding,'Vary':'Accept-Encoding'};
  if(etagMatches(req.headers['if-none-match'],etag)){res.writeHead(304,headers);return res.end();}
  const key=`${file}|${etag}`;
  let body=cache.get(key);
  if(!body){
    const source=await readFile(file);
    body=encoding==='br'?await brotli(source,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:5,[zlib.constants.BROTLI_PARAM_SIZE_HINT]:source.length}}):await gzip(source,{level:6});
    cache.set(key,body);
    while(cache.size>CACHE_LIMIT)cache.delete(cache.keys().next().value);
  }
  res.writeHead(200,{...headers,'Content-Length':body.length});
  res.end(req.method==='HEAD'?undefined:body);
}

export async function serveNotFound(req,res,root){
  const body=await readFile(path.join(root,'public','not-found.html'));
  res.writeHead(404,{'Content-Type':html,'Cache-Control':'no-store','Content-Length':body.length});
  res.end(req.method==='HEAD'?undefined:body);
}
