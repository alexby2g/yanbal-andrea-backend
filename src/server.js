import {registerSamples,sampleSummarySelect} from './consultant-samples.js';
import 'dotenv/config';
import { registerMusic, musicSelect, musicView } from './music.js';
import {registerSeasons,seasonSelect,seasonView as renderSeason} from './seasons.js';
import {registerAssistant,assistantSelect,assistantView} from './assistant.js';
import {registerPerfumeFinder,perfumeSettingsSelect,perfumeProfilesSelect,perfumeSettingsView} from './perfume-finder.js';
import {registerGifts,giftSettingsSelect,giftCollectionsSelect,giftSettingsView,giftCollectionView} from './gifts.js';
import { registerTestimonials } from './testimonials.js';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import {createAccountSecurity} from './account-security.js';
import pg from 'pg';
import { S3Client, PutObjectCommand, DeleteObjectCommand, CopyObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
const env=process.env;
for(const name of ['DATABASE_URL','JWT_SECRET','ADMIN_EMAIL','ADMIN_PASSWORD','FRONTEND_ORIGINS']) if(!env[name]) throw Error(`Falta ${name}`);
if(env.JWT_SECRET.length<32 || env.ADMIN_PASSWORD.length<12) throw Error('JWT_SECRET mínimo 32 caracteres y ADMIN_PASSWORD mínimo 12.');
const pool=new pg.Pool({connectionString:env.DATABASE_URL,max:5,connectionTimeoutMillis:10000});
const r2Ready=['R2_ACCOUNT_ID','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','R2_BUCKET','R2_PUBLIC_URL'].every(k=>env[k]);
const r2=r2Ready?new S3Client({region:'auto',endpoint:`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,credentials:{accessKeyId:env.R2_ACCESS_KEY_ID,secretAccessKey:env.R2_SECRET_ACCESS_KEY}}):null;
const app=express(); app.disable('x-powered-by'); if(env.RENDER) app.set('trust proxy',1);
app.use(helmet());
const allowed=[...new Set([...env.FRONTEND_ORIGINS.split(',').map(x=>x.trim().replace(/\/$/,'')), 'https://yanbal-andrea.vercel.app', 'https://yambalcontigo.vercel.app'])];
app.use(cors({origin:(origin,cb)=>cb(null,!origin||allowed.includes(origin)),methods:['GET','POST','PUT','DELETE','OPTIONS']}));
app.use(express.json({limit:'64kb'}));
const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const error=(status,message)=>Object.assign(new Error(message),{status});
function hash(password,salt=randomBytes(16).toString('hex')){return `${salt}:${scryptSync(password,salt,64).toString('hex')}`;}
function verify(password,stored){const [salt,value]=stored.split(':');const actual=Buffer.from(hash(password,salt).split(':')[1],'hex');const expected=Buffer.from(value,'hex');return actual.length===expected.length&&timingSafeEqual(actual,expected);}
const dummyHash=hash(randomBytes(32).toString('hex'));
const accountSecurity=createAccountSecurity({pool,env,verify,dummyHash,error});
const auth=accountSecurity.auth;
const MAX_IMAGES=8;
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:MAX_IMAGES,fields:16,fieldSize:12000,parts:25}}).fields([{name:'image',maxCount:1},{name:'images',maxCount:MAX_IMAGES}]);
function imageType(b){if(b.length>8&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return ['png','image/png'];if(b.length>3&&b[0]===255&&b[1]===216&&b[2]===255)return ['jpg','image/jpeg'];if(b.length>12&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')return ['webp','image/webp'];throw error(400,'Solo imágenes JPG, PNG y WebP válidas.');}
async function saveImage(file){if(!file)return null;if(!r2)throw error(503,'Configura Cloudflare R2 antes de subir imágenes.');const [ext,type]=imageType(file.buffer);const key=`catalog/${randomUUID()}.${ext}`;await r2.send(new PutObjectCommand({Bucket:env.R2_BUCKET,Key:key,Body:file.buffer,ContentType:type,CacheControl:'public, max-age=86400'}));return key;}
async function removeImage(key){if(key&&r2){try{await r2.send(new DeleteObjectCommand({Bucket:env.R2_BUCKET,Key:key}));}catch(e){console.error('No se pudo limpiar objeto R2',key,e.name);}}}
function galleryKeys(row){return row?.image_keys?.length?[...row.image_keys]:row?.image_key?[row.image_key]:[];}
function imageUrl(key){return key&&env.R2_PUBLIC_URL?env.R2_PUBLIC_URL.replace(/\/$/,'')+'/'+key:null;}
function publicPost(row){const {image_key,image_keys,price,old_price,video_key,campaign_id,visible_from,visible_until,effective_visible,campaign_name,deleted_at,...data}=row;const image_urls=galleryKeys(row).map(imageUrl).filter(Boolean);return {...data,price:null,old_price:null,image_url:image_urls[0]||null,image_urls,video_url:imageUrl(video_key)};}
function galleryPlan(req,previous){
 const old=galleryKeys(previous), legacy=req.files?.image||[], files=req.files?.images||[];
 if(legacy.length&&files.length)throw error(400,'Usa un solo formato de carga.');
 if(req.body.gallery_order===undefined){
  if(files.length)throw error(400,'Falta el orden de la galería.');
  const keep=bool(req.body.remove_image)||legacy.length?old.slice(1):old;
  return {files:legacy,order:[...(legacy.length?[{newIndex:0}]:[]),...keep.map(key=>({key}))]};
 }
 if(legacy.length)throw error(400,'Formato de galería inválido.');
 let list;try{list=JSON.parse(req.body.gallery_order);}catch{throw error(400,'Orden de galería inválido.');}
 if(!Array.isArray(list)||list.length>MAX_IMAGES)throw error(400,'Máximo 8 fotografías por publicación.');
 if(previous&&req.body.gallery_revision!==undefined&&req.body.gallery_revision!==new Date(previous.updated_at).toISOString())throw error(409,'La publicación cambió. Actualiza la lista y vuelve a editar.');
 const urls=new Map(old.map(key=>[imageUrl(key),key])),usedOld=new Set(),usedNew=new Set();
 const order=list.map(item=>{
  if(!item||typeof item!=='object')throw error(400,'Imagen inválida.');
  if(typeof item.url==='string'&&urls.has(item.url)&&!usedOld.has(item.url)){usedOld.add(item.url);return {key:urls.get(item.url)};}
  if(typeof item.libraryKey==='string'&&item.libraryKey.length<=200)return {libraryKey:item.libraryKey};
  if(Number.isInteger(item.newIndex)&&item.newIndex>=0&&item.newIndex<files.length&&!usedNew.has(item.newIndex)){usedNew.add(item.newIndex);return {newIndex:item.newIndex};}
  throw error(400,'Imagen desconocida o repetida.');
 });
 if(usedNew.size!==files.length)throw error(400,'Hay fotografías sin asignar.');
 return {files,order};
}
async function saveGallery(plan,created){
 if(plan.order.length>MAX_IMAGES)throw error(400,'Máximo 8 fotografías por publicación.');
 for(const file of plan.files)imageType(file.buffer);
 for(const file of plan.files)created.push(await saveImage(file));
 const result=[];for(const item of plan.order){if(item.libraryKey){const key=await copyMedia(item.libraryKey,'image');created.push(key);result.push(key);}else result.push(item.key||created[item.newIndex]);}return result;
}
async function cleanupKeys(keys){for(const key of keys)await removeImage(key);}
function str(v,max,required=false){if(v===undefined||v===null)v='';if(typeof v!=='string')throw error(400,'Texto inválido.');v=v.trim();if(v.length>max||(required&&!v))throw error(400,`Campo de texto inválido (máximo ${max}).`);return v;}
function bool(v){return v===true||v==='true';}
function postData(b){const kind=str(b.kind,20,true);if(!['product','promotion','news'].includes(kind))throw error(400,'Tipo inválido.');const price=null,old=null;return [kind,str(b.title,150,true),str(b.description,10000),str(b.category,80)||'Otros',price,old,bool(b.published),bool(b.featured)];}
function url(v){const s=str(v,1000);if(!s)return '';let u;try{u=new URL(s);}catch{throw error(400,'Enlace inválido.');}if(u.protocol!=='https:')throw error(400,'Utiliza enlaces HTTPS.');return u.href;}
function id(req){if(!/^\d{1,18}$/.test(req.params.id))throw error(400,'ID inválido.');return req.params.id;}
app.get('/api/health',wrap(async(req,res)=>{await pool.query('SELECT 1');res.set('Cache-Control','no-store').json({ok:true,version:'4.3.0',storage:r2Ready?'configured':'not configured',gallery_max:MAX_IMAGES,banners:true,media_library:true});}));
app.get('/api/settings',wrap(async(req,res)=>res.json((await pool.query('SELECT * FROM settings WHERE id=1')).rows[0])));
app.get('/api/posts',wrap(async(req,res)=>{res.set('Cache-Control','no-store');res.json((await pool.query('SELECT * FROM visible_posts ORDER BY featured DESC, created_at DESC LIMIT 500')).rows.map(publicPost));}));
accountSecurity.register(app,wrap);
app.get('/api/admin/posts',auth,wrap(async(req,res)=>{res.set('Cache-Control','no-store');res.json((await pool.query("SELECT p.*,p.visible_from::text AS visible_from,p.visible_until::text AS visible_until,c.name AS campaign_name,(v.id IS NOT NULL) AS effective_visible FROM posts p LEFT JOIN campaigns c ON c.id=p.campaign_id LEFT JOIN visible_posts v ON v.id=p.id WHERE p.deleted_at IS NULL ORDER BY p.updated_at DESC LIMIT 1000")).rows.map(p=>({...publicPost(p),campaign_id:p.campaign_id,visible_from:p.visible_from,visible_until:p.visible_until,campaign_name:p.campaign_name,effective_visible:p.effective_visible})));}));
app.post('/api/admin/posts',auth,upload,wrap(async(req,res)=>{
 const p=postData(req.body),created=[];let row;
 try{
  const keys=await saveGallery(galleryPlan(req,null),created);
  const video=await planVideo(req,null,created);
  row=(await pool.query('INSERT INTO posts(kind,title,description,category,price,old_price,published,featured,image_key,image_keys,video_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',[...p,keys[0]||null,keys,video])).rows[0];
 }catch(e){await cleanupKeys(created);throw e;}
 res.status(201).json(publicPost(row));
}));
app.put('/api/admin/posts/:id',auth,upload,wrap(async(req,res)=>{
 const postId=id(req),p=postData(req.body),created=[];let previous,row,client,keys,video;
 try{
  client=await pool.connect();await client.query('BEGIN');
  previous=(await client.query('SELECT * FROM posts WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[postId])).rows[0];
  if(!previous)throw error(404,'Publicación no encontrada.');
  keys=await saveGallery(galleryPlan(req,previous),created);
  video=await planVideo(req,previous,created,client);
  row=(await client.query('UPDATE posts SET kind=$1,title=$2,description=$3,category=$4,price=COALESCE($5::numeric,price),old_price=COALESCE($6::numeric,old_price),published=$7,featured=$8,image_key=$9,image_keys=$10,video_key=$11,updated_at=now() WHERE id=$12 RETURNING *',[...p,keys[0]||null,keys,video,postId])).rows[0];
  await client.query('COMMIT');
 }catch(e){if(client)await client.query('ROLLBACK').catch(()=>{});await cleanupKeys(created);throw e;}finally{client?.release();}
 await cleanupKeys(galleryKeys(previous).filter(key=>!keys.includes(key)));if(previous.video_key!==video)await removeImage(previous.video_key);res.json(publicPost(row));
}));
app.delete('/api/admin/posts/:id',auth,wrap(async(req,res)=>{
 const row=(await pool.query('UPDATE posts SET deleted_at=now(),updated_at=now() WHERE id=$1 AND deleted_at IS NULL RETURNING id',[id(req)])).rows[0];
 if(!row)throw error(404,'Publicación no encontrada.');
 res.status(204).end();
}));
app.put('/api/admin/settings',auth,wrap(async(req,res)=>{const b=req.body;const phone=str(b.whatsapp,20).replace(/\D/g,'');if(phone&&!/^\d{8,15}$/.test(phone))throw error(400,'WhatsApp inválido; incluye código de país.');const row=(await pool.query('UPDATE settings SET business_name=$1,whatsapp=$2,catalog_url=$3,intro=$4,instagram_url=$5 WHERE id=1 RETURNING *',[str(b.business_name,100,true),phone,url(b.catalog_url),str(b.intro,200,true),url(b.instagram_url)])).rows[0];res.json(row);}));

// Social profile management: public links only, never credentials or access tokens.
const socialDomains={facebook_url:['facebook.com','fb.com','fb.me'],instagram_url:['instagram.com'],tiktok_url:['tiktok.com']};
function socialProfileUrl(value,key){
 const clean=url(value);if(!clean)return '';
 const u=new URL(clean);if(u.username||u.password||u.port||!socialDomains[key].some(d=>u.hostname===d||u.hostname.endsWith('.'+d)))throw error(400,'Enlace de red social inválido.');
 return u.href;
}
app.put('/api/admin/social',auth,wrap(async(req,res)=>{
 const b=req.body||{};
 if(Object.keys(socialDomains).some(k=>typeof b[k]!=='string'))throw error(400,'Envía los tres enlaces; deja vacío el que no uses.');
 const values=Object.keys(socialDomains).map(k=>socialProfileUrl(b[k],k));
 const row=(await pool.query('UPDATE settings SET facebook_url=$1,instagram_url=$2,tiktok_url=$3 WHERE id=1 RETURNING *',values)).rows[0];
 res.set('Cache-Control','no-store').json(row);
}));
 
const bannerUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:12,fieldSize:5000,parts:14}}).single('image');
function publicBanner(row){
 const {image_key,bundled,asset_slot,...data}=row;
 return {...data,image_url:bundled?(asset_slot?'/brand/perfume-'+asset_slot+'.svg':'/brand/perfumes.webp'):imageUrl(image_key)};
}
function bannerLayout(v,fallback='tile'){const mode=v===undefined?fallback:str(v,10,true);if(!['wide','tile'].includes(mode))throw error(400,'Formato de imagen inválido.');return mode;}
async function bannerData(b){
 const placement=str(b.placement,15,true),target=str(b.target,20,true);
 if(!['home','catalog','both'].includes(placement))throw error(400,'Ubicación inválida.');
 if(!['none','catalog','promotions','memories','whatsapp','product','external'].includes(target))throw error(400,'Destino inválido.');
 let value='';
 if(target==='external')value=url(str(b.target_value,1000,true));
 if(target==='product'){
  value=str(b.target_value,18,true);
  if(!/^\d{1,18}$/.test(value))throw error(400,'Selecciona una publicación.');
  if(!(await pool.query("SELECT 1 FROM posts WHERE id=$1 AND kind IN ('product','promotion') AND published=true AND deleted_at IS NULL",[value])).rowCount)throw error(400,'Selecciona un producto o promoción publicados.');
 }
 return [str(b.alt_text,150,true),str(b.title,100),str(b.subtitle,240),str(b.button_text,45),placement,target,value,bool(b.active)];
}
app.get('/api/banners',wrap(async(req,res)=>res.json((await pool.query("SELECT * FROM banners WHERE active=true AND (target<>'product' OR EXISTS (SELECT 1 FROM visible_posts p WHERE p.id::text=banners.target_value)) ORDER BY sort_order,id LIMIT 40")).rows.map(publicBanner))));
app.get('/api/admin/banners',auth,wrap(async(req,res)=>res.json((await pool.query('SELECT * FROM banners ORDER BY sort_order,id')).rows.map(publicBanner))));
app.post('/api/admin/banners',auth,bannerUpload,wrap(async(req,res)=>{
 const values=await bannerData(req.body),layout=bannerLayout(req.body.layout);
 if(!req.file)throw error(400,'Selecciona una fotografía.');
 const key=await saveImage(req.file);let row,client;
 try{
  client=await pool.connect();await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(710242)');
  if(Number((await client.query('SELECT count(*) AS n FROM banners')).rows[0].n)>=30)throw error(400,'Máximo 30 imágenes de portada. Elimina alguna antes de añadir más.');
  row=(await client.query('INSERT INTO banners(alt_text,title,subtitle,button_text,placement,target,target_value,active,image_key,layout,sort_order) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,(SELECT COALESCE(max(sort_order),-1)+1 FROM banners)) RETURNING *',[...values,key,layout])).rows[0];
  await client.query('COMMIT');
 }catch(e){if(client)await client.query('ROLLBACK').catch(()=>{});await removeImage(key);throw e;}finally{client?.release();}
 res.status(201).json(publicBanner(row));
}));
const batchBannerUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:8,fields:1,fieldSize:24000,parts:10}}).array('images',8);
app.post('/api/admin/banners/batch',auth,batchBannerUpload,wrap(async(req,res)=>{
 let entries;try{entries=JSON.parse(req.body.entries);}catch{throw error(400,'Datos de las imágenes inválidos.');}
 const files=req.files||[];
 if(!Array.isArray(entries)||!files.length||files.length>8||entries.length!==files.length||entries.some(x=>!x||typeof x!=='object'||Array.isArray(x)))throw error(400,'Selecciona entre 1 y 8 fotografías con sus descripciones.');
 const values=await Promise.all(entries.map(async entry=>[...await bannerData(entry),bannerLayout(entry.layout)]));
 for(const f of files)imageType(f.buffer);
 const created=[];let client,rows=[];
 try{
  for(const file of files)created.push(await saveImage(file));
  client=await pool.connect();await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(710242)');
  if(Number((await client.query('SELECT count(*) AS n FROM banners')).rows[0].n)+files.length>30)throw error(400,'El total no puede superar 30 imágenes de portada.');
  let order=Number((await client.query('SELECT COALESCE(max(sort_order),-1) AS n FROM banners')).rows[0].n)+1;
  for(let i=0;i<files.length;i++){const [layout]=values[i].slice(-1);const row=(await client.query('INSERT INTO banners(alt_text,title,subtitle,button_text,placement,target,target_value,active,image_key,layout,sort_order) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',[...values[i].slice(0,-1),created[i],layout,order++])).rows[0];rows.push(row);}
  await client.query('COMMIT');
 }catch(e){if(client)await client.query('ROLLBACK').catch(()=>{});await cleanupKeys(created);throw e;}finally{client?.release();}
 res.status(201).json(rows.map(publicBanner));
}));
app.put('/api/admin/banners/order',auth,wrap(async(req,res)=>{
 const ids=req.body.ids;
 if(!Array.isArray(ids)||ids.length>30||ids.some(x=>typeof x!=='string'||!/^\d{1,18}$/.test(x))||new Set(ids).size!==ids.length)throw error(400,'Orden inválido.');
 const client=await pool.connect();
 try{
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(710242)');
  const current=(await client.query('SELECT id FROM banners ORDER BY id FOR UPDATE')).rows.map(x=>String(x.id));
  if(current.length!==ids.length||current.some(x=>!ids.includes(x)))throw error(409,'La lista cambió. Actualízala antes de ordenar.');
  await client.query('UPDATE banners b SET sort_order=u.n-1 FROM unnest($1::bigint[]) WITH ORDINALITY AS u(id,n) WHERE b.id=u.id',[ids]);
  const rows=(await client.query('SELECT * FROM banners ORDER BY sort_order,id')).rows;
  await client.query('COMMIT');res.json(rows.map(publicBanner));
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}));
app.put('/api/admin/banners/:id',auth,bannerUpload,wrap(async(req,res)=>{
 const bannerId=id(req),values=await bannerData(req.body),key=await saveImage(req.file);let previous,row,client;
 try{
  client=await pool.connect();await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(710242)');
  previous=(await client.query('SELECT * FROM banners WHERE id=$1 FOR UPDATE',[bannerId])).rows[0];
  if(!previous)throw error(404,'Imagen de portada no encontrada.');
  if(req.body.revision&&req.body.revision!==new Date(previous.updated_at).toISOString())throw error(409,'La imagen cambió. Actualiza la lista y vuelve a editar.');
  row=(await client.query('UPDATE banners SET alt_text=$1,title=$2,subtitle=$3,button_text=$4,placement=$5,target=$6,target_value=$7,active=$8,image_key=$9,bundled=$10,layout=$11,asset_slot=$12,updated_at=now() WHERE id=$13 RETURNING *',[...values,key||previous.image_key,key?false:previous.bundled,bannerLayout(req.body.layout,previous.layout),key?0:previous.asset_slot,bannerId])).rows[0];
  await client.query('COMMIT');
 }catch(e){if(client)await client.query('ROLLBACK').catch(()=>{});await removeImage(key);throw e;}finally{client?.release();}
 if(key&&previous.image_key!==key)await removeImage(previous.image_key);
 res.json(publicBanner(row));
}));
app.delete('/api/admin/banners/:id',auth,wrap(async(req,res)=>{
 const client=await pool.connect();let row;
 try{await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(710242)');row=(await client.query('DELETE FROM banners WHERE id=$1 RETURNING image_key',[id(req)])).rows[0];if(!row)throw error(404,'Imagen de portada no encontrada.');await client.query('COMMIT');}catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
 await removeImage(row.image_key);res.status(204).end();
}));

// Appearance settings are isolated from commercial settings and existing content.
const appearanceDefaults={"brand_suffix":"con Andrea","tagline":"BELLEZA · HISTORIAS · INSPIRACIÓN","welcome_kicker":"BIENVENIDOS A MI ESPACIO","welcome_description":"Soy Andrea. Este es un espacio para descubrir la belleza, compartir experiencias y celebrar cada logro de este camino junto a Yanbal.","catalog_button":"Descubrir el catálogo","memories_button":"Nuestra historia","catalog_title":"Haz de la belleza tu sello personal.","catalog_description":"Descubre aromas, texturas y pequeños detalles que hacen la diferencia.","memories_title":"Recuerdos, logros y momentos especiales.","memories_description":"Cada paso cuenta. Aquí celebramos las experiencias, reconocimientos, eventos y novedades que forman parte de nuestra historia.","contact_title":"Conversemos sobre belleza.","contact_description":"Consulta disponibilidad, precios y pedidos directamente con Andrea.","footer_text":"Espacio independiente de belleza y venta por catálogo.","accent":"#c64d32","dark":"#4a2c26","background":"#fdfaf6","hero_start":"#fff8ef","hero_end":"#f4dfce","show_benefits":true,"show_links":true,"show_products":true,"show_promotions":true,"show_memories":true,"show_contact":true,"autoplay":true,"motion":true};
const appearanceTextLimits={"brand_suffix":40,"tagline":100,"welcome_kicker":80,"welcome_description":600,"catalog_button":40,"memories_button":40,"catalog_title":160,"catalog_description":500,"memories_title":160,"memories_description":500,"contact_title":160,"contact_description":500,"footer_text":250};
const appearanceUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:4,fieldSize:16000,parts:6}}).single('logo');
function appearanceResponse(row,intro){
 return {...appearanceDefaults,...row.data,welcome_title:intro,logo_url:imageUrl(row.logo_key)||'/brand/yanbal.webp',custom_logo:!!row.logo_key,revision:new Date(row.updated_at).toISOString()};
}
function validateAppearance(raw){
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw error(400,'Personalización inválida.');
 const data={};
 for(const [k,max] of Object.entries(appearanceTextLimits))data[k]=str(raw[k],max,!['brand_suffix','tagline','welcome_kicker','footer_text'].includes(k));
 for(const k of ['accent','dark','background','hero_start','hero_end']){
  if(typeof raw[k]!=='string'||!/^#[0-9a-f]{6}$/i.test(raw[k]))throw error(400,'Color inválido.');data[k]=raw[k].toLowerCase();
 }
 for(const k of ['show_benefits','show_links','show_products','show_promotions','show_memories','show_contact','autoplay','motion']){
  if(typeof raw[k]!=='boolean')throw error(400,'Opción de personalización inválida.');data[k]=raw[k];
 }
 return data;
}
app.get('/api/appearance',wrap(async(req,res)=>{
 const row=(await pool.query('SELECT a.*,s.intro FROM site_appearance a JOIN settings s ON s.id=a.id WHERE a.id=1')).rows[0];
 res.set('Cache-Control','no-store').json(appearanceResponse(row,row.intro));
}));
app.put('/api/admin/appearance',auth,appearanceUpload,wrap(async(req,res)=>{
 let raw;try{raw=JSON.parse(req.body.data);}catch{throw error(400,'Datos de personalización inválidos.');}
 const data=validateAppearance(raw),intro=str(raw.welcome_title,200,true);
 const revision=str(req.body.revision,50,true),resetLogo=bool(req.body.reset_logo);
 if(resetLogo&&req.file)throw error(400,'Elige un solo cambio de logo.');
 const key=await saveImage(req.file);let previous,row,client;
 try{
  client=await pool.connect();await client.query('BEGIN');
  previous=(await client.query('SELECT * FROM site_appearance WHERE id=1 FOR UPDATE')).rows[0];
  if(new Date(previous.updated_at).toISOString()!==revision)throw error(409,'La personalización cambió. Recarga el módulo y vuelve a editar.');
  row=(await client.query('UPDATE site_appearance SET data=$1::jsonb,logo_key=$2,updated_at=now() WHERE id=1 RETURNING *',[JSON.stringify(data),resetLogo?null:key||previous.logo_key])).rows[0];
  await client.query('UPDATE settings SET intro=$1 WHERE id=1',[intro]);
  await client.query('COMMIT');
 }catch(e){if(client)await client.query('ROLLBACK').catch(()=>{});await removeImage(key);throw e;}finally{client?.release();}
 if(previous.logo_key&&previous.logo_key!==row.logo_key)await removeImage(previous.logo_key);
 res.json(appearanceResponse(row,intro));
}));
// Media library: existing assets are read-only; reuse creates independent copies.
const mediaUnion="SELECT object_key AS key,kind,title,bytes,created_at,true AS owned FROM media_assets UNION ALL SELECT k,'image',p.title,NULL,p.created_at,false FROM posts p CROSS JOIN LATERAL unnest(CASE WHEN cardinality(p.image_keys)>0 THEN p.image_keys ELSE ARRAY[p.image_key] END) k WHERE k IS NOT NULL UNION ALL SELECT video_key,'video',title,NULL,created_at,false FROM posts WHERE video_key IS NOT NULL UNION ALL SELECT image_key,'image',alt_text,NULL,created_at,false FROM banners WHERE image_key IS NOT NULL UNION ALL SELECT logo_key,'image','Logo',NULL,updated_at,false FROM site_appearance WHERE logo_key IS NOT NULL UNION ALL SELECT k,'image','Diseño de temporada',NULL,updated_at,false FROM seasonal_design CROSS JOIN LATERAL unnest(ARRAY[hero_key,portrait_key,square_key,background_key]) k WHERE k IS NOT NULL UNION ALL SELECT k,'image',name,NULL,updated_at,false FROM all_seasonal_profiles CROSS JOIN LATERAL unnest(ARRAY[hero_key,portrait_key,square_key,background_key,top_key,side_key]) k WHERE k IS NOT NULL UNION ALL SELECT cover_key,'image',title,NULL,updated_at,false FROM gift_collections WHERE cover_key IS NOT NULL";
function mediaResponse(row){return {...row,url:imageUrl(row.key)};}
async function copyMedia(key,kind,db=pool){
 if(!r2)throw error(503,'Almacenamiento no configurado.');
 if(typeof key!=='string'||! /^(catalog|library)\/[a-f0-9-]{36}\.(jpg|png|webp|mp4|webm)$/.test(key))throw error(400,'Archivo multimedia inválido.');
 const found=(await db.query('SELECT 1 FROM ('+mediaUnion+') m WHERE key=$1 AND kind=$2 LIMIT 1',[key,kind])).rowCount;
 if(!found)throw error(400,'El archivo ya no está disponible en la biblioteca.');
 const dest='catalog/'+randomUUID()+'.'+key.split('.').pop();
 await r2.send(new CopyObjectCommand({Bucket:env.R2_BUCKET,Key:dest,CopySource:'/'+env.R2_BUCKET+'/'+key}));
 return dest;
}
async function planVideo(req,previous,created,db=pool){
 const action=req.body.video_action;
 if(action===undefined||action==='keep')return previous?.video_key||null;
 if(action==='remove')return null;
 if(action!=='library')throw error(400,'Opción de video inválida.');
 const key=await copyMedia(req.body.video_library_key,'video',db);created.push(key);return key;
}
const MEDIA_MAX=25*1024*1024;
const libraryUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:MEDIA_MAX,files:1,fields:2,fieldSize:1000,parts:4}}).single('media');
let uploadingMedia=false;
function oneUpload(req,res,next){if(uploadingMedia)return res.status(429).json({error:'Ya hay una carga multimedia en curso.'});uploadingMedia=true;let done=false;const release=()=>{if(!done){done=true;uploadingMedia=false;}};res.once('finish',release);res.once('close',release);next();}
function mediaType(file){
 const b=file.buffer;
 if(file.mimetype==='video/mp4'&&b.length>12&&b.toString('ascii',4,8)==='ftyp')return ['mp4','video/mp4','video'];
 if(file.mimetype==='video/webm'&&b.length>8&&b.subarray(0,4).equals(Buffer.from([26,69,223,163]))&&b.subarray(0,4096).includes(Buffer.from('webm')))return ['webm','video/webm','video'];
 if(b.length>5*1024*1024)throw error(400,'Las imágenes deben pesar como máximo 5 MB.');
 const [ext,type]=imageType(b);return [ext,type,'image'];
}
app.get('/api/admin/media',auth,wrap(async(req,res)=>{
 const rows=(await pool.query('SELECT * FROM (SELECT DISTINCT ON (key) * FROM ('+mediaUnion+') u ORDER BY key,owned DESC,created_at DESC) m ORDER BY created_at DESC LIMIT 2000')).rows;
 res.json(rows.map(mediaResponse));
}));
app.post('/api/admin/media',auth,rateLimit({windowMs:60000,limit:20}),oneUpload,libraryUpload,wrap(async(req,res)=>{
 if(!req.file)throw error(400,'Selecciona una fotografía o un video.');
 if(!r2)throw error(503,'Almacenamiento no configurado.');
 const [ext,type,kind]=mediaType(req.file),title=str(req.body.title,150,true),key='library/'+randomUUID()+'.'+ext;
 await r2.send(new PutObjectCommand({Bucket:env.R2_BUCKET,Key:key,Body:req.file.buffer,ContentType:type,CacheControl:'public, max-age=86400'}));
 let row;try{row=(await pool.query('INSERT INTO media_assets(object_key,kind,title,bytes) VALUES($1,$2,$3,$4) RETURNING object_key AS key,kind,title,bytes,created_at,true AS owned',[key,kind,title,req.file.size])).rows[0];}catch(e){await removeImage(key);throw e;}
 res.status(201).json(mediaResponse(row));
}));
app.delete('/api/admin/media',auth,wrap(async(req,res)=>{
 const key=str(req.body.key,200,true);
 if((await pool.query('SELECT 1 FROM ('+mediaUnion+') m WHERE key=$1 AND NOT owned LIMIT 1',[key])).rowCount)throw error(409,'Este archivo tiene referencias activas o archivadas. No se puede eliminar.');
 const row=(await pool.query('DELETE FROM media_assets WHERE object_key=$1 RETURNING object_key',[key])).rows[0];
 if(!row)throw error(404,'Solo se pueden eliminar archivos propios de la biblioteca.');
 await removeImage(row.object_key);res.status(204).end();
}));

// First-party aggregate analytics: no visitor IDs, IP addresses, messages or contact data stored.
const analyticsKinds=new Set(['session_start','page_view','product_view','photo_view','favorite_add','whatsapp_click','whatsapp_product','video_play']);
const analyticsPages=new Set(['home','catalog','magazine','memories','product','other','reels','team','gifts']);
app.post('/api/analytics/events',rateLimit({windowMs:60000,limit:90,standardHeaders:true,legacyHeaders:false}),wrap(async(req,res)=>{
 if(!allowed.includes(req.get('origin')||''))throw error(403,'Origen no permitido.');
 if(req.get('sec-gpc')==='1'||req.get('dnt')==='1')return res.status(204).end();
 const events=req.body?.events;if(!Array.isArray(events)||events.length<1||events.length>24)throw error(400,'Lote de estadísticas inválido.');
 const rows=[];
 for(const e of events){
  if(!e||!analyticsKinds.has(e.kind)||!analyticsPages.has(e.page))throw error(400,'Evento inválido.');
  const product=['product_view','photo_view','favorite_add','whatsapp_product','video_play'].includes(e.kind);
  const post=product?String(e.post_id??''):'0';
  if(product&&!/^[1-9]\d{0,17}$/.test(post))throw error(400,'Producto inválido.');
  const photo=e.kind==='photo_view'?e.photo:0;
  if(!Number.isInteger(photo)||photo<0||photo>8||(e.kind==='photo_view'&&photo===0))throw error(400,'Foto inválida.');
  rows.push({kind:e.kind,page:e.page,post_id:post,photo});
 }
 await pool.query("WITH incoming AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(kind text,page text,post_id bigint,photo int)), valid AS (SELECT i.* FROM incoming i LEFT JOIN visible_posts p ON p.id=i.post_id WHERE (i.post_id=0 OR p.id IS NOT NULL) AND (i.kind<>'photo_view' OR i.photo<=CASE WHEN cardinality(p.image_keys)>0 THEN cardinality(p.image_keys) WHEN p.image_key IS NOT NULL THEN 1 ELSE 0 END) AND (i.kind<>'video_play' OR p.video_key IS NOT NULL)) INSERT INTO analytics_daily(day,kind,page,post_id,photo,total) SELECT (now() AT TIME ZONE 'America/La_Paz')::date,kind,page,post_id,photo,count(*) FROM valid GROUP BY kind,page,post_id,photo ON CONFLICT(day,kind,page,post_id,photo) DO UPDATE SET total=analytics_daily.total+EXCLUDED.total",[JSON.stringify(rows)]);
 res.status(204).end();
}));
app.get('/api/admin/analytics',auth,wrap(async(req,res)=>{
 const days=Number(req.query.days??30);if(![7,30,90].includes(days))throw error(400,'Periodo inválido.');
 const range="day BETWEEN (now() AT TIME ZONE 'America/La_Paz')::date-($1::int-1) AND (now() AT TIME ZONE 'America/La_Paz')::date";
 const q=await pool.query("WITH a AS (SELECT * FROM analytics_daily WHERE "+range+"), dates AS (SELECT generate_series((now() AT TIME ZONE 'America/La_Paz')::date-($1::int-1),(now() AT TIME ZONE 'America/La_Paz')::date,'1 day')::date AS day), daily AS (SELECT d.day,COALESCE(sum(a.total) FILTER(WHERE kind='page_view'),0) AS views,COALESCE(sum(a.total) FILTER(WHERE kind='session_start'),0) AS sessions,COALESCE(sum(a.total) FILTER(WHERE kind='whatsapp_click'),0) AS clicks FROM dates d LEFT JOIN a ON a.day=d.day GROUP BY d.day), top AS (SELECT a.post_id,p.title,p.category,sum(a.total) FILTER(WHERE a.kind='product_view') AS views,sum(a.total) FILTER(WHERE a.kind='whatsapp_product') AS inquiries,sum(a.total) FILTER(WHERE a.kind='favorite_add') AS favorites,sum(a.total) FILTER(WHERE a.kind='photo_view') AS photos FROM a JOIN posts p ON p.id=a.post_id AND p.kind<>'news' GROUP BY a.post_id,p.title,p.category ORDER BY COALESCE(sum(a.total) FILTER(WHERE a.kind='whatsapp_product'),0) DESC,COALESCE(sum(a.total) FILTER(WHERE a.kind='product_view'),0) DESC,a.post_id LIMIT 15), photos AS (SELECT a.post_id,p.title,a.photo,sum(a.total) AS views FROM a JOIN posts p ON p.id=a.post_id WHERE a.kind='photo_view' GROUP BY a.post_id,p.title,a.photo ORDER BY views DESC,a.post_id,a.photo LIMIT 12) SELECT (SELECT COALESCE(jsonb_object_agg(kind,n),'{}'::jsonb) FROM (SELECT kind,sum(total) AS n FROM a GROUP BY kind) t) AS totals,(SELECT COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.day),'[]'::jsonb) FROM daily d) AS daily,(SELECT COALESCE(jsonb_agg(to_jsonb(t)),'[]'::jsonb) FROM top t) AS products,(SELECT COALESCE(jsonb_agg(to_jsonb(p)),'[]'::jsonb) FROM photos p) AS photos,(SELECT COALESCE(jsonb_object_agg(page,n),'{}'::jsonb) FROM (SELECT page,sum(total) AS n FROM a WHERE kind='page_view' GROUP BY page) t) AS pages",[days]);
 res.set('Cache-Control','no-store').json({days,...q.rows[0]});
}));

// Campaign dates are inclusive in Bolivia. Visibility is evaluated on every public read.
function campaignDate(v,required=false){
 if(v===null||v===undefined||v===''){if(required)throw error(400,'Indica las fechas de la campaña.');return null;}
 if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||v<'2000-01-01'||v>'2100-12-31')throw error(400,'Fecha inválida.');
 const d=new Date(v+'T00:00:00Z');if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==v)throw error(400,'Fecha inválida.');return v;
}
function campaignData(b){
 const code=str(b.code,3,true).toUpperCase(),year=Number(b.year),name=str(b.name,120,true),start=campaignDate(b.start_date,true),end=campaignDate(b.end_date,true);
 if(!/^C(0[1-9]|1[0-3])$/.test(code)||!Number.isInteger(year)||year<2000||year>2100||end<start||typeof b.archived!=='boolean')throw error(400,'Revisa código, año, fechas y estado de la campaña.');
 return [code,year,name,start,end,b.archived];
}
const campaignProjection="c.id,c.code,c.year,c.name,c.start_date::text AS start_date,c.end_date::text AS end_date,c.archived,c.updated_at,CASE WHEN c.archived THEN 'archived' WHEN c.start_date>(now() AT TIME ZONE 'America/La_Paz')::date THEN 'scheduled' WHEN c.end_date<(now() AT TIME ZONE 'America/La_Paz')::date THEN 'expired' ELSE 'active' END AS status,(SELECT count(*)::int FROM posts p WHERE p.campaign_id=c.id AND p.deleted_at IS NULL) AS total_posts,(SELECT count(*)::int FROM visible_posts p WHERE p.campaign_id=c.id) AS visible_posts";
app.get('/api/admin/campaigns',auth,wrap(async(req,res)=>{
 res.set('Cache-Control','no-store');const rows=(await pool.query('SELECT '+campaignProjection+" FROM campaigns c ORDER BY c.start_date DESC,c.id DESC")).rows;
 res.json(rows);
}));
app.post('/api/admin/campaigns',auth,wrap(async(req,res)=>{
 const values=campaignData(req.body||{});try{const row=(await pool.query('INSERT INTO campaigns(code,year,name,start_date,end_date,archived) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',values)).rows[0];res.status(201).json(row);}catch(e){if(e.code==='23505')throw error(409,'Ya existe esa campaña para el año indicado.');throw e;}
}));
app.put('/api/admin/campaigns/assignments',auth,wrap(async(req,res)=>{
 const b=req.body||{},ids=b.ids,action=b.publish_action||'keep';
 if(!Array.isArray(ids)||!ids.length||ids.length>500||ids.some(x=>typeof x!=='string'||!/^[1-9]\d{0,17}$/.test(x))||new Set(ids).size!==ids.length||!['keep','enable','disable'].includes(action))throw error(400,'Selección inválida.');
 const campaign=b.campaign_id===null?null:typeof b.campaign_id==='string'&&/^[1-9]\d{0,17}$/.test(b.campaign_id)?b.campaign_id:undefined;
 if(campaign===undefined)throw error(400,'Selecciona una campaña o sin campaña.');
 const start=campaignDate(b.visible_from),end=campaignDate(b.visible_until);
 if(start&&end&&end<start)throw error(400,'La fecha final no puede ser anterior a la inicial.');
 const client=await pool.connect();try{
  await client.query('BEGIN');
  if(campaign&&! (await client.query('SELECT id FROM campaigns WHERE id=$1 FOR SHARE',[campaign])).rowCount)throw error(404,'Campaña no encontrada.');
  const existing=await client.query('SELECT id FROM posts WHERE id=ANY($1::bigint[]) AND deleted_at IS NULL FOR UPDATE',[ids]);if(existing.rowCount!==ids.length)throw error(409,'La selección cambió. Actualiza las publicaciones.');
  await client.query("UPDATE posts SET campaign_id=$2,visible_from=$3,visible_until=$4,published=CASE WHEN $5='enable' THEN true WHEN $5='disable' THEN false ELSE published END,updated_at=now() WHERE id=ANY($1::bigint[])",[ids,campaign,start,end,action]);
  await client.query('COMMIT');res.json({updated:ids.length});
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}));
app.put('/api/admin/campaigns/:id',auth,wrap(async(req,res)=>{
 const b=req.body||{},values=campaignData(b),revision=str(b.revision,60,true);if(!Number.isFinite(Date.parse(revision)))throw error(400,'Revisión inválida.');
 try{const row=(await pool.query('UPDATE campaigns SET code=$1,year=$2,name=$3,start_date=$4,end_date=$5,archived=$6,updated_at=now() WHERE id=$7 AND date_trunc(\'milliseconds\',updated_at)=$8::timestamptz RETURNING id',[...values,id(req),revision])).rows[0];if(!row)throw error(409,'La campaña cambió. Recarga el módulo antes de guardar.');res.json(row);}catch(e){if(e.code==='23505')throw error(409,'Ya existe esa campaña para el año indicado.');if(e.code==='22007')throw error(400,'Revisión inválida.');throw e;}
}));

// Recoverable publication trash. Restoration returns a draft to avoid accidental republishing.
app.get('/api/admin/trash',auth,wrap(async(req,res)=>{
 const rows=(await pool.query('SELECT * FROM posts WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC,id DESC LIMIT 1000')).rows;
 res.json(rows.map(p=>({...publicPost(p),deleted_at:p.deleted_at})));
}));
app.post('/api/admin/trash/:id/restore',auth,wrap(async(req,res)=>{
 const row=(await pool.query('UPDATE posts SET deleted_at=NULL,published=false,updated_at=now() WHERE id=$1 AND deleted_at IS NOT NULL RETURNING id',[id(req)])).rows[0];
 if(!row)throw error(404,'La publicación ya no está en la papelera.');res.json(row);
}));
app.put('/api/admin/security/password',auth,rateLimit({windowMs:15*60*1000,limit:5,standardHeaders:true,legacyHeaders:false}),wrap(async(req,res)=>{
 const current=req.body?.current_password,next=req.body?.new_password;if(typeof current!=='string'||!current.length||current.length>256)throw error(400,'Indica la contraseña actual.');
 if(typeof next!=='string'||next.length<12||next.length>128||next.trim()!==next||next===current)throw error(400,'Utiliza una contraseña diferente de 12 a 128 caracteres, sin espacios al principio o al final.');
 const client=await pool.connect();try{
  await client.query('BEGIN');
  const user=(await client.query('SELECT * FROM admins WHERE id=$1 FOR UPDATE',[req.admin.sub])).rows[0];
  if(!user||user.session_version!==(req.admin.ver??0)||!await accountSecurity.sessionValid(client,user,req.admin))throw error(401,'Inicia sesión nuevamente.');
  if(!verify(current,user.password_hash))throw error(400,'La contraseña actual no es correcta.');
   if(!await accountSecurity.factor(client,user,req.body?.code))throw error(400,'Código de verificación incorrecto, usado o vencido.');
  await client.query('UPDATE admins SET password_hash=$1,totp_pending=NULL,totp_pending_until=NULL WHERE id=$2',[hash(next),user.id]);
   await accountSecurity.revokeAll(client,user);
  await client.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('account','password_change',$1,'Contraseña actualizada; sesiones revocadas')",[String(user.id)]);
  await client.query('COMMIT');res.json({ok:true});
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}));
app.get('/api/admin/audit',auth,wrap(async(req,res)=>{
 const days=Number(req.query.days??30);if(![7,30,90].includes(days))throw error(400,'Periodo inválido.');
 const rows=(await pool.query("SELECT id,resource,action,record_id,label,created_at FROM admin_audit WHERE created_at>=now()-($1::int*interval '1 day') ORDER BY id DESC LIMIT 500",[days])).rows;
 res.json(rows);
}));
// Read-only verification of known media references. No upload or public backup objects.
app.get('/api/admin/security/media-check',auth,rateLimit({windowMs:60000,limit:6}),wrap(async(req,res)=>{
 if(!r2)throw error(503,'Almacenamiento no configurado.');
 const offset=Number(req.query.offset||0);if(!Number.isSafeInteger(offset)||offset<0||offset>100000)throw error(400,'Página inválida.');
 const refSql="SELECT DISTINCT key FROM ("+mediaUnion+" UNION ALL SELECT audio_key,'audio',title,NULL,updated_at,false FROM ambient_music UNION ALL SELECT music_key,'audio',name,NULL,updated_at,false FROM all_seasonal_profiles) m WHERE key IS NOT NULL";
 const {rows}=await pool.query('SELECT key,count(*) OVER()::int AS total FROM ('+refSql+') x ORDER BY key LIMIT 20 OFFSET $1',[offset]);
 const results=[];
 for(let i=0;i<rows.length;i+=4){const batch=await Promise.all(rows.slice(i,i+4).map(async({key})=>{
  try{const head=await r2.send(new HeadObjectCommand({Bucket:env.R2_BUCKET,Key:key}),{abortSignal:AbortSignal.timeout(8000)});return {key,status:'ok',bytes:head.ContentLength??null};}
  catch(e){const code=e?.$metadata?.httpStatusCode;return {key,status:code===404?'missing':'unknown'};}
 }));results.push(...batch);}
 res.json({offset,total:rows[0]?.total??offset,items:results,next:rows.length===20&&offset+20<rows[0].total?offset+20:null});
}));


app.get('/api/admin/system/status',auth,rateLimit({windowMs:60000,limit:10}),wrap(async(req,res)=>{
 const started=Date.now();
 const {rows:[r]}=await pool.query(`
 SELECT (SELECT count(*)::int FROM visible_posts) AS visible_posts,
 (SELECT count(*)::int FROM visible_posts WHERE kind IN ('product','promotion')) AS commercial,
 (SELECT count(*)::int FROM posts WHERE deleted_at IS NULL AND NOT published) AS drafts,
 (SELECT count(*)::int FROM posts WHERE deleted_at IS NOT NULL) AS trash,
 (SELECT count(*)::int FROM banners WHERE active AND (target<>'product' OR EXISTS(SELECT 1 FROM visible_posts p WHERE p.id::text=banners.target_value))) AS banners,
 (SELECT name FROM effective_season) AS season,
 (SELECT mode FROM seasonal_control WHERE id=1) AS season_mode,
 (SELECT active FROM (${musicSelect}) m) AS music_active,
 (SELECT enabled FROM beauty_assistant WHERE id=1) AS assistant_enabled,
 (SELECT enabled FROM gift_settings WHERE id=1) AS gifts_enabled,
 (SELECT enabled FROM perfume_finder_settings WHERE id=1) AS perfume_finder_enabled,
 (SELECT count(*)::int FROM perfume_profiles) AS perfume_profiles,
 (SELECT count(*)::int FROM visible_gift_collections) AS collections,
 (SELECT count(*)::int FROM testimonials WHERE status='pending') AS pending_reviews,
 (SELECT totp_cipher IS NOT NULL FROM admins WHERE id=$1) AS totp_enabled,
 (SELECT count(*)::int FROM admin_sessions s JOIN admins a ON a.id=s.admin_id AND a.session_version=s.session_version WHERE s.admin_id=$1 AND s.revoked_at IS NULL AND s.expires_at>now()) AS sessions,
 (SELECT count(DISTINCT key)::int FROM (${mediaUnion} UNION ALL SELECT audio_key,'audio',title,NULL,updated_at,false FROM ambient_music UNION ALL SELECT music_key,'audio',name,NULL,updated_at,false FROM all_seasonal_profiles) m WHERE key IS NOT NULL) AS media_references
 `,[req.admin.sub]);
 res.json({version:'4.3.0',checked_at:new Date().toISOString(),database:'reachable',query_ms:Date.now()-started,storage_configured:r2Ready,totp_independent_key:typeof env.TOTP_ENCRYPTION_KEY==='string'&&env.TOTP_ENCRYPTION_KEY.length>=32&&env.TOTP_ENCRYPTION_KEY!==env.JWT_SECRET,...r});
}));

app.get('/api/admin/backup',auth,rateLimit({windowMs:60000,limit:5}),wrap(async(req,res)=>{
 const client=await pool.connect();try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const snapshot={format:'yanbal-andrea-backup-v1',created_at:new Date().toISOString(),scope:'database-content-and-media-references',media_included:false};
  // Fixed allowlist, never export administrators, credentials, JWTs or password hashes.
  for(const table of ['posts','campaigns','banners','settings','site_appearance','media_assets','analytics_daily','admin_audit','seasonal_design','team_page','testimonials','ambient_music','seasonal_profiles','seasonal_control','beauty_assistant','gift_settings','gift_collections','gift_collection_items','perfume_finder_settings','perfume_profiles','consultant_samples','consultant_sample_rates','consultant_sample_settings']){
   const expression=table==='posts'?"to_jsonb(t)-'price'-'old_price'":"to_jsonb(t)";
   snapshot[table]=(await client.query("SELECT COALESCE(jsonb_agg("+expression+"),'[]'::jsonb) AS items FROM "+table+" t")).rows[0].items;
  }
  snapshot.media=(await client.query('SELECT DISTINCT key FROM ('+mediaUnion+' UNION ALL SELECT audio_key,\'audio\',title,NULL,updated_at,false FROM ambient_music UNION ALL SELECT music_key,\'audio\',name,NULL,updated_at,false FROM all_seasonal_profiles) m WHERE key IS NOT NULL ORDER BY key')).rows.map(r=>({key:r.key,url:imageUrl(r.key)}));
  await client.query('COMMIT');
  await client.query("INSERT INTO admin_audit(resource,action,record_id,label) VALUES('backup','export',$1,'Exportación de contenido y referencias multimedia')",[req.admin.sub]);
  snapshot.integrity={algorithm:'SHA-256',encoding:'JSON.stringify without integrity',digest:createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')};
  res.set('Cache-Control','no-store').json(snapshot);
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}));

app.put('/api/admin/reels/:id',auth,wrap(async(req,res)=>{
 const b=req.body||{},revision=str(b.revision,60,true);
 if(typeof b.enabled!=='boolean'||!Number.isInteger(b.order)||b.order<0||b.order>9999||!Number.isFinite(Date.parse(revision)))throw error(400,'Configuración de video inválida.');
 const row=(await pool.query("UPDATE posts SET reel_enabled=$1,reel_order=$2,updated_at=now() WHERE id=$3 AND deleted_at IS NULL AND video_key IS NOT NULL AND date_trunc('milliseconds',updated_at)=$4::timestamptz RETURNING *",[b.enabled,b.order,id(req),revision])).rows[0];
 if(!row)throw error(409,'El video cambió o ya no existe. Actualiza la lista.');
 res.json(publicPost(row));
}));

const seasonUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:4,fields:2,fieldSize:4000,parts:7}}).fields([{name:'hero',maxCount:1},{name:'portrait',maxCount:1},{name:'square',maxCount:1},{name:'background',maxCount:1}]);
const legacySeasonSelect="SELECT p.*,p.start_date::text AS start_date,p.end_date::text AS end_date,EXISTS(SELECT 1 FROM effective_season e WHERE e.id=1) AS active FROM all_seasonal_profiles p WHERE id=1";
const seasonView=r=>renderSeason(r,imageUrl);
app.get('/api/season',wrap(async(req,res)=>{res.set('Cache-Control','no-store').json(seasonView((await pool.query(seasonSelect)).rows[0]));}));
app.put('/api/admin/season',auth,oneUpload,seasonUpload,wrap(async(req,res)=>{
 let b;try{b=JSON.parse(req.body.data);}catch{throw error(400,'Configuración inválida.');}
 if(!b||typeof b.enabled!=='boolean'||typeof b.motion!=='boolean')throw error(400,'Estado inválido.');
 const start=campaignDate(b.start_date,true),end=campaignDate(b.end_date,true),title=str(b.title,100,true),subtitle=str(b.subtitle,240),revision=str(b.revision,60,true);
 if(end<start)throw error(400,'Revisa las fechas.');
 const keys={},slots=['hero','portrait','square','background'];let client,previous,row;
 try{
  for(const k of slots){if(req.files?.[k]?.[0])keys[k]=await saveImage(req.files[k][0]);}
  client=await pool.connect();await client.query('BEGIN');
  previous=(await client.query('SELECT * FROM seasonal_design WHERE id=1 FOR UPDATE')).rows[0];
  if(new Date(previous.updated_at).toISOString()!==revision)throw error(409,'El diseño cambió. Recarga antes de guardar.');
  const flags=['decor_enabled','decor_candy','decor_garland','decor_lights','decor_background'];if(flags.some(k=>b[k]!==undefined&&typeof b[k]!=='boolean')||b.decor_level!==undefined&&!['subtle','balanced','festive'].includes(b.decor_level))throw error(400,'Decoración inválida.');
  row=(await client.query('UPDATE seasonal_design SET enabled=$1,start_date=$2,end_date=$3,title=$4,subtitle=$5,motion=$6,hero_key=$7,portrait_key=$8,square_key=$9,background_key=$10,decor_enabled=$11,decor_candy=$12,decor_garland=$13,decor_lights=$14,decor_background=$15,decor_level=$16,updated_at=now() WHERE id=1 RETURNING id',[b.enabled,start,end,title,subtitle,b.motion,...slots.map(k=>keys[k]||previous[k+'_key']),...flags.map(k=>b[k]??previous[k]),b.decor_level??previous.decor_level])).rows[0];
  await client.query('COMMIT');
 }catch(e){if(client)await client.query('ROLLBACK').catch(()=>{});for(const k of Object.values(keys))await removeImage(k);throw e;}finally{client?.release();}
 // Keep previous artwork objects for rollback/manual recovery; no deletion on seasonal changes.
 res.json(seasonView((await pool.query(legacySeasonSelect)).rows[0]));
}));

const teamSelect="SELECT enabled,title,subtitle,benefits,faq,contact_message,updated_at FROM team_page WHERE id=1";
function teamResponse(row){const {updated_at,...data}=row;return {...data,revision:new Date(updated_at).toISOString()};}
app.get('/api/team',wrap(async(req,res)=>{res.set('Cache-Control','no-store').json(teamResponse((await pool.query(teamSelect)).rows[0]));}));
app.put('/api/admin/team',auth,wrap(async(req,res)=>{
 const b=req.body||{};if(typeof b.enabled!=='boolean'||!Array.isArray(b.benefits)||b.benefits.length>6||!Array.isArray(b.faq)||b.faq.length>8)throw error(400,'Configuración inválida.');
 const title=str(b.title,120,true),subtitle=str(b.subtitle,600,true),message=str(b.contact_message,500,true),revision=str(b.revision,60,true);
 if(!Number.isFinite(Date.parse(revision)))throw error(400,'Revisión inválida.');
 const benefits=b.benefits.map(x=>({title:str(x?.title,80,true),text:str(x?.text,300,true)})),faq=b.faq.map(x=>({question:str(x?.question,160,true),answer:str(x?.answer,600,true)}));
 const row=(await pool.query("UPDATE team_page SET enabled=$1,title=$2,subtitle=$3,benefits=$4::jsonb,faq=$5::jsonb,contact_message=$6,updated_at=now() WHERE id=1 AND date_trunc('milliseconds',updated_at)=$7::timestamptz RETURNING enabled,title,subtitle,benefits,faq,contact_message,updated_at",[b.enabled,title,subtitle,JSON.stringify(benefits),JSON.stringify(faq),message,revision])).rows[0];
 if(!row)throw error(409,'La configuración cambió. Recarga antes de guardar.');
 res.json(teamResponse(row));
}));

 // A single consistent public snapshot. No private fields, no persistent cache.
app.get('/api/bootstrap',wrap(async(req,res)=>{
 const query = `
 SELECT
   (SELECT to_jsonb(s) FROM settings s WHERE id=1) AS settings,
   (SELECT to_jsonb(a) FROM (SELECT a.*,s.intro FROM site_appearance a JOIN settings s ON s.id=a.id WHERE a.id=1) a) AS appearance,
   (SELECT COALESCE(jsonb_agg(to_jsonb(p)||jsonb_build_object('id',p.id::text) ORDER BY p.featured DESC,p.created_at DESC),'[]'::jsonb) FROM (SELECT * FROM visible_posts ORDER BY featured DESC,created_at DESC LIMIT 500) p) AS posts,
   (SELECT COALESCE(jsonb_agg(to_jsonb(b)||jsonb_build_object('id',b.id::text) ORDER BY b.sort_order,b.id),'[]'::jsonb) FROM (SELECT * FROM banners WHERE active=true AND (target<>'product' OR EXISTS (SELECT 1 FROM visible_posts p WHERE p.id::text=banners.target_value)) ORDER BY sort_order,id LIMIT 40) b) AS banners,
   (SELECT to_jsonb(s) FROM (${seasonSelect}) s) AS season,
   (SELECT to_jsonb(t) FROM (${teamSelect}) t) AS team,
   (SELECT to_jsonb(m) FROM (${musicSelect}) m) AS music,
   (SELECT to_jsonb(a) FROM (${assistantSelect}) a) AS assistant,
   (SELECT to_jsonb(f) FROM (${perfumeSettingsSelect}) f) AS perfume_settings,
   (SELECT COALESCE(jsonb_agg(to_jsonb(f)),'[]'::jsonb) FROM (${perfumeProfilesSelect}) f) AS perfume_profiles,
   (SELECT to_jsonb(g) FROM (${giftSettingsSelect}) g) AS gift_settings,
   (SELECT to_jsonb(s) FROM (${sampleSummarySelect}) s) AS samples,
   (SELECT COALESCE(jsonb_agg(to_jsonb(g) ORDER BY g.featured DESC,g.sort_order,g.id::bigint),'[]'::jsonb) FROM (${giftCollectionsSelect}) g) AS gift_collections
 `;
 const {rows:[r]}=await pool.query(query);
 const timestamps=x=>({...x,created_at:new Date(x.created_at).toISOString(),updated_at:new Date(x.updated_at).toISOString()});
 res.set('Cache-Control','no-store').json({
  settings:r.settings,
  posts:r.posts.map(p=>publicPost(timestamps(p))),
  banners:r.banners.map(b=>publicBanner(timestamps(b))),
  appearance:appearanceResponse(r.appearance,r.appearance.intro),
  season:seasonView(r.season),
  team:teamResponse(r.team),
  music:musicView(r.music,imageUrl),
  assistant:assistantView(r.assistant),
  perfume_finder:{settings:perfumeSettingsView(r.perfume_settings),profiles:r.perfume_profiles},
  samples:r.samples,
  gifts:{settings:giftSettingsView(r.gift_settings),collections:r.gift_collections.map(g=>giftCollectionView(g,imageUrl))}
 });
}));

registerSeasons({app,pool,auth,wrap,error,str,campaignDate,saveImage,removeImage,imageUrl,r2,env,oneUpload});
registerAssistant({app,pool,auth,wrap,error,str});
registerPerfumeFinder({app,pool,auth,wrap,error,str});
registerSamples({app,pool,auth,wrap,error,str,oneUpload});

registerGifts({app,pool,auth,wrap,error,str,campaignDate,saveImage,removeImage,imageUrl,oneUpload});
registerTestimonials({app,pool,auth,wrap,error,str,imageType});
registerMusic({app,pool,auth,wrap,error,str,r2,env,imageUrl,removeImage,oneUpload});
app.use((req,res)=>res.status(404).json({error:'Ruta no encontrada.'}));
app.use((e,req,res,next)=>{if(e instanceof multer.MulterError)return res.status(400).json({error:'Carga inválida: publicaciones hasta 8 fotos de 5 MB cada una; biblioteca hasta 25 MB por video.'});if(e.status&&e.status<500)return res.status(e.status).json({error:e.message});if(e.status===503)return res.status(503).json({error:e.message});console.error('Error API',e.code||e.name);res.status(500).json({error:'No se pudo completar la operación.'});});
await pool.query(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
await pool.query('INSERT INTO admins(email,password_hash) VALUES($1,$2) ON CONFLICT(email) DO NOTHING',[env.ADMIN_EMAIL.trim().toLowerCase(),hash(env.ADMIN_PASSWORD.trim())]);
const server=app.listen(Number(env.PORT||4000),'0.0.0.0',()=>console.log('API lista'));process.on('SIGTERM',()=>server.close(()=>pool.end()));
