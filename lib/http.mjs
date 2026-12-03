import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {randomBytes,timingSafeEqual} from 'node:crypto';

export class HttpError extends Error {
  constructor(status,message,code='REQUEST_ERROR'){super(message);this.status=status;this.code=code;}
}
export function etagMatches(header,etag){
  if(typeof header!=='string'||!header)return false;
  const weak=v=>v.trim().replace(/^W\//,'');
  return header.trim()==='*'||header.split(',').some(v=>weak(v)===weak(etag));
}
export function jsonEtag(req,res,value,etag,extra={}){
  const headers={'Cache-Control':'no-cache','ETag':etag,'Vary':'Accept-Encoding',...extra};
  if(etagMatches(req.headers['if-none-match'],etag)){res.writeHead(304,headers);return res.end();}
  return json(req,res,value,200,headers);
}
export function json(req,res,value,status=200,extra={}){
  const body=Buffer.from(JSON.stringify(value));
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...(req.method==='HEAD'?{}:{'Content-Length':body.length}),...extra});
  res.end(req.method==='HEAD'?undefined:body);
}
export function parseRange(header,size){
  if(header===undefined)return null;
  const match=/^bytes=(\d*)-(\d*)$/.exec(header);
  if(!match||(!match[1]&&!match[2])||!Number.isSafeInteger(size)||size<=0)throw new HttpError(416,'Недопустимый диапазон.');
  const first=match[1]?Number(match[1]):null,last=match[2]?Number(match[2]):null;
  if((first!==null&&!Number.isSafeInteger(first))||(last!==null&&!Number.isSafeInteger(last))||(first===null&&last===0))throw new HttpError(416,'Недопустимый диапазон.');
  const start=first===null?Math.max(0,size-last):first,end=first===null?size-1:Math.min(last??size-1,size-1);
  if(start<0||start>=size||end<start)throw new HttpError(416,'Недопустимый диапазон.');
  return {start,end};
}
export async function serveFile(req,res,file,type,{onDone,cacheControl='private, no-cache',vary=false}={}){
  let finish=()=>{};
  if(onDone){let done=false;finish=()=>{if(!done){done=true;onDone();}};res.once('close',finish);res.once('finish',finish);}
  try{
    const info=await stat(file);if(!info.isFile())throw new HttpError(404,'Файл недоступен.');
    const etag='"'+info.size.toString(16)+'-'+Math.trunc(info.mtimeMs).toString(16)+'"';
    const headers={'Content-Type':type,'Accept-Ranges':'bytes','Cache-Control':cacheControl,'ETag':etag,...(vary?{'Vary':'Accept-Encoding'}:{})};
    if(etagMatches(req.headers['if-none-match'],etag)){res.writeHead(304,headers);return res.end();}
    let range;
    try{range=parseRange(req.headers['if-range']&&req.headers['if-range']!==etag?undefined:req.headers.range,info.size);}
    catch(error){if(error.status===416){res.writeHead(416,{...headers,'Content-Range':`bytes */${info.size}`});return res.end();}throw error;}
    if(range){res.writeHead(206,{...headers,'Content-Length':range.end-range.start+1,'Content-Range':`bytes ${range.start}-${range.end}/${info.size}`});}
    else res.writeHead(200,{...headers,'Content-Length':info.size});
    if(req.method==='HEAD')return res.end();
    const stream=createReadStream(file,range||{});
    stream.once('error',()=>res.destroy());res.once('close',()=>stream.destroy());stream.pipe(res);
  }catch(error){finish();throw error;}
}
export async function readBody(req,limit=16384){
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))throw new HttpError(415,'Ожидается JSON.');
  if(Number(req.headers['content-length'])>limit)throw new HttpError(413,'Запрос слишком большой.');
  const chunks=[];let size=0;
  try{for await(const chunk of req){size+=chunk.length;if(size>limit)throw new HttpError(413,'Запрос слишком большой.');chunks.push(chunk);}}
  catch(error){if(error instanceof HttpError)throw error;throw new HttpError(400,'Соединение прервано до конца запроса.');}
  let value;try{value=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new HttpError(400,'Некорректный JSON.');}
  if(!value||Array.isArray(value)||typeof value!=='object')throw new HttpError(400,'Ожидается объект JSON.');
  return value;
}
export function makeAccess(port,{now=Date.now}={}){
  const origins=new Set([`http://127.0.0.1:${port}`,`http://localhost:${port}`]);
  const hosts=new Set([`127.0.0.1:${port}`,`localhost:${port}`]);
  const sessions=new Map();const ttl=8*60*60*1000;
  function checkHost(req){
    if(!hosts.has(req.headers.host))throw new HttpError(403,'Канал доступен только через локальный адрес.');
    const origin=req.headers.origin;
    if(origin&&!origins.has(origin))throw new HttpError(403,'Запрос с другого сайта отклонён.');
    if(req.url.startsWith('/api/')&&['cross-site','same-site'].includes(req.headers['sec-fetch-site']))throw new HttpError(403,'Запрос с другого сайта отклонён.');
  }
  function issue(req,res){
    for(const [id,s] of sessions)if(s.expires<=now())sessions.delete(id);
    const cookie=(req.headers.cookie||'').match(/(?:^|;\s*)neon_session=([a-f0-9]{48})(?:;|$)/)?.[1];
    let id=cookie,s=id&&sessions.get(id);
    if(!s||s.expires<=now()){
      if(sessions.size>=32)throw new HttpError(429,'Открыто слишком много сеансов пульта. Закрой лишние окна и попробуй позже.');
      id=randomBytes(24).toString('hex');s={token:randomBytes(32).toString('hex'),expires:now()+ttl};sessions.set(id,s);
    }
    res.setHeader('Set-Cookie',`neon_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ttl/1000}`);
    return {csrfToken:s.token,expiresAt:s.expires};
  }
  function authorize(req){
    const id=(req.headers.cookie||'').match(/(?:^|;\s*)neon_session=([a-f0-9]{48})(?:;|$)/)?.[1];
    const s=id&&sessions.get(id),token=req.headers['x-neon-token'];
    if(!s||s.expires<=now()||typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)||!timingSafeEqual(Buffer.from(token),Buffer.from(s.token)))throw new HttpError(403,'Обнови страницу пульта и повтори действие.','SESSION_EXPIRED');
  }
  return {checkHost,issue,authorize};
}
export function securityHeaders(res){
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Cross-Origin-Resource-Policy','same-origin');res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
}
