import multer from 'multer';
import rateLimit from 'express-rate-limit';
import {randomUUID} from 'node:crypto';
import {PutObjectCommand} from '@aws-sdk/client-s3';
import {isMp3} from './music.js';

const themes=['christmas','newyear','valentine','mother','father','women','spring','anniversary','custom'];
const flags=['enabled','motion','decor_enabled','decor_candy','decor_garland','decor_lights','decor_background','music_loop'];
const slots=['hero','portrait','square','background','top','side','music'];
export const seasonSelect="SELECT p.*,p.start_date::text AS start_date,p.end_date::text AS end_date,EXISTS(SELECT 1 FROM effective_season e WHERE e.id=p.id) AS active FROM all_seasonal_profiles p WHERE p.id=COALESCE((SELECT id FROM effective_season),1)";
export function seasonView(r,imageUrl){
 return {id:r.id,name:r.name,theme:r.theme,palette:r.palette,priority:r.priority,archived:r.archived,kicker:r.kicker,enabled:r.enabled,active:r.active,start_date:r.start_date,end_date:r.end_date,title:r.title,subtitle:r.subtitle,motion:r.motion,revision:new Date(r.updated_at).toISOString(),hero:imageUrl(r.hero_key),portrait:imageUrl(r.portrait_key),square:imageUrl(r.square_key),background:imageUrl(r.background_key),top:imageUrl(r.top_key),side:imageUrl(r.side_key),decor_enabled:r.decor_enabled,decor_level:r.decor_level,decor_candy:r.decor_candy,decor_garland:r.decor_garland,decor_lights:r.decor_lights,decor_background:r.decor_background,music_mode:r.music_mode,music_title:r.music_title,music_volume:r.music_volume,music_loop:r.music_loop};
}
export function registerSeasons({app,pool,auth,wrap,error,str,campaignDate,saveImage,removeImage,imageUrl,r2,env,oneUpload}){
 const profileView=r=>({...seasonView(r,imageUrl),music_url:imageUrl(r.music_key)});
 const select="SELECT p.*,p.start_date::text AS start_date,p.end_date::text AS end_date,EXISTS(SELECT 1 FROM effective_season e WHERE e.id=p.id) AS active FROM all_seasonal_profiles p";
 const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:8*1024*1024,files:7,fields:1,fieldSize:12000,parts:9}}).fields(slots.map(name=>({name,maxCount:1})));
 const parse=(req,res,next)=>upload(req,res,e=>e?next(error(400,'Carga inválida. Imágenes de hasta 5 MB y MP3 de hasta 8 MB.')):next());
 const validId=v=>/^[1-9]\d{0,8}$/.test(String(v));
 const table=id=>Number(id)===1?'seasonal_design':'seasonal_profiles';
 const read=async()=>{const [p,c]=await Promise.all([pool.query(select+' ORDER BY p.archived, p.start_date DESC, p.id DESC'),pool.query('SELECT * FROM seasonal_control WHERE id=1')]);return {profiles:p.rows.map(profileView),control:{mode:c.rows[0].mode,profile_id:c.rows[0].profile_id,revision:new Date(c.rows[0].updated_at).toISOString()}};};
 app.get('/api/admin/seasons',auth,wrap(async(req,res)=>res.json(await read())));
 app.get('/api/admin/seasons/history',auth,wrap(async(req,res)=>{const {rows}=await pool.query("SELECT id,resource,action,record_id,label,created_at FROM admin_audit WHERE resource IN ('seasonal_design','seasonal_profiles','seasonal_control') ORDER BY id DESC LIMIT 100");res.json(rows);}));
 app.put('/api/admin/seasons/control',auth,wrap(async(req,res)=>{
  const b=req.body||{};if(!['auto','manual','off'].includes(b.mode)||!Number.isFinite(Date.parse(b.revision)))throw error(400,'Modo inválido.');
  const client=await pool.connect();try{await client.query('BEGIN');
   await client.query("SELECT pg_advisory_xact_lock(hashtext('andrea-seasons'))");
   if(b.mode==='manual'&&(!validId(b.profile_id)||!(await client.query('SELECT 1 FROM all_seasonal_profiles WHERE id=$1 AND NOT archived',[b.profile_id])).rowCount))throw error(400,'Selecciona una temporada disponible.');
   const q=await client.query("UPDATE seasonal_control SET mode=$1,profile_id=$2,updated_at=now() WHERE id=1 AND date_trunc('milliseconds',updated_at)=$3::timestamptz RETURNING id",[b.mode,b.mode==='manual'?b.profile_id:null,b.revision]);
   if(!q.rowCount)throw error(409,'La configuración cambió. Recarga.');
   await client.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('seasonal_control',$1,$2,'Modo de temporadas')",[b.mode,String(b.profile_id||'')]);await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  res.json(await read());
 }));
 const save=wrap(async(req,res)=>{
  const id=req.params.id;if(id&&!validId(id))throw error(400,'ID inválido.');
  let b;try{b=JSON.parse(req.body.data);}catch{throw error(400,'Datos inválidos.');}
  if(!b||flags.some(k=>typeof b[k]!=='boolean')||!themes.includes(b.theme)||!['subtle','balanced','festive'].includes(b.decor_level)||!['off','inherit','custom'].includes(b.music_mode)||!Number.isInteger(b.priority)||b.priority<0||b.priority>100||!Number.isInteger(b.music_volume)||b.music_volume<0||b.music_volume>50)throw error(400,'Configuración inválida.');
  const palette={};for(const k of ['accent','text','background','light']){if(!/^#[0-9a-f]{6}$/i.test(b.palette?.[k]||''))throw error(400,'Color inválido.');palette[k]=b.palette[k];}
  const start=campaignDate(b.start_date,true),end=campaignDate(b.end_date,true);if(end<start)throw error(400,'Revisa las fechas.');
  const name=str(b.name,100,true),title=str(b.title,100,true),subtitle=str(b.subtitle,240),kicker=str(b.kicker,80),musicTitle=str(b.music_title,100,true);
  const remove=Array.isArray(b.remove)?b.remove:[];if(remove.some(k=>!slots.includes(k)))throw error(400,'Archivos inválidos.');
  const keys={},created=[];let client,committed=false;
  try{
   for(const k of slots){const f=req.files?.[k]?.[0];if(!f)continue;
    if(k==='music'){if(!b.rights||!isMp3(f.buffer))throw error(400,'MP3 inválido o sin autorización.');if(!r2)throw error(503,'Almacenamiento no configurado.');const key='music/'+randomUUID()+'.mp3';await r2.send(new PutObjectCommand({Bucket:env.R2_BUCKET,Key:key,Body:f.buffer,ContentType:'audio/mpeg',CacheControl:'public, max-age=3600'}));keys[k]=key;}
    else{if(f.size>5*1024*1024)throw error(400,'Cada imagen debe pesar hasta 5 MB.');keys[k]=await saveImage(f);}
    created.push(keys[k]);
   }
   client=await pool.connect();await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(hashtext('andrea-seasons'))");
   let old={};if(id){old=(await client.query('SELECT * FROM '+table(id)+' WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!old)throw error(404,'Temporada no encontrada.');if(new Date(old.updated_at).toISOString()!==b.revision)throw error(409,'La temporada cambió. Recarga.');}
   else if(b.copy_id){if(!validId(b.copy_id))throw error(400,'Plantilla inválida.');old=(await client.query('SELECT * FROM all_seasonal_profiles WHERE id=$1',[b.copy_id])).rows[0];if(!old)throw error(404,'Plantilla no encontrada.');}
   const media=Object.fromEntries(slots.map(k=>[k+'_key',keys[k]||(remove.includes(k)?null:old[k+'_key']||null)]));
   if(b.music_mode==='custom'&&!media.music_key)throw error(400,'Carga una canción propia o selecciona otro modo de música.');
   const values={name,theme:b.theme,palette:JSON.stringify(palette),priority:b.priority,kicker,title,subtitle,start_date:start,end_date:end,decor_level:b.decor_level,music_mode:b.music_mode,music_title:musicTitle,music_volume:b.music_volume,...Object.fromEntries(flags.map(k=>[k,b[k]])),...media};
   const cols=Object.keys(values),params=Object.values(values);
   let result;
   if(id){result=await client.query('UPDATE '+table(id)+' SET '+cols.map((k,i)=>k+'=$'+(i+1)).join(',')+',updated_at=now() WHERE id=$'+(params.length+1)+' RETURNING id',[...params,id]);}
   else{if(Number((await client.query('SELECT count(*) FROM seasonal_profiles')).rows[0].count)>=100)throw error(400,'Límite de 100 temporadas.');result=await client.query('INSERT INTO seasonal_profiles('+cols.join(',')+') VALUES('+cols.map((_,i)=>'$'+(i+1)).join(',')+') RETURNING id',params);}
   await client.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('seasonal_profiles',$1,$2,$3)",[id?'update':b.copy_id?'duplicate':'create',String(result.rows[0].id),name]);
   await client.query('COMMIT');committed=true;
   res.json(await read());
  }catch(e){if(client&&!committed)await client.query('ROLLBACK').catch(()=>{});if(!committed)for(const k of created)await removeImage(k);throw e;}finally{client?.release();}
 });
 app.post('/api/admin/seasons',auth,rateLimit({windowMs:60000,limit:8}),oneUpload,parse,save);
 app.put('/api/admin/seasons/:id',auth,rateLimit({windowMs:60000,limit:8}),oneUpload,parse,save);
 app.put('/api/admin/seasons/:id/archive',auth,wrap(async(req,res)=>{
  const id=req.params.id,b=req.body||{};if(!validId(id)||typeof b.archived!=='boolean'||!Number.isFinite(Date.parse(b.revision)))throw error(400,'Estado inválido.');
  const client=await pool.connect();try{await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(hashtext('andrea-seasons'))");
   const q=await client.query("UPDATE "+table(id)+" SET archived=$1,updated_at=now() WHERE id=$2 AND date_trunc('milliseconds',updated_at)=$3::timestamptz RETURNING id",[b.archived,id,b.revision]);if(!q.rowCount)throw error(409,'La temporada cambió. Recarga.');
   if(b.archived)await client.query("UPDATE seasonal_control SET mode='auto',profile_id=NULL,updated_at=now() WHERE mode='manual' AND profile_id=$1",[id]);
   await client.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('seasonal_profiles',$1,$2,'Temporada')",[b.archived?'archive':'restore',id]);await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}res.json(await read());
 }));
}
