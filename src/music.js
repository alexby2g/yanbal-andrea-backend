import multer from 'multer';
import rateLimit from 'express-rate-limit';
import {randomUUID} from 'node:crypto';
import {PutObjectCommand} from '@aws-sdk/client-s3';

export function isMp3(buf){
 if(!Buffer.isBuffer(buf)||buf.length<100)return false;
 let pos=0;
 if(buf.toString('ascii',0,3)==='ID3'){
  if(buf.length<10||[...buf.subarray(6,10)].some(n=>n&128))return false;
  pos=10+((buf[6]<<21)|(buf[7]<<14)|(buf[8]<<7)|buf[9])+((buf[5]&16)&&buf[3]===4?10:0);
 }
 for(let i=pos;i<Math.min(pos+2048,buf.length-4);i++){
  const a=buf[i+1],b=buf[i+2];
  if(buf[i]===255&&(a&224)===224&&(a&24)!==8&&(a&6)===2&&(b&240)!==0&&(b&240)!==240&&(b&12)!==12)return true;
 }
 return false;
}
const globalMusicSelect="SELECT m.*, (m.enabled AND m.audio_key IS NOT NULL AND (NOT m.seasonal_only OR EXISTS (SELECT 1 FROM effective_season WHERE music_mode='inherit'))) AS active FROM ambient_music m WHERE m.id=1";
export const musicSelect="SELECT m.id,CASE WHEN e.music_mode='custom' THEN true WHEN e.music_mode='off' THEN false ELSE m.enabled END AS enabled,m.seasonal_only,CASE WHEN e.music_mode='custom' THEN e.music_title ELSE m.title END AS title,CASE WHEN e.music_mode='custom' THEN e.music_key ELSE m.audio_key END AS audio_key,CASE WHEN e.music_mode='custom' THEN e.music_volume ELSE m.volume END AS volume,CASE WHEN e.music_mode='custom' THEN e.music_loop ELSE m.loop END AS loop,m.updated_at,CASE WHEN e.music_mode='custom' THEN e.music_key IS NOT NULL WHEN e.music_mode='off' THEN false ELSE m.enabled AND m.audio_key IS NOT NULL AND (NOT m.seasonal_only OR e.id IS NOT NULL) END AS active FROM ambient_music m LEFT JOIN effective_season e ON true WHERE m.id=1";
export function musicView(r,imageUrl,secure=false){return ({enabled:r.enabled,active:r.active,seasonal_only:r.seasonal_only,title:r.title,volume:r.volume,loop:r.loop,audio_url:(secure||r.active)?imageUrl(r.audio_key):null,revision:new Date(r.updated_at).toISOString()});}

export function registerMusic({app,pool,auth,wrap,error,str,r2,env,imageUrl,removeImage,oneUpload}){
 const select=musicSelect;
 const view=(r,secure=false)=>musicView(r,imageUrl,secure);
 const read=async(secure=false)=> (await pool.query(secure?globalMusicSelect:select)).rows[0];
 const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:8*1024*1024,files:1,fields:1,fieldSize:2000,parts:3}}).single('audio');
 const parse=(req,res,next)=>upload(req,res,e=>e?next(error(400,'Selecciona un MP3 de hasta 8 MB.')):next());
 app.get('/api/music',wrap(async(req,res)=>{res.set('Cache-Control','no-store');res.json(view(await read()));}));
 app.get('/api/admin/music',auth,wrap(async(req,res)=>res.json(view(await read(true),true))));
 app.put('/api/admin/music',auth,rateLimit({windowMs:60000,limit:8}),oneUpload,parse,wrap(async(req,res)=>{
  let b;try{b=JSON.parse(req.body.data);}catch{throw error(400,'Configuración inválida.');}
  if(!b||typeof b.enabled!=='boolean'||typeof b.seasonal_only!=='boolean'||typeof b.loop!=='boolean'||!Number.isInteger(b.volume)||b.volume<0||b.volume>50||!['keep','remove','replace'].includes(b.action))throw error(400,'Configuración de música inválida.');
  const title=str(b.title,100,true),revision=str(b.revision,60,true);
  if(!Number.isFinite(Date.parse(revision)))throw error(400,'Revisión inválida.');
  if((b.action==='replace')!==!!req.file)throw error(400,'Selecciona un archivo o conserva el existente.');
  let key=null,client=null,committed=false;
  try{
   if(req.file){
    if(b.rights!==true)throw error(400,'Confirma que tienes autorización para publicar la música.');
    if(!isMp3(req.file.buffer))throw error(400,'El archivo no parece ser un MP3 válido.');
    if(!r2)throw error(503,'Almacenamiento de audio no configurado.');
    key='music/'+randomUUID()+'.mp3';
    await r2.send(new PutObjectCommand({Bucket:env.R2_BUCKET,Key:key,Body:req.file.buffer,ContentType:'audio/mpeg',CacheControl:'public, max-age=3600'}));
   }
   client=await pool.connect();await client.query('BEGIN');
   const old=(await client.query('SELECT * FROM ambient_music WHERE id=1 FOR UPDATE')).rows[0];
   if(new Date(old.updated_at).toISOString()!==revision)throw error(409,'La configuración cambió. Recarga antes de guardar.');
   const audio=b.action==='replace'?key:b.action==='remove'?null:old.audio_key;
   if(b.enabled&&!audio)throw error(400,'Carga una canción antes de activar la música.');
   await client.query('UPDATE ambient_music SET enabled=$1,seasonal_only=$2,title=$3,audio_key=$4,volume=$5,loop=$6,updated_at=now() WHERE id=1',[b.enabled,b.seasonal_only,title,audio,b.volume,b.loop]);
   await client.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('ambient_music','update','1','Configuración musical')");await client.query('COMMIT');committed=true;
  }catch(e){if(client)await client.query('ROLLBACK').catch(()=>{});if(key&&!committed)await removeImage(key);throw e;}finally{client?.release();}
  res.json(view(await read(true),true));
 }));
}
